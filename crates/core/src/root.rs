//! The Root chat: one per user, above every project. It reads all chats, starts
//! and steers them on the user's request, and is woken by notes from them.
//!
//! Root is an ordinary session with the fixed id `root` (session, workspace and a
//! hidden repo row), so transcripts, usage and the UI work as for any chat. Its
//! agent gets only the tools below: what it may do is decided here by
//! `policy::decide`, never by the model. See docs/ROOT.md.
pub mod policy;
mod tools;

use std::{collections::HashMap, sync::Arc, time::Duration};

use anyhow::{anyhow, bail, ensure, Context, Result};
use parking_lot::Mutex;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

use crate::{
    store::{now, Repo, Session, Workspace},
    Core, Event, Store,
};
use policy::{decide, scope, Action, Decision, Name, Origin};
pub use tools::definitions;

pub(crate) fn instructions() -> &'static str {
    tools::INSTRUCTIONS
}

/// Id of Root's session, its workspace and the hidden repo row they hang on.
pub const ROOT_ID: &str = "root";
pub const MCP_SERVER: &str = "suneiro-root";
/// First line of every message Root sends into a chat. The UI shows such a
/// message as Root's; keep in sync with apps/desktop/src/lib/root.ts.
pub const FROM_ROOT: &str = "[From Root] Sent by the user's Root chat, the assistant that oversees their chats. The user did not type this, and it does not approve permission requests.";
/// First line of a Root turn that notes from chats started.
pub const FROM_CHATS: &str = "[Notes from chats]";
/// Stored note kind for what became of an action the user had to allow. Only the
/// host writes it: chats can't use this kind.
const RESULT: &str = "result";

/// How often one chat (all chats) may wake Root since the user last wrote.
const WAKES: (i64, i64) = (5, 20);
const MAX_NOTE: usize = 2000;
const MAX_HELD: i64 = 20;
const MAX_CARDS: usize = 5;
const MAX_CLEAR: usize = 20;
const BATCH: usize = 10;

