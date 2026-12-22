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
use policy::{decide, external, Action, Decision, Origin};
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

/// Since the user last wrote: how often one chat (all chats) may wake Root, and
/// how often Root may answer one chat (all chats) on its own.
const WAKES: (i64, i64) = (5, 20);
const REPLIES: (i64, i64) = (2, 6);
const MAX_NOTE: usize = 2000;
const MAX_HELD: i64 = 20;
const MAX_CARDS: usize = 5;
const BATCH: usize = 10;

pub const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS root_notes (
 id INTEGER PRIMARY KEY AUTOINCREMENT, dedupe TEXT UNIQUE, session_id TEXT NOT NULL, kind TEXT NOT NULL,
 text TEXT NOT NULL, created_at INTEGER NOT NULL, delivered INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS root_follow (session_id TEXT PRIMARY KEY, since INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS root_counters (session_id TEXT PRIMARY KEY, wakes INTEGER NOT NULL DEFAULT 0, replies INTEGER NOT NULL DEFAULT 0);
"#;

/// A question or permission request a chat is waiting on.
#[derive(Clone)]
struct Ask {
    kind: &'static str,
    message: String,
    schema: Value,
}

/// Something Root wants to do.
#[derive(Clone)]
struct Act {
    tool: String,
    args: Value,
    repo: Repo,
    /// The target chat; none when starting one.
    chat: Option<(Workspace, Session)>,
    text: String,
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
                store.root_ask(session_id, request_id, Ask { kind: "question", message: message.clone(), schema: schema.clone() })?;
            }
            Event::PermissionRequest { session_id, request_id, tool_call, .. } if !is_root(session_id) => {
                let title = tool_call["title"].as_str().unwrap_or("a tool");
                store.root_ask(session_id, request_id, Ask { kind: "permission", message: title.into(), schema: Value::Null })?;
            }
            Event::QuestionResolved { session_id, request_id } | Event::PermissionResolved { session_id, request_id } => {
                state.asks.lock().remove(&(session_id.clone(), request_id.clone()));
            }
            Event::TurnEnd { session_id, stop_reason, ts } => {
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
            Event::SessionState { session_id, state: s, error: Some(error) } if s == "error" && store.root_follows(session_id, now())? => {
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

    /// (this chat, all chats) for a counter column.
    fn root_count(&self, column: &str, session_id: &str) -> Result<(i64, i64)> {
        Ok(self.conn.lock().query_row(
            &format!("SELECT COALESCE(SUM(CASE WHEN session_id=?1 THEN {column} END),0), COALESCE(SUM({column}),0) FROM root_counters"),
            [session_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?)
    }

    /// Whether Root may still answer this chat without hearing from the user.
    fn root_may_reply(&self, session_id: &str) -> Result<bool> {
        let (own, total) = self.root_count("replies", session_id)?;
        Ok(own < REPLIES.0 && total < REPLIES.1)
    }

    fn root_bump(&self, column: &str, session_id: &str) -> Result<()> {
        self.conn.lock().execute(
            &format!("INSERT INTO root_counters (session_id,{column}) VALUES (?1,1) ON CONFLICT(session_id) DO UPDATE SET {column}={column}+1"),
            [session_id],
        )?;
        Ok(())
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
            let (own, total) = self.root_count("wakes", &note.1)?;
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
        let mut words: Vec<String> = self
            .events(ROOT_ID)?
            .iter()
            .filter(|e| e["type"] == "userMessage")
            .filter_map(|e| e["text"].as_str())
            .filter(|t| !t.starts_with(FROM_CHATS))
            .map(String::from)
            .collect();
        if let Some(Origin::User(text)) = &*self.root.origin.lock() {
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
        for (_, id, kind, text) in &due {
            let Ok((repo, ws, session)) = self.root_target(id) else { continue };
            notes.push(json!({"chatId": id, "workspaceId": ws.id, "project": repo.name, "title": title(&ws, &session), "kind": kind, "text": text}));
            if !chats.contains(id) {
                chats.push(id.clone());
            }
        }
        let ids: Vec<i64> = due.iter().map(|n| n.0).chain(results.iter().map(|r| r.0)).collect();
        if notes.is_empty() {
            return self.store.root_delivered(&ids);
        }
        let before = self.store.root.origin.lock().replace(Origin::Notes(chats.clone()));
        let text = format!("{FROM_CHATS}\n{}\n\n{}", Value::from(notes), tools::NOTES_FOOTER);
        if let Err(e) = self.agents.prompt_brief(ROOT_ID, text) {
            *self.store.root.origin.lock() = before;
            return Err(e);
        }
        for id in &chats {
            self.store.root_bump("wakes", id)?;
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
        let before = self.store.root.origin.lock().replace(Origin::User(text.clone()));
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
        let before = self.store.root.origin.lock().replace(Origin::User(text.clone()));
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
        match name {
            "list_projects" => self.root_projects(),
            "list_chats" => self.root_list(args),
            "read_chat" => self.root_read(args),
            "search_chats" => self.root_search(args),
            "follow_chat" => {
                let (repo, ws, session) = self.root_target(field(args, "chatId")?)?;
                let follow = args["follow"].as_bool().unwrap_or(true);
                self.store.root_follow(&session.id, follow)?;
                Ok(outcome(if follow { "following" } else { "not following" }, &repo, &ws, &session))
            }
            "start_chat" | "message_chat" | "stop_chat" | "answer_question" => {
                let act = self.root_act(name, args)?;
                self.root_judge(act).await
            }
            _ => bail!("unknown Root tool"),
        }
    }

    fn root_act(&self, tool: &str, args: &Value) -> Result<Act> {
        let (repo, chat) = if tool == "start_chat" {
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
            _ => String::new(),
        };
        ensure!(text.len() <= 32 * 1024, "text is too long");
        Ok(Act { tool: tool.into(), args: args.clone(), repo, chat, text })
    }

    /// Run the action, or put it in front of the user.
    async fn root_judge(self: &Arc<Self>, act: Act) -> Result<Value> {
        let origin = self.store.root.origin.lock().clone().ok_or_else(|| anyhow!("no Root turn is running"))?;
        let chat_id = act.chat.as_ref().map(|(_, s)| s.id.clone());
        let chat_title = act.chat.as_ref().map(|(w, s)| title(w, s)).unwrap_or_default();
        let from_note_chat = matches!((&origin, &chat_id), (Origin::Notes(chats), Some(id)) if chats.contains(id));
        let cloud = act.chat.is_none() && act.args["where"] == "cloud";
        let decision = decide(
            &origin,
            &Action {
                tool: &act.tool,
                project: &act.repo.name,
                chat: &chat_title,
                text: &act.text,
                quote: act.args["userQuote"].as_str().unwrap_or(""),
                answers: &leaves(&act.args["answers"]),
                only_project: self.store.repos()?.len() == 1,
                from_note_chat,
                cloud,
            },
            &self.store.root_user_words()?,
        );
        match decision {
            Decision::Refuse(reason) => bail!("{reason}"),
            Decision::Allow => {
                if let (Origin::Notes(_), Some(id)) = (&origin, &chat_id) {
                    ensure!(
                        self.store.root_may_reply(id)?,
                        "You already replied to chats on your own as often as allowed. Tell the user what is open instead; it continues when they write to you."
                    );
                    self.store.root_bump("replies", id)?;
                }
                self.root_run(&act).await
            }
            Decision::Confirm(reason) => {
                let id = uuid::Uuid::new_v4().to_string();
                // The answers themselves, not the JSON around them.
                let shown = if act.tool == "answer_question" { leaves(&act.args["answers"]).join("\n") } else { act.text.clone() };
                let mut cards = self.store.root.cards.lock();
                ensure!(cards.len() < MAX_CARDS, "The user already has {MAX_CARDS} of your requests open. Wait for their answers.");
                cards.insert(id.clone(), act.clone());
                drop(cards);
                let verb = match act.tool.as_str() {
                    "start_chat" if cloud => "start a Suneiro Cloud chat",
                    "start_chat" => "start a chat",
                    "message_chat" => "send a message",
                    "stop_chat" => "stop a chat",
                    _ => "answer a question",
                };
                self.emitter.emit(Event::Question {
                    session_id: ROOT_ID.into(),
                    request_id: id.clone(),
                    message: format!("Root wants to {verb} in {}", act.repo.name),
                    schema: json!({
                        "type": "object",
                        "required": ["decision"],
                        "properties": {"decision": {"type": "string", "oneOf": [{"const": "allow", "title": "Allow"}, {"const": "deny", "title": "Don't allow"}]}},
                        "x-suneiro-root": {
                            "verb": verb, "reason": reason, "project": act.repo.name, "chat": chat_title, "text": shown,
                            "external": external(&act.text), "chatId": chat_id, "workspaceId": act.chat.as_ref().map(|(w, _)| &w.id),
                        }
                    }),
                    tool_call_id: None,
                    auto_resolve_ms: None,
                });
                Ok(json!({
                    "status": "waiting_for_user", "held": true, "executed": false, "requestId": id, "why": reason,
                    "project": act.repo.name, "title": chat_title, "chatId": chat_id, "workspaceId": act.chat.as_ref().map(|(w, _)| &w.id),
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
        let result = if allowed { self.root_run(&act).await } else { Err(anyhow!("The user did not allow this.")) };
        let (status, text) = match &result {
            Ok(value) => ("completed", value.to_string()),
            Err(e) => ("failed", format!("{e:#}")),
        };
        self.emitter.emit(Event::SessionUpdate {
            session_id: ROOT_ID.into(),
            update: json!({"sessionUpdate": "tool_call", "toolCallId": request_id, "title": format!("mcp__{MCP_SERVER}__{}", act.tool), "status": status,
                "rawInput": act.args, "content": [{"type": "content", "content": {"type": "text", "text": text}}]}),
        });
        let target = result.as_ref().ok();
        let of = |key: &str, held: Option<String>| target.map(|v| v[key].clone()).unwrap_or_else(|| json!(held));
        self.store.root_result(
            request_id,
            &json!({
                "from": "Suneiro", "kind": if !allowed { "declined" } else if result.is_ok() { "allowed" } else { "failed" },
                "executed": result.is_ok(), "requestId": request_id, "tool": act.tool, "project": act.repo.name,
                "title": of("title", act.chat.as_ref().map(|(w, s)| title(w, s))),
                "chatId": of("chatId", act.chat.as_ref().map(|(_, s)| s.id.clone())),
                "result": target.map(|v| v["done"].clone()).unwrap_or_else(|| json!(clip(&text, 500))),
            }),
        )?;
        self.root_heard_user()?;
        if allowed {
            result.map(|_| ())
        } else {
            Ok(())
        }
    }

    async fn root_run(self: &Arc<Self>, act: &Act) -> Result<Value> {
        let Some((ws, session)) = &act.chat else { return self.root_start(act).await };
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
                    self.steer(&session.id, text, vec![]).await?;
                } else {
                    self.send_prompt(&session.id, text, vec![]).await?;
                }
                "message sent"
            }
            "stop_chat" => {
                // A Cloud chat may run without this Mac knowing; the server decides there.
                let local = !ws.is_cloud();
                ensure!(!local || self.agents.is_running(&session.id), "This chat isn't running, so there is nothing to stop.");
                self.cancel_prompt(&session.id).await?;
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
                if ws.is_cloud() {
                    self.cloud.answer_question(&session.id, request_id, response).await?;
                } else {
                    self.agents.answer_question(&session.id, request_id, response).await?;
                }
                "answered"
            }
            _ => bail!("unknown action"),
        };
        Ok(outcome(done, &act.repo, ws, session))
    }

    async fn root_start(self: &Arc<Self>, act: &Act) -> Result<Value> {
        let (ws, session) = if act.args["where"] == "cloud" {
            let ws = self.create_cloud_workspace(&act.repo.id, None, None).await?;
            let session = self.store.sessions(&ws.id)?.into_iter().next().context("the cloud task has no chat")?;
            (ws, session)
        } else {
            let settings = self.settings();
            let (agent, model, effort) = match settings.loadout.first() {
                Some(l) => (l.agent.clone(), Some(l.model.clone()), l.effort.clone()),
                None => (settings.default_agent.clone(), None, None),
            };
            self.agents.def(&agent)?;
            let ws = self.create_workspace(&act.repo.id).await?;
            self.emitter.emit(Event::WorkspaceAdded { workspace: ws.clone() });
            let session = self.create_session(&ws.id, &agent, model, effort)?;
            (ws, session)
        };
        self.store.root_follow(&session.id, true)?;
        self.send_prompt(&session.id, from_root(&act.text), vec![])
            .await
            .with_context(|| format!("the chat was created ({}) but its first message could not be sent", session.id))?;
        let ws = self.store.workspace(&ws.id)?;
        let session = self.store.session(&session.id)?;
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

    fn root_projects(&self) -> Result<Value> {
        let workspaces = self.store.workspaces()?;
        let projects: Vec<Value> = self
            .store
            .repos()?
            .into_iter()
            .map(|r| json!({"projectId": r.id, "name": r.name, "path": r.path, "openChats": workspaces.iter().filter(|w| w.repo_id == r.id).count()}))
            .collect();
        Ok(json!({"now": local_time(now()), "projects": projects}))
    }

    fn root_list(&self, args: &Value) -> Result<Value> {
        let repos: HashMap<String, Repo> = self.store.repos()?.into_iter().map(|r| (r.id.clone(), r)).collect();
        let mut chats = Vec::new();
        for ws in self.store.workspaces()? {
            let Some(repo) = repos.get(&ws.repo_id) else { continue };
            if args["projectId"].as_str().is_some_and(|id| id != repo.id) {
                continue;
            }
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
        Ok(json!({"note": tools::DATA, "now": local_time(now()), "total": total, "chats": chats}))
    }

    fn root_read(&self, args: &Value) -> Result<Value> {
        let (repo, ws, session) = self.root_target(field(args, "chatId")?)?;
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
        let mut hits = Vec::new();
        for repo in self.store.repos()? {
            if args["projectId"].as_str().is_some_and(|id| id != repo.id) {
                continue;
            }
            for ws in self.store.all_workspaces()?.into_iter().filter(|w| w.repo_id == repo.id) {
                for session in self.store.sessions(&ws.id)? {
                    let events = if ws.is_cloud() { self.cloud.events(&session.id).unwrap_or_default() } else { self.store.events_containing(&session.id, &query)? };
                    let found = tools::matches(&events, &query);
                    if found.is_empty() && !title(&ws, &session).to_lowercase().contains(&query) {
                        continue;
                    }
                    hits.push(json!({
                        "chatId": session.id, "workspaceId": ws.id, "project": repo.name, "title": title(&ws, &session),
                        "archived": ws.archived_at.is_some(), "state": self.root_state(&session), "matches": found,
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
    [&session.title, &ws.title, &ws.name].into_iter().find(|t| !t.is_empty()).cloned().unwrap_or_default()
}

/// What an action did, with what the UI needs to link to the chat.
fn outcome(done: &str, repo: &Repo, ws: &Workspace, session: &Session) -> Value {
    json!({"done": done, "chatId": session.id, "workspaceId": ws.id, "project": repo.name, "title": title(ws, session)})
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The limits per chat are covered end to end in tests/root_chat.rs.
    #[test]
    fn many_chats_together_are_limited_too() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::open(&tmp.path().join("t.sqlite")).unwrap();
        for i in 0..REPLIES.1 {
            assert!(store.root_may_reply(&format!("c{i}")).unwrap());
            store.root_bump("replies", &format!("c{i}")).unwrap();
        }
        assert!(!store.root_may_reply("another").unwrap());
        for i in 0..WAKES.1 {
            store.root_bump("wakes", &format!("c{i}")).unwrap();
        }
        store.root_note("another", "question", "hi", None).unwrap();
        let (due, held) = store.root_due().unwrap();
        assert_eq!((due.len(), held), (0, 1));
    }
}