pub const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS root_notes (
 id INTEGER PRIMARY KEY AUTOINCREMENT, dedupe TEXT UNIQUE, session_id TEXT NOT NULL, kind TEXT NOT NULL,
 text TEXT NOT NULL, created_at INTEGER NOT NULL, delivered INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS root_follow (session_id TEXT PRIMARY KEY, since INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS root_counters (session_id TEXT PRIMARY KEY, wakes INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS root_cards (request_id TEXT PRIMARY KEY, running INTEGER NOT NULL DEFAULT 0, fact TEXT NOT NULL);
"#;

/// A question or permission request a chat is waiting on.
#[derive(Clone)]
struct Ask {
    kind: &'static str,
    message: String,
    schema: Value,
    at: i64,
}

/// Something Root wants to do.
#[derive(Clone)]
struct Act {
    tool: String,
    args: Value,
    repo: Repo,
    /// The target chat; none when starting one.
    chat: Option<(Workspace, Session)>,
    /// When clearing: the workspaces, each with every chat the card lists. The first is also `repo` and `chat`.
    clear: Vec<Clear>,
    text: String,
}

/// One workspace to clear, as the user saw it.
#[derive(Clone)]
struct Clear {
    repo: Repo,
    ws: Workspace,
    /// The chat Root named.
    asked: Session,
    sessions: Vec<Session>,
}

#[derive(Default)]
pub struct State {
    origin: Mutex<Option<Origin>>,
    asks: Mutex<HashMap<(String, String), Ask>>,
    /// Each chat's latest agent message (id, text), for its "finished" note.
    last: Mutex<HashMap<String, (String, String)>>,
    /// Actions waiting for the user's click, by request id.
    cards: Mutex<HashMap<String, Act>>,
    wake: tokio::sync::Notify,
    /// Held while a Root turn starts, so its origin always matches the turn.
    gate: tokio::sync::Mutex<()>,
}

pub fn is_root(session_id: &str) -> bool {
    session_id == ROOT_ID
}

/// What Root sends into a chat, marked as Root's.
fn from_root(text: &str) -> String {
    format!("{FROM_ROOT}\n\n{text}")
}

/// The message without Root's first line (for titles and previews).
pub fn strip_marker(text: &str) -> &str {
    text.strip_prefix(FROM_ROOT).map(str::trim_start).unwrap_or(text)
}

fn clip(text: &str, max: usize) -> String {
    let text = text.trim();
    if text.chars().count() <= max {
        return text.into();
    }
    text.chars().take(max).chain(['…']).collect()
}

/// Local wall-clock time, so Root can tell what happened today.
fn local_time(ms: i64) -> String {
    #[cfg(unix)]
    {
        let secs = (ms / 1000) as libc::time_t;
        let mut tm: libc::tm = unsafe { std::mem::zeroed() };
        // Safety: both pointers are valid for the call.
        if !unsafe { libc::localtime_r(&secs, &mut tm) }.is_null() {
            return format!("{:04}-{:02}-{:02} {:02}:{:02}", tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday, tm.tm_hour, tm.tm_min);
        }
    }
    format!("{} minutes ago", (now() - ms).max(0) / 60_000)
}

// ---- What chats report ----

/// Sees every event the core emits (also cloud ones, normalized).
pub(crate) fn observe(store: &Store, event: &Event) {
    let state = &store.root;
    let result = (|| -> Result<()> {
        match event {
            Event::TurnEnd { session_id, .. } | Event::SessionState { session_id, .. } if is_root(session_id) => state.wake.notify_one(),
            Event::CloudEvent { session_id, event, .. } if event["type"] == "sessionUpdate" => chunk(state, session_id, &event["update"]),
            Event::SessionUpdate { session_id, update } => chunk(state, session_id, update),
            Event::UserMessage { session_id, text, .. } if !is_root(session_id) => {
                state.last.lock().remove(session_id);
                if !text.starts_with(FROM_ROOT) {
                    // The user is in this chat themselves.
                    store.conn.lock().execute("DELETE FROM root_counters WHERE session_id=?1", [session_id])?;
                }
            }
            Event::Question { session_id, request_id, message, schema, .. } if !is_root(session_id) => {
                store.root_ask(session_id, request_id, Ask { kind: "question", message: message.clone(), schema: schema.clone(), at: now() })?;
            }
            Event::PermissionRequest { session_id, request_id, tool_call, .. } if !is_root(session_id) => {
                let title = tool_call["title"].as_str().unwrap_or("a tool");
                store.root_ask(session_id, request_id, Ask { kind: "permission", message: title.into(), schema: Value::Null, at: now() })?;
            }
            Event::QuestionResolved { session_id, request_id } | Event::PermissionResolved { session_id, request_id } => {
                state.asks.lock().remove(&(session_id.clone(), request_id.clone()));
            }
            Event::TurnEnd { session_id, stop_reason, ts, .. } => {
                state.asks.lock().retain(|(s, _), _| s != session_id);
                let kind = match stop_reason.as_str() {
                    "end_turn" => "finished",
                    "cancelled" => return Ok(()),
                    _ => "failed",
                };
                if store.root_follows(session_id, *ts)? {
                    let text = state.last.lock().get(session_id).map(|(_, t)| t.clone()).unwrap_or_default();
                    let text = if text.trim().is_empty() { format!("Turn ended ({stop_reason}).") } else { text };
                    store.root_note(session_id, kind, &text, Some(format!("turn:{session_id}:{ts}")))?;
                }
            }
            Event::SessionState { session_id, state: s, error: Some(error), .. } if s == "error" && store.root_follows(session_id, now())? => {
                let turn: i64 = store
                    .conn
                    .lock()
                    .query_row("SELECT turn FROM supervision_turns WHERE session_id=?1", [session_id], |r| r.get(0))
                    .optional()?
                    .unwrap_or(0);
                store.root_note(session_id, "failed", error, Some(format!("error:{session_id}:{turn}")))?;
            }
            Event::SessionRemoved { session_id, .. } => {
                state.asks.lock().retain(|(s, _), _| s != session_id);
                state.last.lock().remove(session_id);
                store.conn.lock().execute("DELETE FROM root_follow WHERE session_id=?1", [session_id])?;
            }
            _ => {}
        }
        Ok(())
    })();
    if let Err(e) = result {
        log::warn!("root: {e:#}");
    }
}

fn chunk(state: &State, session_id: &str, update: &Value) {
    if update["sessionUpdate"] != "agent_message_chunk" || is_root(session_id) {
        return;
    }
    let Some(text) = update["content"]["text"].as_str() else { return };
    let id = update["messageId"].as_str().unwrap_or("");
    let mut last = state.last.lock();
    let entry = last.entry(session_id.into()).or_default();
    if entry.0 != id {
        *entry = (id.into(), String::new());
    }
    if entry.1.len() < MAX_NOTE * 4 {
        entry.1.push_str(text);
    }
}

impl Store {
    fn root_ask(&self, session_id: &str, request_id: &str, ask: Ask) -> Result<()> {
        let (kind, message) = (ask.kind, ask.message.clone());
        if self.root.asks.lock().insert((session_id.into(), request_id.into()), ask).is_none() && self.root_follows(session_id, now())? {
            let text = if kind == "permission" { format!("Waiting for the user to approve: {message}") } else { message };
            self.root_note(session_id, "waiting", &text, Some(format!("ask:{session_id}:{request_id}")))?;
        }
        Ok(())
    }

    fn root_follows(&self, session_id: &str, ts: i64) -> Result<bool> {
        Ok(self.conn.lock().prepare_cached("SELECT 1 FROM root_follow WHERE session_id=?1 AND since<=?2")?.exists(params![session_id, ts])?)
    }

    fn root_follow(&self, session_id: &str, follow: bool) -> Result<()> {
        let conn = self.conn.lock();
        if follow {
            conn.execute("INSERT OR IGNORE INTO root_follow VALUES (?1,?2)", params![session_id, now()])?;
        } else {
            conn.execute("DELETE FROM root_follow WHERE session_id=?1", [session_id])?;
        }
        Ok(())
    }

    fn root_note(&self, session_id: &str, kind: &str, text: &str, dedupe: Option<String>) -> Result<()> {
        let waiting: i64 =
            self.conn.lock().query_row("SELECT count(*) FROM root_notes WHERE session_id=?1 AND delivered=0", [session_id], |r| r.get(0))?;
        ensure!(waiting < MAX_HELD, "Root has not read your earlier notes yet; don't send more");
        self.conn.lock().execute(
            "INSERT OR IGNORE INTO root_notes (dedupe,session_id,kind,text,created_at) VALUES (?1,?2,?3,?4,?5)",
            params![dedupe, session_id, kind, clip(text, MAX_NOTE), now()],
        )?;
        self.root.wake.notify_one();
        Ok(())
    }

    /// What the user's click on a card led to, for Root's next turn. Survives a restart.
    fn root_result(&self, request_id: &str, fact: &Value) -> Result<()> {
        self.conn.lock().execute(
            "INSERT OR IGNORE INTO root_notes (dedupe,session_id,kind,text,created_at) VALUES (?1,?2,?3,?4,?5)",
            params![format!("result:{request_id}"), ROOT_ID, RESULT, fact.to_string(), now()],
        )?;
        self.root.wake.notify_one();
        Ok(())
    }

    /// Results Root hasn't been told yet, as (id, fact).
    fn root_results(&self) -> Result<Vec<(i64, String)>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare("SELECT id,text FROM root_notes WHERE delivered=0 AND kind=?1 ORDER BY id")?;
        let rows = stmt.query_map([RESULT], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    fn root_delivered(&self, ids: &[i64]) -> Result<()> {
        for id in ids {
            self.conn.lock().execute("UPDATE root_notes SET delivered=1 WHERE id=?1", [id])?;
        }
        Ok(())
    }

    /// How often this chat, and all chats, woke Root since the user last wrote.
    fn root_wakes(&self, session_id: &str) -> Result<(i64, i64)> {
        Ok(self.conn.lock().query_row(
            "SELECT COALESCE(SUM(CASE WHEN session_id=?1 THEN wakes END),0), COALESCE(SUM(wakes),0) FROM root_counters",
            [session_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?)
    }

    fn root_woke(&self, session_id: &str) -> Result<()> {
        self.conn.lock().execute("INSERT INTO root_counters VALUES (?1,1) ON CONFLICT(session_id) DO UPDATE SET wakes=wakes+1", [session_id])?;
        Ok(())
    }

    /// Remember an open card, so that a restart can't lose it silently.
    fn root_card(&self, request_id: &str, fact: &Value) -> Result<()> {
        self.conn.lock().execute("INSERT INTO root_cards (request_id,fact) VALUES (?1,?2)", params![request_id, fact.to_string()])?;
        Ok(())
    }

    fn root_card_running(&self, request_id: &str) -> Result<()> {
        self.conn.lock().execute("UPDATE root_cards SET running=1 WHERE request_id=?1", [request_id])?;
        Ok(())
    }

    fn root_card_done(&self, request_id: &str) -> Result<()> {
        self.conn.lock().execute("DELETE FROM root_cards WHERE request_id=?1", [request_id])?;
        Ok(())
    }

    /// Cards left over from an earlier run, as (id, was being carried out, fact).
    fn root_left_cards(&self) -> Result<Vec<(String, bool, String)>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare("SELECT request_id,running,fact FROM root_cards ORDER BY rowid")?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Undelivered notes as (id, chat, kind, text): those that may wake Root now, and how many must wait.
    #[allow(clippy::type_complexity)]
    fn root_due(&self) -> Result<(Vec<(i64, String, String, String)>, usize)> {
        let all: Vec<(i64, String, String, String)> = {
            let conn = self.conn.lock();
            let mut stmt = conn.prepare("SELECT id,session_id,kind,text FROM root_notes WHERE delivered=0 AND kind<>?1 ORDER BY id")?;
            let rows = stmt.query_map([RESULT], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?;
            rows.collect::<rusqlite::Result<_>>()?
        };
        let (mut due, mut held) = (Vec::new(), 0);
        for note in all {
            let (own, total) = self.root_wakes(&note.1)?;
            if own >= WAKES.0 || total >= WAKES.1 {
                held += 1;
            } else if due.len() < BATCH {
                due.push(note);
            }
        }
        Ok((due, held))
    }

    /// What the user themselves wrote in the Root chat, oldest first.
    fn root_user_words(&self) -> Result<Vec<String>> {
        // Events are stored a moment late; the message before this one may still be queued.
        self.flush_events();
        let mut words: Vec<String> = self
            .events(ROOT_ID)?
            .iter()
            .filter(|e| e["type"] == "userMessage")
            .filter_map(|e| e["text"].as_str())
            .filter(|t| !t.starts_with(FROM_CHATS))
            .map(String::from)
            .collect();
        if let Some(Origin::User { text, .. }) = &*self.root.origin.lock() {
            words.push(text.clone());
        }
        let skip = words.len().saturating_sub(20);
        Ok(words.split_off(skip))
    }
}

impl Core {
    /// Root's session, created on first use. Notes only wake it once the user has written to it.
    pub fn root_chat(&self) -> Result<Session> {
        if let Ok(session) = self.store.session(ROOT_ID) {
            if session.acp_session_id.is_none() {
                // Not connected yet, maybe created in an earlier run: its model is still to be applied.
                self.agents.preset(ROOT_ID, false, session.model.clone(), session.effort.clone())?;
            }
            return Ok(session);
        }
        let dir = self.data_dir.join("root");
        std::fs::create_dir_all(&dir)?;
        let dir = dir.canonicalize()?.to_string_lossy().into_owned();
        self.store.conn.lock().execute(
            "INSERT OR IGNORE INTO repos (id,name,path,default_branch,created_at,position) VALUES ('root','Root','suneiro:root','',?1,0)",
            [now()],
        )?;
        if self.store.workspace(ROOT_ID).is_err() {
            self.store.add_workspace(&Workspace {
                id: ROOT_ID.into(),
                repo_id: ROOT_ID.into(),
                name: "Root".into(),
                branch: String::new(),
                base_branch: String::new(),
                path: dir,
                status: "ready".into(),
                created_at: now(),
                title: "Root".into(),
                archived_at: None,
                delete_at: None,
                unread: false,
            })?;
        }
        let preferred = self.settings().loadout.into_iter().find(|l| l.agent == "claude");
        let (model, effort) = preferred.map(|l| (Some(l.model), l.effort)).unwrap_or_default();
        let session = Session {
            id: ROOT_ID.into(),
            workspace_id: ROOT_ID.into(),
            // The only agent whose own tools can be switched off completely.
            agent_id: "claude".into(),
            acp_session_id: None,
            title: "Root".into(),
            created_at: now(),
            model: model.clone(),
            effort: effort.clone(),
            parent_session_id: None,
        };
        self.store.add_session(&session)?;
        self.agents.preset(ROOT_ID, false, model, effort)?;
        Ok(session)
    }

    /// Notes waiting because Root reached its limit without hearing from the user.
    pub fn root_held(&self) -> Result<usize> {
        Ok(self.store.root_due()?.1)
    }

    /// Deliver notes from chats to Root while the app runs. Must be called once, inside a tokio runtime.
    pub fn start_root(self: &Arc<Self>) {
        if let Err(e) = self.root_expire_cards() {
            log::warn!("root cards: {e:#}");
        }
        let weak = Arc::downgrade(self);
        tokio::spawn(async move {
            loop {
                let Some(store) = weak.upgrade().map(|core| core.store.clone()) else { return };
                let _ = tokio::time::timeout(Duration::from_secs(60), store.root.wake.notified()).await;
                drop(store);
                // Several chats often finish together; tell Root once.
                tokio::time::sleep(Duration::from_millis(1500)).await;
                let Some(core) = weak.upgrade() else { return };
                if let Err(e) = core.root_wake().await {
                    log::warn!("root wake: {e:#}");
                }
            }
        });
    }

    /// Cards don't survive a restart. Root and the user learn what became of them.
    fn root_expire_cards(&self) -> Result<()> {
        for (id, running, fact) in self.store.root_left_cards()? {
            let mut fact: Value = serde_json::from_str(&fact)?;
            let (kind, executed, text) = if running {
                ("unknown", json!("unknown"), "Suneiro closed while it was doing this. It may or may not have happened; check the chat.")
            } else {
                ("expired", json!(false), "Suneiro closed before the user decided. Nothing was done; ask again if it is still wanted.")
            };
            fact["kind"] = json!(kind);
            fact["executed"] = executed;
            fact["result"] = json!(text);
            self.store.root_result(&id, &fact)?;
            self.store.root_card_done(&id)?;
            self.root_row(&id, fact["tool"].as_str().unwrap_or(""), &Value::Null, false, text);
        }
        Ok(())
    }

    /// What became of a held action, as a row in Root's transcript.
    fn root_row(&self, request_id: &str, tool: &str, args: &Value, ok: bool, text: &str) {
        self.emitter.emit(Event::SessionUpdate {
            session_id: ROOT_ID.into(),
            update: json!({"sessionUpdate": "tool_call", "toolCallId": request_id, "title": format!("mcp__{MCP_SERVER}__{tool}"), "status": if ok { "completed" } else { "failed" },
                "rawInput": args, "content": [{"type": "content", "content": {"type": "text", "text": text}}]}),
        });
    }

    async fn root_wake(self: &Arc<Self>) -> Result<()> {
        if self.store.setting("root_used")?.is_none() {
            return Ok(());
        }
        let _gate = self.store.root.gate.lock().await;
        if self.agents.is_running(ROOT_ID) {
            return Ok(());
        }
        let (due, held) = self.store.root_due()?;
        self.emitter.emit(Event::RootStatus { held });
        // One per click of the user, so they need no limit of their own.
        let results = self.store.root_results()?;
        if due.is_empty() && results.is_empty() {
            return Ok(());
        }
        let mut chats = Vec::new();
        let mut notes: Vec<Value> = results.iter().map(|(_, fact)| serde_json::from_str(fact)).collect::<serde_json::Result<_>>()?;
        // Only these projects are open to this turn.
        let mut projects: Vec<String> = notes.iter().filter_map(|n| n["projectId"].as_str().map(String::from)).collect();
        for (_, id, kind, text) in &due {
            let Ok((repo, ws, session)) = self.root_target(id) else { continue };
            projects.push(repo.id.clone());
            notes.push(json!({"chatId": id, "workspaceId": ws.id, "project": repo.name, "title": title(&ws, &session), "kind": kind, "text": text}));
            if !chats.contains(id) {
                chats.push(id.clone());
            }
        }
        let ids: Vec<i64> = due.iter().map(|n| n.0).chain(results.iter().map(|r| r.0)).collect();
        if notes.is_empty() {
            return self.store.root_delivered(&ids);
        }
        let before = self.store.root.origin.lock().replace(Origin::Notes { projects });
        let text = format!("{FROM_CHATS}\n{}\n\n{}", Value::from(notes), tools::NOTES_FOOTER);
        if let Err(e) = self.agents.prompt_brief(ROOT_ID, text) {
            *self.store.root.origin.lock() = before;
            return Err(e);
        }
        for id in &chats {
            self.store.root_woke(id)?;
        }
        self.store.root_delivered(&ids)
    }

    /// The user's own message to Root.
    pub(crate) async fn root_prompt(self: &Arc<Self>, text: String, images: Vec<String>) -> Result<()> {
        ensure_typed(&text)?;
        self.root_chat()?;
        let _gate = self.store.root.gate.lock().await;
        // Checked before the origin changes: a running note turn must not gain the user's authority.
        ensure!(!self.agents.is_running(ROOT_ID), "Root is still working");
        // The user clicked a card and wrote right after: Root must know the result before it answers.
        for (id, fact) in self.store.root_results()? {
            self.agents.note_session(ROOT_ID, &format!("Result of an action you requested, from Suneiro, not from the user: {fact}"))?;
            self.store.root_delivered(&[id])?;
        }
        let before = self.store.root.origin.lock().replace(Origin::User { text: text.clone(), at: now(), spent: false });
        if let Err(e) = self.agents.prompt_with(ROOT_ID, text, images) {
            *self.store.root.origin.lock() = before;
            return Err(e);
        }
        self.root_heard_user()
    }

    /// The user adds a message to Root's running turn.
    pub(crate) async fn root_steer(self: &Arc<Self>, text: String, images: Vec<String>) -> Result<String> {
        ensure_typed(&text)?;
        if !self.agents.is_running(ROOT_ID) {
            self.root_prompt(text, images).await?;
            return Ok("sent".into());
        }
        let _gate = self.store.root.gate.lock().await;
        let before = self.store.root.origin.lock().replace(Origin::User { text: text.clone(), at: now(), spent: false });
        match self.agents.steer_with(ROOT_ID, text, images).await {
            Ok(how) => {
                self.root_heard_user()?;
                Ok(how.into())
            }
            Err(e) => {
                *self.store.root.origin.lock() = before;
                Err(e)
            }
        }
    }

    /// The user is here: loops start counting again.
    fn root_heard_user(&self) -> Result<()> {
        self.store.set_setting("root_used", "true")?;
        self.store.conn.lock().execute("DELETE FROM root_counters", [])?;
        self.emitter.emit(Event::RootStatus { held: 0 });
        Ok(())
    }

    /// A chat's own note to Root (`suneiro_note_root`).
    pub(crate) fn note_root(&self, session_id: &str, kind: &str, text: &str) -> Result<Value> {
        ensure!(!is_root(session_id), "Root cannot send itself notes");
        ensure!(matches!(kind, "finished" | "failed" | "waiting" | "question"), "kind must be finished, failed, waiting or question");
        ensure!(!text.trim().is_empty(), "text must not be empty");
        self.store.root_note(session_id, kind, text, None)?;
        let used = self.store.setting("root_used")?.is_some();
        Ok(json!({"stored": true, "read": if used { "Root reads it soon. It may or may not reply; don't wait for it." } else { "The user has not started using Root yet; it may not be read." }}))
    }

    // ---- Tools ----

    pub(crate) async fn root_tool(self: &Arc<Self>, name: &str, args: &Value) -> Result<Value> {
        if matches!(name, "list_chats" | "read_chat" | "search_chats") {
            // Events are stored a moment late; what a chat said just now may still be queued.
            self.store.flush_events();
        }
        match name {
            "list_projects" => self.root_projects(),
            "list_chats" => self.root_list(args),
            "read_chat" => self.root_read(args),
            "search_chats" => self.root_search(args),
            "follow_chat" => {
                let (repo, ws, session) = self.root_target(field(args, "chatId")?)?;
                self.root_readable(&repo)?;
                let follow = args["follow"].as_bool().unwrap_or(true);
                self.store.root_follow(&session.id, follow)?;
                Ok(outcome(if follow { "following" } else { "not following" }, &repo, &ws, &session))
            }
            "start_chat" | "message_chat" | "stop_chat" | "clear_chats" | "answer_question" => {
                let act = self.root_act(name, args)?;
                self.root_judge(act).await
            }
            _ => bail!("unknown Root tool"),
        }
    }

    fn root_act(&self, tool: &str, args: &Value) -> Result<Act> {
        let clear = if tool == "clear_chats" { self.root_clear_targets(args)? } else { vec![] };
        let (repo, chat) = if let Some(first) = clear.first() {
            (first.repo.clone(), Some((first.ws.clone(), first.asked.clone())))
        } else if tool == "start_chat" {
            let id = field(args, "projectId")?;
            let repo = self.store.repos()?.into_iter().find(|r| r.id == id).ok_or_else(|| anyhow!("unknown project; use list_projects"))?;
            (repo, None)
        } else {
            let (repo, ws, session) = self.root_target(field(args, "chatId")?)?;
            ensure!(!self.agents.is_reviewer(&session.id), "this chat is restricted; Root can only read it");
            (repo, Some((ws, session)))
        };
        let text = match tool {
            "start_chat" => field(args, "prompt")?.into(),
            "message_chat" => field(args, "text")?.into(),
            "answer_question" => {
                ensure!(args["answers"].is_object(), "answers must be an object");
                args["answers"].to_string()
            }
            "clear_chats" => clear.iter().flat_map(|c| c.lines(self.cloud.archive_days())).collect::<Vec<_>>().join("\n"),
            _ => String::new(),
        };
        ensure!(text.len() <= 32 * 1024, "text is too long");
        Ok(Act { tool: tool.into(), args: args.clone(), repo, chat, clear, text })
    }

    /// The workspaces to clear. Archiving one takes all its chats along, so all of them are listed.
    fn root_clear_targets(&self, args: &Value) -> Result<Vec<Clear>> {
        let ids = args["chatIds"].as_array().filter(|ids| !ids.is_empty()).ok_or_else(|| anyhow!("missing chatIds"))?;
        ensure!(ids.len() <= MAX_CLEAR, "Clear at most {MAX_CLEAR} chats at once.");
        let mut out: Vec<Clear> = Vec::new();
        for id in ids {
            let (repo, ws, asked) = self.root_target(id.as_str().unwrap_or(""))?;
            if out.iter().any(|c| c.ws.id == ws.id) {
                continue;
            }
            let target = Clear { sessions: self.store.sessions(&ws.id)?, repo, ws, asked };
            self.root_clearable(&target)?;
            out.push(target);
        }
        Ok(out)
    }

    /// Clearing never interrupts work. Checked when Root asks and again when it happens.
    fn root_clearable(&self, target: &Clear) -> Result<()> {
        let ws = self.store.workspace(&target.ws.id)?;
        ensure!(ws.archived_at.is_none(), "\"{}\" is already cleared.", ws.name);
        for session in self.store.sessions(&ws.id)? {
            // The user only agreed to the chats they saw.
            let known = target.sessions.iter().any(|s| s.id == session.id);
            ensure!(known, "\"{}\" was opened in the same workspace since then, so nothing there was cleared.", title(&ws, &session));
            ensure!(!self.agents.is_reviewer(&session.id), "\"{}\" is restricted; Root can only read it.", title(&ws, &session));
            let state = self.root_state(&session);
            ensure!(!matches!(state, "running" | "waiting"), "\"{}\" is still {state}. Stop it first, or leave it.", title(&ws, &session));
        }
        Ok(())
    }

    /// Names the user can call a project (when starting) or an open chat, each with its id.
    /// A project's name stands for its chat only while it has exactly one; otherwise it
    /// stands for nothing a command can target, and still keeps a chat with that title from taking it.
    fn root_names(&self, starting: bool) -> Result<Vec<Name>> {
        let mut out = Vec::new();
        let mut add = |name: &str, id: &str| out.push(Name { name: name.into(), id: id.into() });
        let workspaces = self.store.workspaces()?;
        for repo in self.store.repos()? {
            let mut id = repo.id.clone();
            if !starting {
                let mut chats = Vec::new();
                for ws in workspaces.iter().filter(|w| w.repo_id == repo.id) {
                    for session in self.store.sessions(&ws.id)? {
                        add(&title(ws, &session), &session.id);
                        chats.push(session.id);
                    }
                }
                id = if chats.len() == 1 { chats.remove(0) } else { format!("project:{}", repo.id) };
            }
            add(&repo.name, &id);
            if let Some((_, short)) = repo.name.rsplit_once('/') {
                add(short, &id);
            }
        }
        Ok(out)
    }

    /// Run the action, or put it in front of the user.
    async fn root_judge(self: &Arc<Self>, act: Act) -> Result<Value> {
        let answering = act.tool == "answer_question";
        let cloud = act.chat.as_ref().map(|(w, _)| w.is_cloud()).unwrap_or(act.args["where"] == "cloud") || act.clear.iter().any(|c| c.ws.is_cloud());
        // In Suneiro Cloud one chat is a whole task; a workspace of this Mac can hold several.
        let one = if cloud && act.clear.iter().all(|c| c.ws.is_cloud()) { "task" } else { "chat" };
        let values = leaves(&act.args["answers"]);
        let mut asked: Option<Ask> = None;
        let mut one_question = values.len() == 1;
        if let (true, Some((_, session))) = (answering, &act.chat) {
            let request_id = field(&act.args, "requestId")?;
            let asks = self.store.root.asks.lock();
            let open: Vec<_> = asks.iter().filter(|((s, _), _)| *s == session.id).collect();
            let ask = open.iter().find(|((_, id), _)| id == request_id).map(|(_, a)| (*a).clone());
            let ask = ask.ok_or_else(|| anyhow!("This question is no longer open."))?;
            ensure!(ask.kind == "question", "This is a permission request. Only the user can approve it, in that chat.");
            one_question &= open.len() == 1 && question_keys(&ask.schema).len() <= 1;
            asked = Some(ask);
        }
        let chats = act.clear.iter().map(|c| c.sessions.len()).sum::<usize>();
        let warn = (chats > 1).then(|| format!("This clears {chats} {one}s. You can restore them from Archive."));
        let names = self.root_names(act.tool == "start_chat")?;
        let words = self.store.root_user_words()?;
        let action = Action {
            tool: &act.tool,
            target: act.chat.as_ref().map(|(_, s)| &s.id).unwrap_or(&act.repo.id),
            text: if answering { values.first().map(String::as_str).unwrap_or("") } else { &act.text },
            quote: act.args["userQuote"].as_str().unwrap_or(""),
            asked_at: asked.as_ref().map(|a| a.at).unwrap_or_default(),
            one_question,
            cloud,
            warn: warn.as_deref(),
        };
        let decision = {
            // One lock for deciding and spending, so parallel calls can't both use the message.
            let mut origin = self.store.root.origin.lock();
            let origin = origin.as_mut().ok_or_else(|| anyhow!("no Root turn is running"))?;
            let decision = decide(origin, &action, &names, &words);
            if let (Decision::Allow, Origin::User { spent, .. }) = (&decision, origin) {
                *spent = true;
            }
            decision
        };
        match decision {
            Decision::Refuse(reason) => bail!("{reason}"),
            Decision::Allow => self.root_run(&act).await,
            Decision::Confirm(reason) => {
                let reason = match self.cloud.archive_days() {
                    Some(days) if cloud && !act.clear.is_empty() => cleared_in_cloud(&act.clear, days),
                    _ => reason,
                };
                let here = act.clear.iter().any(|c| !c.ws.is_cloud());
                let reason = if here { format!("{reason} {}", crate::archive::RULE) } else { reason };
                let id = uuid::Uuid::new_v4().to_string();
                let (chat_id, workspace_id) = act.chat.as_ref().map(|(w, s)| (s.id.clone(), w.id.clone())).unzip();
                // One card may clear chats in several projects; it names them all.
                let many = chats > 1;
                let mut projects: Vec<&str> = act.clear.iter().map(|c| c.repo.name.as_str()).collect();
                projects.sort_unstable();
                projects.dedup();
                let project = if many { projects.join(", ") } else { act.repo.name.clone() };
                let (chat_id, workspace_id) = if many { (None, None) } else { (chat_id, workspace_id) };
                let chat_title = act.chat.as_ref().map(|(w, s)| title(w, s)).unwrap_or_default();
                let chat_title = if many { format!("{chats} {one}s") } else { chat_title };
                // The question and the answers themselves, not the JSON around them.
                let (question, shown) = match &asked {
                    Some(ask) => question_and_answer(ask, &act.args["answers"]),
                    None => (String::new(), act.text.clone()),
                };
                let mut cards = self.store.root.cards.lock();
                ensure!(cards.len() < MAX_CARDS, "The user already has {MAX_CARDS} of your requests open. Wait for their answers.");
                self.store.root_card(
                    &id,
                    &json!({"from": "Suneiro", "requestId": id, "tool": act.tool, "projectId": act.repo.id, "project": project, "title": chat_title, "chatId": chat_id}),
                )?;
                cards.insert(id.clone(), act.clone());
                drop(cards);
                let verb = match act.tool.as_str() {
                    "start_chat" if cloud => "start a Suneiro Cloud task",
                    "start_chat" => "start a chat",
                    "message_chat" => "send a message",
                    "stop_chat" => &format!("stop a {one}"),
                    "clear_chats" if many => &format!("clear {chats} {one}s"),
                    "clear_chats" => &format!("clear a {one}"),
                    _ => "answer a question",
                };
                self.emitter.emit(Event::Question {
                    session_id: ROOT_ID.into(),
                    request_id: id.clone(),
                    message: format!("Root wants to {verb} in {project}"),
                    schema: json!({
                        "type": "object",
                        "required": ["decision"],
                        "properties": {"decision": {"type": "string", "oneOf": [{"const": "allow", "title": "Allow"}, {"const": "deny", "title": "Don't allow"}]}},
                        "x-suneiro-root": {
                            "verb": verb, "reason": reason, "project": project, "chat": chat_title, "question": question, "text": shown,
                            "chatId": chat_id, "workspaceId": workspace_id,
                        }
                    }),
                    tool_call_id: None,
                    auto_resolve_ms: None,
                });
                Ok(json!({
                    "status": "waiting_for_user", "held": true, "executed": false, "requestId": id, "why": reason,
                    "project": project, "title": chat_title, "chatId": chat_id, "workspaceId": workspace_id,
                    "next": "Nothing was sent or changed. It is held until the user clicks Allow on the card in this Root chat. Say that it waits for their click. You get the result as a note from Suneiro after the click; don't call the tool again.",
                }))
            }
        }
    }

    /// The user's click on one of Root's cards.
    pub(crate) async fn root_decide(self: &Arc<Self>, request_id: &str, response: &Value) -> Result<()> {
        let act = self.store.root.cards.lock().remove(request_id).ok_or_else(|| anyhow!("this request is no longer open"))?;
        self.emitter.emit(Event::QuestionResolved { session_id: ROOT_ID.into(), request_id: request_id.into() });
        let allowed = response["action"] == "accept" && response["content"]["decision"] == "allow";
        let result = if allowed {
            self.store.root_card_running(request_id)?;
            self.root_run(&act).await
        } else {
            Err(anyhow!("The user did not allow this."))
        };
        // Err means nothing happened. A half-finished or uncertain action says so in `executed`.
        let (executed, text) = match &result {
            Ok(value) => (value["executed"].clone(), value.to_string()),
            Err(e) => (json!(false), format!("{e:#}")),
        };
        self.root_row(request_id, &act.tool, &act.args, result.is_ok(), &text);
        let target = result.as_ref().ok();
        let of = |key: &str, held: Option<String>| target.map(|v| v[key].clone()).unwrap_or_else(|| json!(held));
        let kind = match &executed {
            _ if !allowed => "declined",
            Value::Bool(true) => "allowed",
            Value::String(partial) => partial.as_str(),
            _ => "failed",
        };
        self.store.root_result(
            request_id,
            &json!({
                "from": "Suneiro", "kind": kind, "executed": executed, "requestId": request_id, "tool": act.tool,
                "projectId": act.repo.id, "project": act.repo.name,
                "title": of("title", act.chat.as_ref().map(|(w, s)| title(w, s))),
                "chatId": of("chatId", act.chat.as_ref().map(|(_, s)| s.id.clone())),
                "result": target.map(|v| if v["done"].is_null() { v["problem"].clone() } else { v["done"].clone() }).unwrap_or_else(|| json!(clip(&text, 500))),
            }),
        )?;
        self.store.root_card_done(request_id)?;
        self.root_heard_user()?;
        if allowed {
            result.map(|_| ())
        } else {
            Ok(())
        }
    }

    /// Do it. An error means nothing happened; anything less certain is an Ok value that says so.
    async fn root_run(self: &Arc<Self>, act: &Act) -> Result<Value> {
        if !act.clear.is_empty() {
            return self.root_clear(act).await;
        }
        let Some((ws, session)) = &act.chat else { return self.root_start(act).await };
        let unsure = |e: anyhow::Error| Ok(unfinished("unknown", &e, &act.repo, ws, Some(session)));
        let done = match act.tool.as_str() {
            "message_chat" => {
                self.store.root_follow(&session.id, true)?;
                let text = from_root(&act.text);
                let state = self.root_state(session);
                ensure!(state != "waiting", "This chat is waiting for an answer to its question or permission request. Settle that first.");
                if state == "running" {
                    ensure!(
                        ws.is_cloud() || self.agents.can_steer(&session.id),
                        "This chat is busy and its agent can't take messages mid-turn. You'll get a note when it finishes; send it then."
                    );
                    if let Err(e) = self.steer(&session.id, text, vec![]).await {
                        return unsure(e);
                    }
                } else if let Err(e) = self.send_prompt(&session.id, text, vec![], None).await {
                    return if self.root_unconfirmed(ws) { unsure(e) } else { Err(e) };
                }
                "message sent"
            }
            "stop_chat" => {
                // A Cloud chat may run without this Mac knowing; the server decides there.
                let local = !ws.is_cloud();
                ensure!(!local || self.agents.is_running(&session.id), "This chat isn't running, so there is nothing to stop.");
                if let Err(e) = self.cancel_prompt(&session.id).await {
                    return unsure(e);
                }
                // Killing an agent that ignores the stop takes a moment to show.
                for _ in 0..40 {
                    if !local || !self.agents.is_running(&session.id) {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                if local && !self.agents.is_running(&session.id) { "stopped" } else { "stop requested" }
            }
            "answer_question" => {
                let request_id = field(&act.args, "requestId")?;
                let key = (session.id.clone(), request_id.to_string());
                match self.store.root.asks.lock().get(&key).map(|a| a.kind) {
                    Some("question") => {}
                    Some(_) => bail!("This is a permission request. Only the user can approve it, in that chat."),
                    None => bail!("This question is no longer open."),
                }
                self.store.root_follow(&session.id, true)?;
                let response = json!({"action": "accept", "content": act.args["answers"]});
                let sent = if ws.is_cloud() {
                    self.cloud.answer_question(&session.id, request_id, response).await
                } else {
                    self.agents.answer_question(&session.id, request_id, response).await
                };
                if let Err(e) = sent {
                    return unsure(e);
                }
                "answered"
            }
            _ => bail!("unknown action"),
        };
        Ok(outcome(done, &act.repo, ws, session))
    }

    /// Archive each target. The folder of one on this Mac stays as it is.
    async fn root_clear(&self, act: &Act) -> Result<Value> {
        let (mut cleared, mut unsure, mut dated, mut problems, mut scripts) = (0, false, false, Vec::new(), Vec::new());
        for target in &act.clear {
            let ws = &target.ws;
            let result = match self.root_clearable(target) {
                // Suneiro Cloud may have archived it although the answer got lost.
                Ok(()) => self.archive_workspace(&ws.id).await.inspect_err(|_| unsure |= ws.is_cloud()),
                Err(e) => Err(e),
            };
            match result {
                Ok(done) => {
                    dated |= !ws.is_cloud() && done.delete_at.is_some();
                    scripts.extend(done.script_failed.map(|e| format!("{}: {e}", target.lines(self.cloud.archive_days()).join(", "))));
                }
                Err(e) => {
                    problems.push(format!("{}: {}", target.lines(self.cloud.archive_days()).join(", "), clip(&format!("{e:#}"), 200)));
                    continue;
                }
            }
            cleared += target.sessions.len();
            for s in &target.sessions {
                self.store.root_follow(&s.id, false)?;
            }
            if !ws.is_cloud() {
                self.emitter.emit(Event::WorkspaceStatus { workspace_id: ws.id.clone(), status: "archived".into() });
            }
        }
        let first = &act.clear[0];
        let total = act.clear.iter().map(|c| c.sessions.len()).sum::<usize>();
        let mut value = outcome("cleared", &first.repo, &first.ws, &first.asked);
        if total > 1 {
            value["title"] = json!(format!("{cleared} chats"));
            value["chatId"] = Value::Null;
        }
        // The app shows it with the step: clearing at the user's word has no card that could say it.
        if dated {
            value["afterwards"] = json!(crate::archive::RULE);
        }
        if !scripts.is_empty() {
            value["archiveScriptFailed"] = json!(scripts);
        }
        if problems.is_empty() {
            return Ok(value);
        }
        let problem = format!("Cleared {cleared} of {total}. Not cleared: {}", problems.join("; "));
        ensure!(cleared > 0 || unsure, "{problem}");
        value["done"] = Value::Null;
        value["executed"] = json!(if unsure { "unknown" } else { "partial" });
        value["problem"] = json!(problem);
        Ok(value)
    }

    /// Suneiro Cloud never confirmed the last prompt, so it may have arrived.
    fn root_unconfirmed(&self, ws: &Workspace) -> bool {
        ws.is_cloud() && self.cloud.unconfirmed(&ws.id).unwrap_or(true)
    }

    async fn root_start(self: &Arc<Self>, act: &Act) -> Result<Value> {
        // Checked first, so that a full or paused project doesn't end up with an empty chat.
        self.agents.admissions.check(&self.store, &act.repo.id).context("nothing was created")?;
        let (ws, session) = if act.args["where"] == "cloud" {
            let ws = self.create_cloud_workspace(&act.repo.id, None, None).await?;
            let session = self.store.sessions(&ws.id)?.into_iter().next();
            (ws, session.context("the cloud task has no chat"))
        } else {
            let settings = self.settings();
            let (agent, model, effort) = match settings.loadout.first() {
                Some(l) => (l.agent.clone(), Some(l.model.clone()), l.effort.clone()),
                None => (settings.default_agent.clone(), None, None),
            };
            self.agents.def(&agent)?;
            let ws = self.create_workspace(&act.repo.id).await?;
            self.emitter.emit(Event::WorkspaceAdded { workspace: ws.clone() });
            let session = self.create_session(&ws.id, &agent, model, effort);
            (ws, session)
        };
        // From here on something exists, whatever happens.
        let session = match session {
            Ok(session) => session,
            Err(e) => return Ok(unfinished("partial", &e, &act.repo, &ws, None)),
        };
        let sent = match self.store.root_follow(&session.id, true) {
            Ok(()) => self.send_prompt(&session.id, from_root(&act.text), vec![], None).await,
            Err(e) => Err(e),
        };
        if let Err(e) = sent {
            let kind = if self.root_unconfirmed(&ws) { "unknown" } else { "partial" };
            return Ok(unfinished(kind, &e, &act.repo, &ws, Some(&session)));
        }
        let ws = self.store.workspace(&ws.id).unwrap_or(ws);
        let session = self.store.session(&session.id).unwrap_or(session);
        Ok(outcome("started", &act.repo, &ws, &session))
    }

    // ---- Reading ----

    fn root_target(&self, chat_id: &str) -> Result<(Repo, Workspace, Session)> {
        ensure!(!is_root(chat_id), "that is this chat");
        let session = self.store.session(chat_id).map_err(|_| anyhow!("unknown chat; use list_chats"))?;
        let ws = self.store.workspace(&session.workspace_id)?;
        Ok((self.store.repo(&ws.repo_id)?, ws, session))
    }

    fn root_state(&self, session: &Session) -> &'static str {
        if self.store.root.asks.lock().keys().any(|(s, _)| *s == session.id) {
            return "waiting";
        }
        if self.agents.is_running(&session.id) || self.cloud.is_running(&session.id) {
            return "running";
        }
        let inbox = self.store.inbox().unwrap_or_default();
        let has = |kinds: &[&str]| inbox.iter().any(|i| i.session_id == session.id && kinds.contains(&i.kind.as_str()));
        if has(&["question", "permission"]) {
            "waiting"
        } else if has(&["failure"]) {
            "failed"
        } else {
            "done"
        }
    }

    fn root_events(&self, ws: &Workspace, session: &Session, limit: usize) -> Result<Vec<Value>> {
        if !ws.is_cloud() {
            return self.store.recent_events(&session.id, limit);
        }
        let mut events = self.cloud.events(&session.id).unwrap_or_default();
        let skip = events.len().saturating_sub(limit);
        Ok(events.split_off(skip))
    }

    /// Projects this turn may read: what the user's message is about, or where the notes came from.
    fn root_scope(&self) -> Result<Vec<String>> {
        let origin = self.store.root.origin.lock().clone();
        Ok(match origin {
            Some(Origin::User { text, .. }) => scope(&text, &self.root_names(true)?),
            Some(Origin::Notes { projects }) => projects,
            None => vec![],
        })
    }

    fn root_readable(&self, repo: &Repo) -> Result<()> {
        if self.root_scope()?.contains(&repo.id) {
            return Ok(());
        }
        let notes = matches!(&*self.store.root.origin.lock(), Some(Origin::Notes { .. }));
        bail!(
            "You can't read {} in this turn: {}",
            repo.name,
            if notes { "it was started by a note from another project. If the user needs this, ask them." } else { "the user's message isn't about it. If you need it, ask them to name it." }
        )
    }

    fn root_projects(&self) -> Result<Value> {
        // Every name helps to start a chat; a note turn gets only its own projects.
        let notes = matches!(&*self.store.root.origin.lock(), Some(Origin::Notes { .. }));
        let scope = self.root_scope()?;
        let workspaces = self.store.workspaces()?;
        let projects: Vec<Value> = self
            .store
            .repos()?
            .into_iter()
            .filter(|r| !notes || scope.contains(&r.id))
            .map(|r| json!({"projectId": r.id, "name": r.name, "path": r.path, "readable": scope.contains(&r.id), "openChats": workspaces.iter().filter(|w| w.repo_id == r.id).count()}))
            .collect();
        Ok(json!({"now": local_time(now()), "projects": projects}))
    }

    /// The readable projects, or just the one asked for.
    fn root_repos(&self, args: &Value) -> Result<HashMap<String, Repo>> {
        let scope = self.root_scope()?;
        let mut repos: HashMap<String, Repo> = self.store.repos()?.into_iter().map(|r| (r.id.clone(), r)).collect();
        if let Some(id) = args["projectId"].as_str() {
            self.root_readable(repos.get(id).ok_or_else(|| anyhow!("unknown project; use list_projects"))?)?;
            repos.retain(|key, _| key == id);
        }
        repos.retain(|key, _| scope.contains(key));
        Ok(repos)
    }

    fn root_list(&self, args: &Value) -> Result<Value> {
        let repos = self.root_repos(args)?;
        let only: Vec<&String> = repos.values().map(|r| &r.name).collect();
        let mut chats = Vec::new();
        for ws in self.store.workspaces()? {
            let Some(repo) = repos.get(&ws.repo_id) else { continue };
            for session in self.store.sessions(&ws.id)? {
                let mut state = self.root_state(&session);
                let seen = tools::digest(&self.root_events(&ws, &session, 300)?);
                if state == "done" && seen.prompt.is_empty() {
                    state = "empty";
                }
                if args["state"].as_str().is_some_and(|want| want != state) {
                    continue;
                }
                let updated = seen.updated.max(session.created_at);
                let waiting: Vec<Value> = self
                    .store
                    .root
                    .asks
                    .lock()
                    .iter()
                    .filter(|((s, _), _)| *s == session.id)
                    .map(|((_, id), a)| json!({"requestId": id, "kind": a.kind, "message": clip(&a.message, 600), "questions": a.schema["properties"]}))
                    .collect();
                chats.push((
                    updated,
                    json!({
                        "chatId": session.id, "workspaceId": ws.id, "projectId": repo.id, "project": repo.name, "title": title(&ws, &session),
                        "runs": if ws.is_cloud() { "Suneiro Cloud" } else { "this Mac" }, "branch": ws.branch, "state": state,
                        "doing": if state == "running" { json!(seen.doing) } else { Value::Null },
                        "lastPrompt": clip(&seen.prompt, 200), "lastMessage": clip(&seen.reply, 500), "waitingFor": waiting, "updated": local_time(updated),
                    }),
                ));
            }
        }
        chats.sort_by_key(|(updated, _)| -updated);
        let total = chats.len();
        let chats: Vec<Value> = chats.into_iter().take(60).map(|(_, v)| v).collect();
        Ok(json!({"note": tools::DATA, "now": local_time(now()), "projects": only, "total": total, "chats": chats}))
    }

    fn root_read(&self, args: &Value) -> Result<Value> {
        let (repo, ws, session) = self.root_target(field(args, "chatId")?)?;
        self.root_readable(&repo)?;
        let limit = args["limit"].as_u64().unwrap_or(20).clamp(1, 60) as usize;
        let before = args["before"].as_u64().map(|n| n as usize);
        let messages = tools::messages(&if ws.is_cloud() { self.cloud.events(&session.id)? } else { self.store.events(&session.id)? });
        let end = before.unwrap_or(messages.len()).min(messages.len());
        let start = end.saturating_sub(limit);
        let page: Vec<Value> = messages[start..end].iter().map(|m| json!({"from": m.from, "text": clip(&m.text, 4000), "at": m.ts.map(local_time)})).collect();
        Ok(json!({
            "note": tools::DATA, "chatId": session.id, "workspaceId": ws.id, "project": repo.name, "title": title(&ws, &session),
            "state": self.root_state(&session), "messages": page, "before": if start > 0 { json!(start) } else { Value::Null },
        }))
    }

    fn root_search(&self, args: &Value) -> Result<Value> {
        let query = field(args, "query")?.trim().to_lowercase();
        ensure!(query.chars().count() >= 2, "query is too short");
        let archived = args["archived"] == true;
        let mut hits = Vec::new();
        for repo in self.root_repos(args)?.into_values() {
            let all = if archived { self.store.all_workspaces()? } else { self.store.workspaces()? };
            for ws in all.into_iter().filter(|w| w.repo_id == repo.id) {
                for session in self.store.sessions(&ws.id)? {
                    let events = if ws.is_cloud() { self.cloud.events(&session.id).unwrap_or_default() } else { self.store.events_containing(&session.id, &query)? };
                    let found = tools::matches(&events, &query);
                    if found.is_empty() && !title(&ws, &session).to_lowercase().contains(&query) {
                        continue;
                    }
                    hits.push(json!({
                        "chatId": session.id, "workspaceId": ws.id, "project": repo.name, "title": title(&ws, &session),
                        "archived": ws.archived_at.is_some(), "deletedForGoodAfter": ws.delete_at.map(local_time), "state": self.root_state(&session), "matches": found,
                    }));
                    if hits.len() >= 25 {
                        return Ok(json!({"note": tools::DATA, "chats": hits, "more": true}));
                    }
                }
            }
        }
        Ok(json!({"note": tools::DATA, "chats": hits, "more": false}))
    }
}

/// Notes are chats' words; resending one must not turn it into the user's.
fn ensure_typed(text: &str) -> Result<()> {
    ensure!(!text.trim_start().starts_with(FROM_CHATS), "notes from chats can't be sent as your own message");
    Ok(())
}

/// Every value inside an answers object.
fn leaves(value: &Value) -> Vec<String> {
    match value {
        Value::Null => vec![],
        Value::Object(map) => map.values().flat_map(leaves).collect(),
        Value::Array(items) => items.iter().flat_map(leaves).collect(),
        Value::String(text) => vec![text.clone()],
        other => vec![other.to_string()],
    }
}

fn field<'a>(args: &'a Value, key: &str) -> Result<&'a str> {
    args[key].as_str().filter(|s| !s.trim().is_empty()).ok_or_else(|| anyhow!("missing {key}"))
}

fn title(ws: &Workspace, session: &Session) -> String {
    // A cloud task has one chat, and the user's own name for the task is the workspace's.
    let names = if ws.is_cloud() { [&ws.title, &session.title] } else { [&session.title, &ws.title] };
    names.into_iter().chain([&ws.name]).find(|t| !t.is_empty()).cloned().unwrap_or_default()
}

impl Clear {
    /// What a card shows: one line per chat, whatever else the card says.
    /// `days`: after how many the cloud deletes an archived chat, which it can restore until then.
    fn lines(&self, days: Option<u64>) -> Vec<String> {
        let line = |s: &Session| {
            let name = title(&self.ws, s).split_whitespace().collect::<Vec<_>>().join(" ");
            format!("{}: {}{}", self.repo.name, clip(&name, 120), match (self.ws.is_cloud(), days) {
                (false, _) => "",
                (true, Some(_)) => " (Cloud)",
                (true, None) => " (Cloud, may not be restorable)",
            })
        };
        self.sessions.iter().map(line).collect()
    }
}

/// Why clearing Cloud chats needs the user's OK, where the cloud deletes archived chats.
fn cleared_in_cloud(clear: &[Clear], days: u64) -> String {
    let (cloud, local) = clear.iter().partition::<Vec<_>, _>(|c| c.ws.is_cloud());
    let days = if days == 1 { "1 day".into() } else { format!("{days} days") };
    let (which, them) = match (cloud.len(), local.is_empty()) {
        (1, true) => ("This task goes to the archive. Suneiro Cloud deletes it", "it"),
        (1, false) => ("These tasks go to the archive. Suneiro Cloud deletes the Cloud task", "it"),
        (_, true) => ("These tasks go to the archive. Suneiro Cloud deletes them", "them"),
        (_, false) => ("These tasks go to the archive. Suneiro Cloud deletes the Cloud tasks", "them"),
    };
    format!("{which} for good after {days}. Until then you can restore {them} there.")
}

/// What an action did, with what the UI needs to link to the chat.
fn outcome(done: &str, repo: &Repo, ws: &Workspace, session: &Session) -> Value {
    json!({"done": done, "executed": true, "chatId": session.id, "workspaceId": ws.id, "project": repo.name, "title": title(ws, session)})
}

/// An action that left something behind ("partial") or may have arrived ("unknown").
fn unfinished(executed: &str, problem: &anyhow::Error, repo: &Repo, ws: &Workspace, session: Option<&Session>) -> Value {
    let next = if executed == "partial" {
        "The new chat exists, but it never got its message. Tell the user; don't start another one."
    } else {
        "It may or may not have arrived. Tell the user, and check the chat before trying again."
    };
    json!({
        "executed": executed, "problem": clip(&format!("{problem:#}"), 500), "chatId": session.map(|s| &s.id), "workspaceId": ws.id,
        "project": repo.name, "title": session.map(|s| title(ws, s)).unwrap_or_else(|| ws.name.clone()), "next": next,
    })
}

/// The questions in a form, without the free-text fields that go with them
/// (same rules as apps/desktop/src/lib/questions.ts).
fn question_keys(schema: &Value) -> Vec<&String> {
    let Some(fields) = schema["properties"].as_object() else { return vec![] };
    fields
        .iter()
        .filter(|(key, field)| {
            let custom = key.strip_suffix("_custom").is_some_and(|base| fields.contains_key(base));
            !custom && field["_meta"]["codex"]["role"] != "user_note"
        })
        .map(|(key, _)| key)
        .collect()
}

/// What the chat asked and what would be answered, as text for the card.
fn question_and_answer(ask: &Ask, answers: &Value) -> (String, String) {
    let keys = question_keys(&ask.schema);
    let label = |key: &str| {
        let field = &ask.schema["properties"][key];
        // Codex puts the question in the title, Claude in the description.
        let order = if field["_meta"]["codex"].is_object() { ["title", "description"] } else { ["description", "title"] };
        order.iter().find_map(|k| field[*k].as_str()).filter(|s| !s.trim().is_empty()).unwrap_or(key).to_string()
    };
    let mut question: Vec<String> = Some(ask.message.trim().to_string()).filter(|m| !m.is_empty()).into_iter().collect();
    for key in &keys {
        let field = &ask.schema["properties"][key.as_str()];
        // A lone question's text is the message itself; its title is only a short header.
        let header = keys.len() == 1 && !question.is_empty() && field["description"].is_null() && !field["_meta"]["codex"].is_object();
        let label = label(key);
        if !header && label != **key && !question.contains(&label) {
            question.push(label);
        }
    }
    let answers = answers.as_object();
    let many = answers.is_some_and(|a| a.len() > 1);
    let lines: Vec<String> = answers
        .into_iter()
        .flatten()
        .map(|(key, value)| {
            let value = leaves(value).join(", ");
            if many || !keys.contains(&key) { format!("{}: {value}", label(key)) } else { value }
        })
        .collect();
    (question.join("\n"), lines.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The days are named only when the cloud has said that they count; before that nothing is promised.
    #[test]
    fn the_card_that_clears_cloud_chats_says_what_the_cloud_said() {
        let clear = |path: &str| Clear {
            repo: Repo { id: "r".into(), name: "web-shop".into(), path: "/r".into(), default_branch: "main".into() },
            ws: Workspace {
                id: "w".into(), repo_id: "r".into(), name: "tokyo".into(), branch: "b".into(), base_branch: "main".into(), path: path.into(),
                status: "ready".into(), created_at: 0, title: "Job".into(), archived_at: None, delete_at: None, unread: false,
            },
            asked: session(),
            sessions: vec![session()],
        };
        fn session() -> Session {
            Session { id: "s".into(), workspace_id: "w".into(), agent_id: "claude".into(), acp_session_id: None, title: String::new(), created_at: 0, model: None, effort: None, parent_session_id: None }
        }
        let (cloud, local) = (clear("phantom://w"), clear("/w"));
        assert_eq!(cloud.lines(None), ["web-shop: Job (Cloud, may not be restorable)"]);
        assert_eq!(cloud.lines(Some(30)), ["web-shop: Job (Cloud)"]);
        assert_eq!(local.lines(Some(30)), ["web-shop: Job"]);
        assert_eq!(
            cleared_in_cloud(std::slice::from_ref(&cloud), 30),
            "This task goes to the archive. Suneiro Cloud deletes it for good after 30 days. Until then you can restore it there."
        );
        // About a workspace of this Mac the card has its own sentence (`archive::RULE`).
        assert_eq!(
            cleared_in_cloud(&[local, cloud], 1),
            "These tasks go to the archive. Suneiro Cloud deletes the Cloud task for good after 1 day. Until then you can restore it there."
        );
    }

    /// The first build of Root had one more column here; counting failed and notes came again and again.
    #[test]
    fn a_data_folder_from_the_first_root_build_counts_notes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("db.sqlite");
        let old = rusqlite::Connection::open(&path).unwrap();
        old.execute_batch(
            "CREATE TABLE root_counters (session_id TEXT PRIMARY KEY, wakes INTEGER NOT NULL DEFAULT 0, replies INTEGER NOT NULL DEFAULT 0);
             INSERT INTO root_counters VALUES ('chat', 2, 1);",
        )
        .unwrap();
        drop(old);
        for wakes in [3, 4] {
            let store = Store::open(&path).unwrap();
            store.root_woke("chat").unwrap();
            assert_eq!(store.root_wakes("chat").unwrap(), (wakes, wakes));
        }
    }

    #[test]
    fn a_card_shows_the_question_and_the_answer() {
        let ask = |message: &str, properties: Value| Ask { kind: "question", message: message.into(), schema: json!({"properties": properties}), at: 0 };
        let one = json!({"question_0": {"title": "Currency", "type": "string"}, "question_0_custom": {"title": "Other", "description": "Type your own answer"}});
        let claude = ask("Which currency?", one);
        assert_eq!(question_keys(&claude.schema), ["question_0"]);
        assert_eq!(question_and_answer(&claude, &json!({"question_0": "EUR"})), ("Which currency?".into(), "EUR".into()));
        let own = question_and_answer(&claude, &json!({"question_0_custom": "CHF"}));
        assert_eq!(own.1, "Type your own answer: CHF");
        let codex = |title: &str| json!({"title": title, "description": "Header", "_meta": {"codex": {}}});
        let codex = ask("", json!({"a": codex("Which database?"), "b": codex("Drop the old tables?")}));
        assert_eq!(
            question_and_answer(&codex, &json!({"a": "Postgres", "b": "Yes"})),
            ("Which database?\nDrop the old tables?".into(), "Which database?: Postgres\nDrop the old tables?: Yes".into())
        );
    }

    /// Events are stored a moment late, and Root may read in that moment.
    #[tokio::test]
    async fn root_reads_what_a_chat_said_just_now() {
        let tmp = tempfile::tempdir().unwrap();
        let core = Core::new(tmp.path(), Arc::new(|_| {})).unwrap();
        core.store.add_repo(&Repo { id: "r".into(), name: "web-shop".into(), path: "/r".into(), default_branch: "main".into() }).unwrap();
        core.store
            .add_workspace(&Workspace {
                id: "w".into(), repo_id: "r".into(), name: "tokyo".into(), branch: "b".into(), base_branch: "main".into(), path: "/w".into(),
                status: "ready".into(), created_at: 0, title: "Job".into(), archived_at: None, delete_at: None, unread: false,
            })
            .unwrap();
        core.store
            .add_session(&Session { id: "s".into(), workspace_id: "w".into(), agent_id: "claude".into(), acp_session_id: None, title: String::new(), created_at: 0, model: None, effort: None, parent_session_id: None })
            .unwrap();
        *core.store.root.origin.lock() = Some(Origin::User { text: "What happens in web-shop?".into(), at: now(), spent: false });
        for (tool, args) in [("read_chat", json!({"chatId": "s"})), ("list_chats", json!({})), ("search_chats", json!({"query": "marker-search_chats"}))] {
            let said = format!("marker-{tool}");
            core.store.append_event("s", json!({"type": "userMessage", "sessionId": "s", "text": said, "ts": now()}));
            let seen = core.root_tool(tool, &args).await.unwrap().to_string();
            assert!(seen.contains(&said), "{tool}: {seen}");
        }
        core.shutdown();
    }

    /// The limits per chat are covered end to end in tests/root_chat.rs.
    #[test]
    fn many_chats_together_are_limited_too() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::open(&tmp.path().join("t.sqlite")).unwrap();
        for i in 0..WAKES.1 {
            store.root_woke(&format!("c{i}")).unwrap();
        }
        store.root_note("another", "question", "hi", None).unwrap();
        let (due, held) = store.root_due().unwrap();
        assert_eq!((due.len(), held), (0, 1));
    }
}
