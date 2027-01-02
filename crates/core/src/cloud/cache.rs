//! SQLite is only a durable projection of server authority, never a credential vault.
use crate::{Store, Workspace};
use anyhow::{bail, Context, Result};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS cloud_links (
 workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id), session_id TEXT UNIQUE,
 task_id TEXT, fingerprint TEXT NOT NULL, repository_id TEXT NOT NULL,
 remote_url TEXT NOT NULL, revision TEXT NOT NULL, cursor INTEGER NOT NULL DEFAULT 0,
 projection TEXT NOT NULL DEFAULT '{}', snapshot_seq INTEGER NOT NULL DEFAULT 0,
 parent_task_id TEXT, source_snapshot_id TEXT, workspace_cache TEXT NOT NULL DEFAULT '{}', recovery_cache TEXT NOT NULL DEFAULT '{}',
 UNIQUE(fingerprint,task_id)
);
CREATE TABLE IF NOT EXISTS cloud_events (
 workspace_id TEXT NOT NULL REFERENCES cloud_links(workspace_id), seq INTEGER NOT NULL,
 event_id TEXT NOT NULL, raw TEXT NOT NULL, normalized TEXT NOT NULL,
 PRIMARY KEY(workspace_id,seq), UNIQUE(workspace_id,event_id)
);
CREATE TABLE IF NOT EXISTS cloud_commands (
 id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES cloud_links(workspace_id),
 kind TEXT NOT NULL, request TEXT NOT NULL, state TEXT NOT NULL, response TEXT,
 created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS cloud_commands_workspace ON cloud_commands(workspace_id,state);
CREATE TABLE IF NOT EXISTS cloud_accounts (fingerprint TEXT PRIMARY KEY, endpoint TEXT NOT NULL);
-- Cached tasks of another deployment, or of an account this app has not seen on
-- the current one. They stay in the database but are not listed.
CREATE VIEW IF NOT EXISTS cloud_hidden AS SELECT l.workspace_id FROM cloud_links l
 WHERE NOT EXISTS (SELECT 1 FROM cloud_accounts a JOIN settings s ON s.value=a.endpoint
  WHERE s.key='cloud_endpoint' AND a.fingerprint=l.fingerprint);
"#;

#[derive(Clone, Debug)]
pub struct Link {
    pub workspace_id: String,
    pub session_id: Option<String>,
    pub task_id: Option<String>,
    pub fingerprint: String,
    pub repository_id: String,
    pub remote_url: String,
    pub revision: String,
    pub cursor: u64,
    pub projection: Value,
}

/// What the cloud says about a task's way to an answer, in the words of its `status` events.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Phase {
    pub status: String,
    /// Where the start of its workspace is. The UI decides what to say of one it doesn't know.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub step: Option<String>,
    /// The cloud couldn't confirm the start yet and looks again by itself (`launch_uncertain`).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub late: bool,
}
impl Phase {
    /// From a task or a `status` event. Older clouds name no step.
    pub(super) fn of(value: &Value) -> Self {
        let status = value["status"].as_str().unwrap_or("interrupted");
        Self {
            status: status.into(),
            step: value["step"]
                .as_str()
                .filter(|_| status == "provisioning")
                .map(str::to_owned),
            late: false,
        }
    }
}
/// A message to a task (`create` or `message`) as it was sent under its key.
pub(super) struct Prompt {
    pub workspace_id: String,
    pub kind: String,
    /// Without the bytes of its images.
    pub request: Value,
    pub state: String,
    /// When it was sent last.
    pub sent_at: i64,
}

/// A command as it was sent under its key, and what came of it.
pub(super) struct Entry {
    pub workspace_id: String,
    pub kind: String,
    pub request: Value,
    pub state: String,
    pub response: Value,
}

pub(super) struct RelatedBinding<'a> {
    pub source_session_id: &'a str,
    pub relation: &'a str,
    pub max_depth: u8,
    pub parent_task_id: Option<&'a str>,
    pub source_snapshot_id: Option<&'a str>,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteEvent {
    pub schema_version: u64,
    pub id: String,
    pub task_id: String,
    pub seq: u64,
    pub turn_id: Option<String>,
    pub ts: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub payload: Value,
}
impl RemoteEvent {
    /// A whole event of this chat.
    pub(super) fn is_of(&self, task: &str) -> bool {
        self.schema_version == 1
            && self.task_id == task
            && self.seq != 0
            && self.seq <= i64::MAX as u64
            && !self.id.is_empty()
    }
}

impl Store {
    pub(crate) fn cloud_schema(&self) -> Result<()> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        tx.execute_batch(SCHEMA)?;
        let columns = {
            let mut stmt = tx.prepare("PRAGMA table_info(cloud_links)")?;
            let values = stmt
                .query_map([], |r| r.get::<_, String>(1))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            values
        };
        for column in ["parent_task_id", "source_snapshot_id"] {
            if !columns.iter().any(|name| name == column) {
                tx.execute_batch(&format!("ALTER TABLE cloud_links ADD COLUMN {column} TEXT"))?;
            }
        }
        if !columns.iter().any(|name| name == "workspace_cache") {
            tx.execute_batch(
                "ALTER TABLE cloud_links ADD COLUMN workspace_cache TEXT NOT NULL DEFAULT '{}'",
            )?;
        }
        if !columns.iter().any(|name| name == "recovery_cache") {
            tx.execute_batch(
                "ALTER TABLE cloud_links ADD COLUMN recovery_cache TEXT NOT NULL DEFAULT '{}'",
            )?;
        }
        tx.commit()?;
        Ok(())
    }
    pub(super) fn cloud_remember_account(&self, fingerprint: &str, endpoint: &str) -> Result<()> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT OR REPLACE INTO cloud_accounts(fingerprint,endpoint) VALUES(?1,?2)",
            [fingerprint, endpoint],
        )?;
        tx.execute("DELETE FROM settings WHERE key='cloud_moved'", [])?;
        tx.commit()?;
        Ok(())
    }
    /// Records the one-time move to `default` together with its effects.
    pub(super) fn cloud_left_staging(
        &self,
        reset: bool,
        notify: bool,
        default: &str,
    ) -> Result<()> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        if reset {
            tx.execute("DELETE FROM settings WHERE key IN ('cloud_config','cloud_config_discovered','cloud_auth_namespace')", [])?;
        }
        if notify {
            tx.execute(
                "INSERT OR REPLACE INTO settings(key,value) VALUES('cloud_moved','1')",
                [],
            )?;
        }
        tx.execute(
            "INSERT OR REPLACE INTO settings(key,value) VALUES('cloud_default_endpoint',?1)",
            [default],
        )?;
        tx.commit()?;
        Ok(())
    }
    pub(super) fn cloud_workspace_result(
        &self,
        workspace_id: &str,
        operation: &str,
    ) -> Result<Option<Value>> {
        let raw: String = self.conn.lock().query_row(
            "SELECT workspace_cache FROM cloud_links WHERE workspace_id=?1",
            [workspace_id],
            |r| r.get(0),
        )?;
        let cache: Value =
            serde_json::from_str(&raw).context("Invalid cached cloud task metadata")?;
        Ok(cache.get(operation).cloned())
    }
    pub(super) fn cache_cloud_workspace_result(
        &self,
        workspace_id: &str,
        result: &Value,
    ) -> Result<()> {
        if cache_operation(result)?.is_none() {
            return Ok(());
        }
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        cache_workspace_in(&tx, workspace_id, result)?;
        tx.commit()?;
        Ok(())
    }
    pub(super) fn cloud_link(&self, workspace_id: &str) -> Result<Link> {
        let conn = self.conn.lock();
        Ok(conn.query_row("SELECT workspace_id,session_id,task_id,fingerprint,repository_id,remote_url,revision,cursor,projection FROM cloud_links WHERE workspace_id=?1", [workspace_id], read_link)?)
    }
    pub(super) fn cloud_links(&self) -> Result<Vec<Link>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare("SELECT workspace_id,session_id,task_id,fingerprint,repository_id,remote_url,revision,cursor,projection FROM cloud_links")?;
        let values = stmt
            .query_map([], read_link)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(values)
    }
    pub(super) fn cloud_create(
        &self,
        workspace: &Workspace,
        link: &Link,
        session: Option<&crate::Session>,
    ) -> Result<()> {
        self.cloud_create_bound(workspace, link, session, None)
    }
    fn cloud_create_bound(
        &self,
        workspace: &Workspace,
        link: &Link,
        session: Option<&crate::Session>,
        related: Option<&RelatedBinding<'_>>,
    ) -> Result<()> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        tx.execute("INSERT INTO workspaces(id,repo_id,name,branch,base_branch,path,status,created_at,title,archived_at,delete_at,unread) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)", params![workspace.id,workspace.repo_id,workspace.name,workspace.branch,workspace.base_branch,workspace.path,workspace.status,workspace.created_at,workspace.title,workspace.archived_at,workspace.delete_at,workspace.unread])?;
        if let Some(session) = session {
            if let Some(binding) = related {
                let (repo,parent,status):(String,Option<String>,String)=tx.query_row("SELECT w.repo_id,s.parent_session_id,w.status FROM sessions s JOIN workspaces w ON w.id=s.workspace_id WHERE s.id=?1",[binding.source_session_id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
                anyhow::ensure!(
                    repo == workspace.repo_id && status != "archived",
                    "Related cloud source must be an active chat in the same repository"
                );
                let expected = match binding.relation {
                    "child" => Some(binding.source_session_id),
                    "sibling" => parent.as_deref(),
                    _ => anyhow::bail!("Related cloud relation must be child or sibling"),
                };
                anyhow::ensure!(
                    session.parent_session_id.as_deref() == expected,
                    "Related cloud parent changed during source preparation"
                );
                let restricted: bool = tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM settings WHERE key=?1)",
                    [format!("review_session:{}", binding.source_session_id)],
                    |r| r.get(0),
                )?;
                anyhow::ensure!(
                    !restricted,
                    "Restricted sessions cannot create related cloud tasks"
                );
                crate::store::validate_parent(
                    &tx,
                    &session.id,
                    &workspace.id,
                    expected,
                    binding.max_depth,
                )?;
            } else {
                anyhow::ensure!(
                    session.parent_session_id.is_none(),
                    "Related cloud chats require atomic parent validation"
                );
            }

            tx.execute("INSERT INTO sessions(id,workspace_id,agent_id,title,created_at,model,effort,parent_session_id) VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",params![session.id,session.workspace_id,session.agent_id,session.title,session.created_at,session.model,session.effort,session.parent_session_id])?;
        }
        tx.execute("INSERT INTO cloud_links(workspace_id,session_id,task_id,fingerprint,repository_id,remote_url,revision,projection,parent_task_id,source_snapshot_id) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)", params![link.workspace_id,link.session_id,link.task_id,link.fingerprint,link.repository_id,link.remote_url,link.revision,link.projection.to_string(),related.and_then(|r|r.parent_task_id),related.and_then(|r|r.source_snapshot_id)])?;
        tx.commit()?;
        Ok(())
    }
    pub(super) fn cloud_create_related(
        &self,
        workspace: &Workspace,
        link: &Link,
        session: &crate::Session,
        related: &RelatedBinding<'_>,
    ) -> Result<()> {
        self.cloud_create_bound(workspace, link, Some(session), Some(related))
    }
    pub(super) fn cloud_source_ids(
        &self,
        workspace_id: &str,
    ) -> Result<(Option<String>, Option<String>)> {
        Ok(self.conn.lock().query_row(
            "SELECT parent_task_id,source_snapshot_id FROM cloud_links WHERE workspace_id=?1",
            [workspace_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?)
    }
    pub(super) fn cloud_attach(&self, workspace_id: &str, session_id: &str) -> Result<()> {
        let conn = self.conn.lock();
        let changed = conn.execute("UPDATE cloud_links SET session_id=?2 WHERE workspace_id=?1 AND (session_id IS NULL OR session_id=?2) AND EXISTS(SELECT 1 FROM sessions WHERE id=?2 AND workspace_id=?1)", params![workspace_id,session_id])?;
        if changed != 1 {
            bail!("Cloud tasks support one primary chat; create a related cloud task instead");
        }
        Ok(())
    }
    pub(super) fn cloud_command(
        &self,
        workspace_id: &str,
        kind: &str,
        request: &Value,
    ) -> Result<String> {
        let id = uuid::Uuid::new_v4().to_string();
        self.cloud_command_as(&id, workspace_id, kind, request)?;
        Ok(id)
    }
    /// Records a command under this key before it is sent. A key whose command was rejected can be used again.
    pub(super) fn cloud_command_as(
        &self,
        id: &str,
        workspace_id: &str,
        kind: &str,
        request: &Value,
    ) -> Result<()> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        let unresolved: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM cloud_commands WHERE workspace_id=?1 AND state IN ('pending','uncertain') AND kind IN ('create','message'))", [workspace_id], |r| r.get(0))?;
        if unresolved && matches!(kind, "create" | "message") {
            bail!("Previous cloud prompt acknowledgement is uncertain. Reconnect and reconcile before submitting again; nothing was replayed.");
        }
        // One that had been given up arrived just now, and the chat has its task.
        let started: bool = tx.query_row(
            "SELECT task_id IS NOT NULL FROM cloud_links WHERE workspace_id=?1",
            [workspace_id],
            |r| r.get(0),
        )?;
        anyhow::ensure!(!started || kind != "create", super::send::EARLIER);
        let count = tx.execute("INSERT INTO cloud_commands(id,workspace_id,kind,request,state,created_at) VALUES(?1,?2,?3,?4,'pending',?5) ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,request=excluded.request,state='pending',response=NULL,created_at=excluded.created_at WHERE state='rejected' AND workspace_id=excluded.workspace_id", params![id,workspace_id,kind,request.to_string(),crate::store::now()])?;
        anyhow::ensure!(count == 1, "This cloud command was sent already");
        tx.commit()?;
        Ok(())
    }
    /// At the start of the app no answer is under way any more: whatever still waits for one is uncertain.
    pub(super) fn cloud_forget_answers(&self) -> Result<()> {
        self.conn.lock().execute("UPDATE cloud_commands SET state='uncertain' WHERE state='pending' AND kind IN ('create','message')", [])?;
        // What came of a change to a waiting message is in the cloud's list, and its row with the key is gone.
        self.conn.lock().execute("UPDATE cloud_commands SET state='given_up' WHERE state IN ('pending','uncertain') AND kind='queue'", [])?;
        Ok(())
    }
    pub(super) fn cloud_prompt(&self, id: &str) -> Result<Option<Prompt>> {
        let row = self.conn.lock().query_row("SELECT workspace_id,kind,request,state,created_at FROM cloud_commands WHERE id=?1 AND kind IN ('create','message')", [id], |r| Ok((r.get(0)?,r.get(1)?,r.get::<_, String>(2)?,r.get(3)?,r.get(4)?))).optional()?;
        row.map(|(workspace_id, kind, request, state, sent_at)| {
            Ok(Prompt {
                workspace_id,
                kind,
                request: serde_json::from_str(&request)?,
                state,
                sent_at,
            })
        })
        .transpose()
    }
    /// Whether an accepted message went into the cloud's list of messages that wait.
    pub(super) fn cloud_was_queued(&self, id: &str) -> Result<bool> {
        Ok(self
            .cloud_entry(id)?
            .is_some_and(|e| e.response["queuedId"].is_string()))
    }
    /// Any command of the ledger.
    pub(super) fn cloud_entry(&self, id: &str) -> Result<Option<Entry>> {
        let row: Option<(String, String, String, String, Option<String>)> = self
            .conn
            .lock()
            .query_row(
                "SELECT workspace_id,kind,request,state,response FROM cloud_commands WHERE id=?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .optional()?;
        row.map(|(workspace_id, kind, request, state, response)| {
            Ok(Entry {
                workspace_id,
                kind,
                request: serde_json::from_str(&request)?,
                state,
                response: response.map_or(Ok(Value::Null), |r| serde_json::from_str(&r))?,
            })
        })
        .transpose()
    }
    /// The user took a waiting message without a clear answer out of the chat: it is never sent again, and holds up nothing.
    pub(super) fn cloud_forget_message(&self, workspace_id: &str, id: &str) -> Result<()> {
        self.conn.lock().execute(
            "UPDATE cloud_commands SET state='given_up' WHERE id=?1 AND workspace_id=?2 AND state='uncertain' AND kind='message' AND json_extract(request,'$.whenBusy') IS NOT NULL",
            [id, workspace_id],
        )?;
        Ok(())
    }
    /// The message goes out once more.
    pub(super) fn cloud_sent_again(&self, id: &str) -> Result<()> {
        self.conn.lock().execute(
            "UPDATE cloud_commands SET created_at=?2 WHERE id=?1",
            params![id, crate::store::now()],
        )?;
        Ok(())
    }
    /// The user gives up a message without a clear answer: it is never sent again, and holds up nothing.
    /// It can still arrive (`cloud_take_late`), so it isn't `rejected`.
    pub(super) fn cloud_give_up(&self, id: &str) -> Result<()> {
        let count = self.conn.lock().execute(
            "UPDATE cloud_commands SET state='given_up' WHERE id=?1 AND state='uncertain' AND kind IN ('create','message')",
            [id],
        )?;
        anyhow::ensure!(count == 1, "This cloud message can't be given up");
        Ok(())
    }
    /// First messages given up in a chat that has no task yet: one that arrived after all is its task. Not in an archived
    /// chat, and not those whose task has a chat of its own: the cloud's answer is stored with them.
    pub(super) fn cloud_given_up(&self, workspace_id: &str) -> Result<Vec<String>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare("SELECT c.id FROM cloud_commands c JOIN cloud_links l ON l.workspace_id=c.workspace_id JOIN workspaces w ON w.id=c.workspace_id WHERE c.workspace_id=?1 AND c.kind='create' AND c.state='given_up' AND c.response IS NULL AND l.task_id IS NULL AND w.status!='archived' ORDER BY c.created_at")?;
        let ids = stmt
            .query_map([workspace_id], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(ids)
    }
    /// A message that was given up has arrived. Its task becomes the chat's, unless another message is on its way there,
    /// the user has archived the chat or chosen another agent, or the task has a chat already. Then it is a task like
    /// one from another device, and once it has a chat nobody asks for it again.
    pub(super) fn cloud_take_late(
        &self,
        workspace_id: &str,
        id: &str,
        answer: &Value,
    ) -> Result<bool> {
        let task = answer["task"]["id"]
            .as_str()
            .context("Cloud acceptance omitted task ID; reconnect to reconcile")?;
        uuid::Uuid::parse_str(task).context("Invalid remote task ID")?;
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        let bound = tx.execute(
            "UPDATE cloud_links SET task_id=?2 WHERE workspace_id=?1 AND task_id IS NULL
             AND NOT EXISTS(SELECT 1 FROM cloud_commands WHERE workspace_id=?1 AND kind IN ('create','message') AND state IN ('pending','uncertain'))
             AND NOT EXISTS(SELECT 1 FROM cloud_links WHERE task_id=?2)
             AND EXISTS(SELECT 1 FROM workspaces w JOIN sessions s ON s.workspace_id=w.id WHERE w.id=?1 AND w.status!='archived' AND s.id=cloud_links.session_id AND s.agent_id=?3)",
            params![workspace_id, task, answer["task"]["agent"]["family"].as_str()],
        )? == 1;
        if bound {
            tx.execute(
                "UPDATE cloud_commands SET state='accepted',response=?2 WHERE id=?1",
                params![id, answer.to_string()],
            )?;
        } else {
            tx.execute(
                "UPDATE cloud_commands SET response=?2 WHERE id=?1 AND state='given_up' AND EXISTS(SELECT 1 FROM cloud_links WHERE task_id=?3)",
                params![id, answer.to_string(), task],
            )?;
        }
        tx.commit()?;
        Ok(bound)
    }
    /// The one message of this task without a clear answer (`cloud_command_as` allows no second), and its key.
    pub(super) fn cloud_unclear_prompt(
        &self,
        workspace_id: &str,
    ) -> Result<Option<(String, Value)>> {
        let row: Option<(String, String)> = self.conn.lock().query_row("SELECT id,request FROM cloud_commands WHERE workspace_id=?1 AND state='uncertain' AND kind IN ('create','message') ORDER BY created_at LIMIT 1", [workspace_id], |r| Ok((r.get(0)?, r.get(1)?))).optional()?;
        row.map(|(id, request)| Ok((id, serde_json::from_str(&request)?)))
            .transpose()
    }
    /// The file names of a message's images: a new task's are in its request, a follow-up's were uploaded before it.
    pub(super) fn cloud_image_names(
        &self,
        workspace_id: &str,
        request: &Value,
    ) -> Result<Vec<String>> {
        if let Some(images) = request["attachments"].as_array() {
            return Ok(images
                .iter()
                .filter_map(|i| i["name"].as_str())
                .map(str::to_owned)
                .collect());
        }
        let conn = self.conn.lock();
        let mut stmt = conn.prepare("SELECT json_extract(request,'$.name') FROM cloud_commands WHERE workspace_id=?1 AND kind='attachment' AND json_extract(response,'$.attachment.id')=?2")?;
        let mut names = Vec::new();
        for id in request["attachmentIds"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            names.push(stmt.query_row([workspace_id, id], |r| r.get(0))?);
        }
        Ok(names)
    }
    /// The last cached event before the message that began `turn`; all of them while it isn't there.
    pub(super) fn cloud_seen_before(&self, workspace_id: &str, turn: Option<&str>) -> Result<u64> {
        let conn = self.conn.lock();
        let own: Option<u64> = conn.query_row("SELECT seq FROM cloud_events WHERE workspace_id=?1 AND json_extract(raw,'$.turnId')=?2 AND json_extract(normalized,'$.type')='userMessage' ORDER BY seq LIMIT 1", params![workspace_id, turn], |r| r.get(0)).optional()?;
        match own {
            Some(seq) => Ok(seq - 1),
            None => Ok(conn.query_row(
                "SELECT cursor FROM cloud_links WHERE workspace_id=?1",
                [workspace_id],
                |r| r.get(0),
            )?),
        }
    }
    /// What the events say of the start of a task and the task itself doesn't: it stays `provisioning` while the
    /// cloud checks the start (`late`, until its next word), and from `ready` until its first message runs.
    pub(super) fn cloud_start(&self, workspace_id: &str, task: &Value) -> Result<Phase> {
        let mut phase = Phase::of(task);
        if phase.status != "provisioning" {
            return Ok(phase);
        }
        let conn = self.conn.lock();
        let mut stmt = conn.prepare("SELECT json_extract(raw,'$.type'),raw FROM cloud_events WHERE workspace_id=?1 ORDER BY seq DESC")?;
        let mut rows = stmt.query([workspace_id])?;
        let mut newest = true;
        while let Some(row) = rows.next()? {
            let kind: String = row.get(0)?;
            if kind == "error" && newest {
                let raw: Value = serde_json::from_str(&row.get::<_, String>(1)?)?;
                phase.late = raw["payload"]["code"] == LAUNCH_UNCERTAIN;
                if phase.late {
                    break;
                }
            } else if kind == "status" {
                let raw: Value = serde_json::from_str(&row.get::<_, String>(1)?)?;
                if raw["payload"]["status"] == "ready" {
                    phase = Phase::of(&raw["payload"]);
                }
                break;
            } else {
                newest = false;
            }
        }
        Ok(phase)
    }
    /// The failure of the task's last turn, as its event has it. None if that ended well, was stopped, or still runs.
    pub(super) fn cloud_failed_turn(&self, workspace_id: &str) -> Result<Option<Value>> {
        let raw: Option<String> = self.conn.lock().query_row("SELECT raw FROM cloud_events WHERE workspace_id=?1 AND json_extract(raw,'$.type') IN ('user_message','turn_completed','turn_failed','cancelled','interrupted') ORDER BY seq DESC LIMIT 1", [workspace_id], |r| r.get(0)).optional()?;
        let Some(raw) = raw else { return Ok(None) };
        let event: RemoteEvent = serde_json::from_str(&raw)?;
        let failed = matches!(event.kind.as_str(), "turn_failed" | "interrupted");
        Ok(failed.then(|| json!({"type":event.kind,"ts":event.ts,"payload":{"code":event.payload["code"],"message":said(&event.payload,"")}})))
    }
    pub(super) fn cloud_never_started(&self, workspace_id: &str) -> Result<Option<String>> {
        never_started(&self.conn.lock(), workspace_id)
    }
    pub(super) fn cloud_unconfirmed(&self, workspace_id: &str) -> Result<bool> {
        Ok(self.conn.lock().query_row("SELECT EXISTS(SELECT 1 FROM cloud_commands WHERE workspace_id=?1 AND state IN ('pending','uncertain') AND kind IN ('create','message'))",[workspace_id],|r|r.get(0))?)
    }
    pub(super) fn cloud_command_result(
        &self,
        id: &str,
        response: Option<&Value>,
        definite_rejection: bool,
    ) -> Result<()> {
        // What was accepted or given up stays so, also when another try or its own late answer failed.
        self.conn.lock().execute(
            "UPDATE cloud_commands SET state=?2,response=?3 WHERE id=?1 AND (state NOT IN ('accepted','given_up') OR ?2='accepted')",
            params![
                id,
                if response.is_some() {
                    "accepted"
                } else if definite_rejection {
                    "rejected"
                } else {
                    "uncertain"
                },
                response.map(Value::to_string)
            ],
        )?;
        Ok(())
    }
    pub(super) fn cloud_bind(&self, workspace_id: &str, task_id: &str) -> Result<()> {
        uuid::Uuid::parse_str(task_id).context("Invalid remote task ID")?;
        let conn = self.conn.lock();
        let count = conn.execute("UPDATE cloud_links SET task_id=?2 WHERE workspace_id=?1 AND (task_id IS NULL OR task_id=?2)", params![workspace_id,task_id])?;
        if count != 1 {
            bail!("This chat already belongs to a different cloud task");
        }
        Ok(())
    }
    pub(super) fn cloud_snapshot(&self, workspace_id: &str, snapshot: &Value) -> Result<bool> {
        let seq = snapshot["lastSeq"]
            .as_u64()
            .filter(|s| *s <= i64::MAX as u64)
            .context("Invalid cloud snapshot cursor")?;
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        let previous: String = tx.query_row(
            "SELECT projection FROM cloud_links WHERE workspace_id=?1",
            [workspace_id],
            |r| r.get(0),
        )?;
        let serialized = snapshot.to_string();
        let changed = previous != serialized;
        let count = tx.execute("UPDATE cloud_links SET projection=?2,snapshot_seq=?3 WHERE workspace_id=?1 AND snapshot_seq<=?3",params![workspace_id,serialized,seq])?;
        tx.commit()?;
        Ok(changed && count == 1)
    }
    pub(super) fn cloud_cache_page(
        &self,
        link: &Link,
        events: &[RemoteEvent],
    ) -> Result<Vec<(u64, Value)>> {
        let session = link
            .session_id
            .as_deref()
            .context("Cloud chat not attached")?;
        let task = link.task_id.as_deref().context("Cloud task not created")?;
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        let (mut cursor, projection, snapshot_seq): (u64, String, u64) = tx.query_row(
            "SELECT cursor,projection,snapshot_seq FROM cloud_links WHERE workspace_id=?1",
            [&link.workspace_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        let mut projection: Value = serde_json::from_str(&projection)?;
        let mut emitted = Vec::new();
        let mut ran = super::model::Ran::before(events, &projection["task"]);
        for event in events {
            ran.follow(event);
            if !event.is_of(task) {
                bail!("Invalid Suneiro Cloud event envelope");
            }
            let raw = serde_json::to_string(event)?;
            if event.seq <= cursor {
                let old: Option<String> = tx
                    .query_row(
                        "SELECT raw FROM cloud_events WHERE workspace_id=?1 AND seq=?2",
                        params![link.workspace_id, event.seq],
                        |r| r.get(0),
                    )
                    .optional()?;
                if old.as_deref() != Some(raw.as_str()) {
                    bail!("Cloud event replay changed an immutable event");
                }
                continue;
            }
            if event.seq != cursor + 1 {
                bail!(
                    "Cloud event gap: expected {}, received {}; cached cursor unchanged",
                    cursor + 1,
                    event.seq
                );
            }
            let ts: Option<i64> = tx.query_row("SELECT CAST(strftime('%s',?1) AS INTEGER)*1000 + CAST(substr(strftime('%f',?1),4,3) AS INTEGER)",[&event.ts],|r|r.get(0))?;
            let ts = ts.context("Invalid cloud event timestamp")?;
            let mut normalized = normalize(session, event, ts);
            if event.seq > snapshot_seq {
                project(&mut projection, event);
                end_requests(&tx, &link.workspace_id, &mut projection, event)?;
            }
            if let Some(recovery_event) =
                super::recovery::fold_event(&tx, link, &mut projection, event)?
            {
                normalized = recovery_event;
            }
            if event.kind == "error" && event.payload["code"] == "resume_unavailable" {
                if let Some(message) =
                    allocation_message(projection["task"]["availabilityReason"].as_str())
                {
                    normalized["error"] = json!(message);
                }
            }
            // What the cloud says of its status after that knows less.
            if event.kind == "status" && !normalized["error"].is_null() {
                if let Some(message) = never_started(&tx, &link.workspace_id)? {
                    normalized["error"] = json!(message);
                }
            }
            if event.kind == "workspace_result"
                && event.payload["error"].is_null()
                && matches!(cache_operation(&event.payload["result"]), Ok(Some(_)))
            {
                cache_workspace_in(&tx, &link.workspace_id, &event.payload["result"])?;
            }
            if event.kind == "usage" {
                let context: (String,String,String,Option<String>) = tx.query_row("SELECT w.repo_id,s.workspace_id,s.agent_id,s.model FROM sessions s JOIN workspaces w ON w.id=s.workspace_id WHERE s.id=?1",[session],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)))?;
                let p = &event.payload;
                let (input_tokens, cached_tokens, output_tokens) = turn_tokens(p);
                let u = crate::store::UsageRecord {
                    session_id: session.into(),
                    workspace_id: context.1,
                    repo_id: context.0,
                    agent: ran.family().map_or(context.2, str::to_owned),
                    model: p["model"]
                        .as_str()
                        .or(ran.model())
                        .or(context.3.as_deref())
                        .unwrap_or("")
                        .into(),
                    ts,
                    input_tokens,
                    cached_tokens,
                    output_tokens,
                    cost_usd: reported_usd(p),
                };
                tx.execute("INSERT INTO usage(session_id,workspace_id,repo_id,agent,model,ts,input_tokens,cached_tokens,output_tokens,cost_usd) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",params![u.session_id,u.workspace_id,u.repo_id,u.agent,u.model,u.ts,u.input_tokens,u.cached_tokens,u.output_tokens,u.cost_usd])?;
                normalized = json!({"type":"usage","sessionId":session,"usage":crate::usage::price(u),"cloudSeq":event.seq});
            }
            tx.execute("INSERT INTO cloud_events(workspace_id,seq,event_id,raw,normalized) VALUES(?1,?2,?3,?4,?5)",params![link.workspace_id,event.seq,event.id,raw,normalized.to_string()])?;
            cursor = event.seq;
            emitted.push((event.seq, normalized));
        }
        tx.execute(
            "UPDATE cloud_links SET cursor=?2,projection=?3 WHERE workspace_id=?1",
            params![link.workspace_id, cursor, projection.to_string()],
        )?;
        tx.commit()?;
        Ok(emitted)
    }
    pub(super) fn cloud_history(&self, session_id: &str) -> Result<Vec<Value>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare("SELECT e.normalized,CASE WHEN instr(e.raw,?2)>0 OR instr(e.raw,?3)>0 OR instr(e.raw,?4)>0 OR (instr(e.normalized,'\"cloudIgnored\"')>0 AND (instr(e.raw,'\"workspace_')>0 OR instr(e.raw,'\"model_changed\"')>0)) THEN e.raw END FROM cloud_events e JOIN cloud_links l ON e.workspace_id=l.workspace_id WHERE l.session_id=?1 ORDER BY e.seq")?;
        let rows = stmt
            .query_map(
                [
                    session_id,
                    LAUNCH_UNCERTAIN,
                    FILES_AFTER_PAUSE,
                    NEVER_STARTED,
                ],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows.into_iter()
            .map(|(normalized, raw)| {
                // Older versions saved an uncertain start and the files that a pause cost as errors, a
                // task that never started without its cause, and nothing of a pull request or a change of the model.
                if let Some(raw) = raw {
                    let event: RemoteEvent = serde_json::from_str(&raw)?;
                    let code = event.payload["code"].as_str().unwrap_or("");
                    if event.kind == "error"
                        && [LAUNCH_UNCERTAIN, FILES_AFTER_PAUSE].contains(&code)
                    {
                        return Ok(normalize(session_id, &event, 0));
                    }
                    if event.kind == "interrupted" && code == NEVER_STARTED {
                        let saved: Value = serde_json::from_str(&normalized)?;
                        let ts = saved["ts"].as_i64().unwrap_or(0);
                        return Ok(normalize(session_id, &event, ts));
                    }
                    if event.kind == "model_changed" || workspace_command(session_id, &event).is_some() {
                        return Ok(normalize(session_id, &event, 0));
                    }
                }
                Ok(serde_json::from_str(&normalized)?)
            })
            .collect()
    }
    pub(super) fn cloud_cached_config(
        &self,
        workspace_id: &str,
        id: &str,
        value: &Value,
    ) -> Result<()> {
        let conn = self.conn.lock();
        match id {
            "model" => {
                conn.execute(
                    "UPDATE sessions SET model=?2 WHERE workspace_id=?1",
                    params![
                        workspace_id,
                        value.as_str().context("Model must be a string")?
                    ],
                )?;
            }
            "effort" | "reasoning_effort" => {
                conn.execute(
                    "UPDATE sessions SET effort=?2 WHERE workspace_id=?1",
                    params![
                        workspace_id,
                        value.as_str().context("Effort must be a string")?
                    ],
                )?;
            }
            _ => {}
        }
        Ok(())
    }
}
fn cache_operation(result: &Value) -> Result<Option<&str>> {
    let Some(operation) = result["operation"]
        .as_str()
        .filter(|operation| matches!(*operation, "review" | "list"))
    else {
        return Ok(None);
    };
    anyhow::ensure!(result["revision"].as_str().is_some_and(super::valid_sha) && result["contentHash"].as_str().is_some_and(|hash|hash.len()==64 && hash.bytes().all(|b|b.is_ascii_hexdigit())),"Cloud task cache requires verified revision/content identity");
    anyhow::ensure!(
        result["files"].is_array() && (operation != "review" || result["diff"].is_string()),
        "Cloud task result is not a complete materialized immutable snapshot"
    );
    anyhow::ensure!(
        serde_json::to_vec(result)?.len() <= 1_000_000,
        "Cloud task result exceeds the confirmed inline cache budget"
    );
    Ok(Some(operation))
}
fn cache_workspace_in(
    conn: &rusqlite::Connection,
    workspace_id: &str,
    result: &Value,
) -> Result<()> {
    let Some(operation) = cache_operation(result)? else {
        return Ok(());
    };
    let raw: String = conn.query_row(
        "SELECT workspace_cache FROM cloud_links WHERE workspace_id=?1",
        [workspace_id],
        |r| r.get(0),
    )?;
    let mut cache: Value = serde_json::from_str(&raw)?;
    anyhow::ensure!(cache.is_object(), "Invalid cloud task cache");
    cache[operation] = result.clone();
    conn.execute(
        "UPDATE cloud_links SET workspace_cache=?2 WHERE workspace_id=?1",
        params![workspace_id, cache.to_string()],
    )?;
    Ok(())
}
fn tokens(p: &Value, key: &str) -> i64 {
    p[key].as_i64().filter(|n| *n >= 0).unwrap_or(0)
}
/// Input, cached and output tokens of a `usage` event, split like a local turn's
/// (`Agents::record_usage`): `inputTokens` is without cached tokens, `outputTokens`
/// without thoughts. Older events have one cached number, `cachedTokens`; it counts
/// only when both newer ones are missing.
fn turn_tokens(p: &Value) -> (i64, i64, i64) {
    let sum = |a, b| tokens(p, a).saturating_add(tokens(p, b));
    let cached = if p["cachedReadTokens"].is_null() && p["cachedWriteTokens"].is_null() {
        tokens(p, "cachedTokens")
    } else {
        sum("cachedReadTokens", "cachedWriteTokens")
    };
    (
        tokens(p, "inputTokens"),
        cached,
        sum("outputTokens", "thoughtTokens"),
    )
}
/// The cost a `usage` event reports in dollars: `cost`, else the older `costUsd`.
/// An amount in another currency is never taken as dollars.
fn reported_usd(p: &Value) -> Option<f64> {
    let cost = &p["cost"];
    let dollars = cost["currency"]
        .as_str()
        .is_some_and(|c| c.eq_ignore_ascii_case("USD"));
    let amount = if dollars {
        &cost["amount"]
    } else {
        &p["costUsd"]
    };
    amount.as_f64().filter(|n| n.is_finite() && *n >= 0.0)
}
fn read_link(row: &rusqlite::Row<'_>) -> rusqlite::Result<Link> {
    let raw: String = row.get(8)?;
    let projection = serde_json::from_str(&raw).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(8, rusqlite::types::Type::Text, Box::new(e))
    })?;
    Ok(Link {
        workspace_id: row.get(0)?,
        session_id: row.get(1)?,
        task_id: row.get(2)?,
        fingerprint: row.get(3)?,
        repository_id: row.get(4)?,
        remote_url: row.get(5)?,
        revision: row.get(6)?,
        cursor: row.get(7)?,
        projection,
    })
}
pub(super) fn allocation_message(reason: Option<&str>) -> Option<&'static str> {
    match reason {
  Some("execution_allocation_ending")=>Some("Cloud execution allocation is ending; new work was not accepted. Saved history and recorded artifacts remain available."),
  Some("execution_allocation_expired")=>Some("Cloud execution allocation has expired. Saved history and recorded artifacts remain available; no prompt was replayed."),
  _=>None,
 }
}
pub(super) fn state(status: &str) -> &'static str {
    match status {
        "queued" | "provisioning" | "ready" => "connecting",
        "running" | "cancelling" => "running",
        "waiting_for_input" => "running",
        "failed" | "interrupted" | "expired" => "error",
        _ => "idle",
    }
}
fn normalize(session: &str, event: &RemoteEvent, ts: i64) -> Value {
    let p = &event.payload;
    let allocation = allocation_message(
        p["availabilityReason"]
            .as_str()
            .or_else(|| p["reason"].as_str()),
    );
    let request = p.get("request").unwrap_or(p);
    let id = request["id"]
        .as_str()
        .or_else(|| request["requestId"].as_str())
        .unwrap_or("");
    let mut value = match event.kind.as_str() {
        "acp" => {
            json!({"type":"sessionUpdate","sessionId":session,"update":p.get("update").unwrap_or(p)})
        }
        "user_message" | "message" | "prompt" => {
            json!({"type":"userMessage","sessionId":session,"text":p["prompt"].as_str().or_else(||p["text"].as_str()).unwrap_or(""),"ts":ts,"images":p["attachments"].as_array().into_iter().flatten().filter_map(|a|a["id"].as_str()).filter(|id|uuid::Uuid::parse_str(id).is_ok()).map(|id|format!("phantom-attachment://{session}/{id}")).collect::<Vec<_>>()})
        }
        // Only about the saved changes of the task, never about the task itself.
        "status" if p["reason"] == "changes_saved" => {
            json!({"type":"changesSaved","sessionId":session})
        }
        // At a pause nothing failed. The task itself says what becomes of it.
        "status" if super::pause::is_news(&p["reason"]) => {
            let mut news = json!({"type":"sessionState","sessionId":session,"state":"idle","error":null,"phase":null});
            if p["reason"] == super::pause::TASK_ENDED {
                news["pauseReason"] = p["reason"].clone();
            }
            news
        }
        "status" => {
            json!({"type":"sessionState","sessionId":session,"state":state(p["status"].as_str().unwrap_or("interrupted")),"error":if matches!(p["status"].as_str(),Some("failed"|"interrupted"|"expired")) {allocation.or(Some("Cloud execution stopped; reconnect for server state"))} else {None},"phase":Phase::of(p)})
        }
        "config" => {
            json!({"type":"sessionConfig","sessionId":session,"configOptions":p["configOptions"]})
        }
        "question" => {
            json!({"type":"question","sessionId":session,"requestId":id,"message":request["message"].as_str().unwrap_or(""),"schema":request["schema"],"toolCallId":request["acpRequest"]["toolCallId"],"autoResolveMs":null})
        }
        "permission" => {
            json!({"type":"permissionRequest","sessionId":session,"requestId":id,"toolCall":request["acpRequest"]["toolCall"],"options":request["options"]})
        }
        "resolved" => {
            json!({"type":if p["kind"] == "permission" {"permissionResolved"} else {"questionResolved"},"sessionId":session,"requestId":id})
        }
        "interrupted" if event.turn_id.is_none() && allocation.is_some() => {
            json!({"type":"sessionState","sessionId":session,"state":"error","error":allocation})
        }
        // The one end of a turn whose cause the app shows (`notStarted` in `taskFailure.ts`): the task never ran.
        "interrupted" if p["code"] == NEVER_STARTED => {
            json!({"type":"turnEnd","sessionId":session,"stopReason":"interrupted","ts":ts,"failure":{"taskId":event.task_id,"code":NEVER_STARTED,"at":if ts > 0 {json!(ts)} else {Value::Null},"message":start_failed(p),"next":"new-task"}})
        }
        // The message that was to go on with a paused task. Its text goes back to the text box.
        "interrupted"
            if p["code"] == super::pause::CONTINUE_FAILED
                || p["code"] == super::pause::MODEL_SWITCH_FAILED =>
        {
            json!({"type":"turnEnd","sessionId":session,"stopReason":"interrupted","ts":ts,"failure":{"taskId":event.task_id,"code":p["code"],"at":if ts > 0 {json!(ts)} else {Value::Null},"message":said(p,super::pause::NOT_CONTINUED),"next":null}})
        }
        "turn_completed" | "turn_failed" | "cancelled" | "interrupted" => {
            json!({"type":"turnEnd","sessionId":session,"stopReason":p["stopReason"].as_str().unwrap_or(&event.kind),"ts":ts})
        }
        "checkpoint"
            if p["checkpoint"]["sha"]
                .as_str()
                .is_some_and(super::valid_sha) =>
        {
            json!({"type":"checkpoint","sessionId":session,"commit":p["checkpoint"]["sha"]})
        }
        "checkpoint_restored"
            if p["checkpoint"].as_str().is_some_and(super::valid_sha)
                && p["undoCheckpoint"]["sha"]
                    .as_str()
                    .is_some_and(super::valid_sha) =>
        {
            json!({"type":"checkpointRestored","sessionId":session,"commit":p["checkpoint"],"undo":p["undoCheckpoint"]["sha"],"ts":ts})
        }
        // No failure: the cloud looks again by itself, and the next event says more.
        "error" if p["code"] == LAUNCH_UNCERTAIN => {
            json!({"type":"sessionState","sessionId":session,"state":"connecting","error":null,"phase":{"status":"provisioning","late":true}})
        }
        "error" if p["code"] == "source_revision_unavailable" => {
            json!({"type":"sessionState","sessionId":session,"state":"error","error":SOURCE_REVISION_UNAVAILABLE})
        }
        "error" if p["code"] == "diff_unavailable" => {
            json!({"type":"changesMissing","sessionId":session,"since":p["since"].as_str(),"reason":p["reason"].as_str(),"saved":p["saved"].as_bool()})
        }
        // News about files, and no failure: the turn goes on. The app makes the text safe to show.
        "error" if p["code"] == FILES_AFTER_PAUSE => {
            json!({"type":"filesAfterPause","sessionId":session,"message":p["message"].as_str(),"compared":p["compared"].as_bool()})
        }
        "error" => {
            json!({"type":"sessionState","sessionId":session,"state":"error","error":"Cloud execution reported an error; reconnect to reconcile server state"})
        }
        // Only that there is a new one: `Cloud::saved_changes` reads it.
        "artifact" if super::saved::saved_diff_of(&p["artifact"]).is_some() => {
            json!({"type":"changesStored","sessionId":session})
        }
        "model_changed" => super::model::switched(session, event, ts)
            .unwrap_or_else(|| json!({"type":"cloudIgnored","sessionId":session})),
        _ => workspace_command(session, event)
            .unwrap_or_else(|| json!({"type":"cloudIgnored","sessionId":session})),
    };
    // The entry of the cloud's list that became this message.
    if value["type"] == "userMessage" && p["queuedId"].is_string() {
        value["queuedId"] = p["queuedId"].clone();
    }
    value["cloudSeq"] = json!(event.seq);
    value
}
/// A command that ends in a pull request, without the cloud's own words; None for any other event.
/// `workspaceCommand` in `phantomEvents.ts`.
fn workspace_command(session: &str, event: &RemoteEvent) -> Option<Value> {
    let p = &event.payload;
    let phase = match event.kind.as_str() {
        "workspace_queued" => "queued",
        "workspace_result" => "done",
        _ => return None,
    };
    let command = p["commandId"].as_str().filter(|id| !id.is_empty())?;
    let operation = p["operation"]
        .as_str()
        .filter(|o| matches!(*o, "commit" | "push" | "pr"))?;
    let mut value = json!({"type":"workspaceCommand","sessionId":session,"commandId":command,"operation":operation,"phase":phase});
    let known = |from: &Value, texts: &[&str]| {
        let mut out = serde_json::Map::new();
        for name in texts {
            if from[*name].is_string() {
                out.insert((*name).into(), from[*name].clone());
            }
        }
        if from["number"].as_u64().is_some_and(|n| n > 0) {
            out.insert("number".into(), from["number"].clone());
        }
        out
    };
    if phase == "done" && p["result"].is_object() {
        value["result"] = known(&p["result"], &["revision", "contentHash", "branch", "url"]).into();
    }
    if phase == "done" && p["error"].is_object() {
        let mut error = known(&p["error"], &["code", "url"]);
        error
            .entry("code")
            .or_insert_with(|| json!("workspace_failed"));
        value["error"] = error.into();
    }
    Some(value)
}
/// Phantom's code for a start that it couldn't confirm in time.
const LAUNCH_UNCERTAIN: &str = "launch_uncertain";
/// Phantom's `source_revision_unavailable`: the launch found the task's start commit
/// missing from the repository before anything ran. Mirrored in `phantomEvents.ts`.
pub(crate) const SOURCE_REVISION_UNAVAILABLE: &str = "Suneiro Cloud could not start this task: its start commit is not in the repository. Nothing was started; start a new task from a branch or another commit.";
/// Phantom's code for files that a pause cost, in a turn that goes on.
const FILES_AFTER_PAUSE: &str = "files_after_pause";
/// Phantom's code for a new task whose machine never became ready. The text, the same as in `taskFailure.ts`, is only for an event without one.
const NEVER_STARTED: &str = "start_failed";
pub(super) const START_FAILED: &str =
    "The cloud computer for this task did not start. Your message is still here.";
/// The cloud's own words for `NEVER_STARTED`: only they say whether to wait, and what it cost (Phantom's docs/API.md). On one line, and not endless.
fn start_failed(payload: &Value) -> String {
    said(payload, START_FAILED)
}
/// The cloud's own words in an event, or `otherwise`. The app makes them safe to show.
fn said(payload: &Value, otherwise: &str) -> String {
    let said = payload["message"].as_str().unwrap_or("");
    let said: String = said
        .replace(char::is_control, " ")
        .trim()
        .chars()
        .take(500)
        .collect();
    if said.is_empty() {
        otherwise.into()
    } else {
        said
    }
}
/// Why the task ended, if its machine never became ready. It had one turn, so nothing can come after that.
fn never_started(conn: &rusqlite::Connection, workspace_id: &str) -> Result<Option<String>> {
    let payload: Option<String> = conn.query_row("SELECT json_extract(raw,'$.payload') FROM cloud_events WHERE workspace_id=?1 AND json_extract(raw,'$.type')='interrupted' AND json_extract(raw,'$.payload.code')=?2 LIMIT 1", params![workspace_id, NEVER_STARTED], |r| r.get(0)).optional()?;
    Ok(match payload {
        Some(payload) => Some(start_failed(&serde_json::from_str(&payload)?)),
        None => None,
    })
}
fn project_allocation(snapshot: &mut Value, payload: &Value) {
    if let Some(reason) = payload["availabilityReason"]
        .as_str()
        .or_else(|| payload["reason"].as_str())
        .filter(|reason| allocation_message(Some(reason)).is_some())
    {
        snapshot["task"]["availabilityReason"] = json!(reason);
    }
    if let Some(deadline) = payload["executionExpiresAt"].as_u64() {
        snapshot["task"]["executionExpiresAt"] = json!(deadline);
    }
}
/// A `question` or `permission` event as the request that the task lists.
fn asked(event: &RemoteEvent) -> Value {
    let mut request = event
        .payload
        .get("request")
        .unwrap_or(&event.payload)
        .clone();
    if request["id"].is_null() {
        request["id"] = request["requestId"].clone();
    }
    request["kind"] = json!(event.kind);
    request
}
/// The request that a `resolved` event closes.
fn resolved(event: &RemoteEvent) -> &str {
    event.payload["id"]
        .as_str()
        .or_else(|| event.payload["requestId"].as_str())
        .unwrap_or("")
}
/// The open requests of a task and those that these events ask, without the ones they say are resolved.
pub(super) fn open_requests(snapshot: &Value, events: &[RemoteEvent]) -> Vec<Value> {
    let mut open: Vec<Value> = snapshot["pendingRequests"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|r| r["resolvedAt"].is_null())
        .cloned()
        .collect();
    for event in events {
        match event.kind.as_str() {
            "question" | "permission" => open.push(asked(event)),
            "resolved" => open.retain(|r| r["id"] != resolved(event)),
            _ => {}
        }
    }
    open
}
/// With a turn ends all that it had asked. A question of another turn stays; an end or a question that names no turn is of
/// the one that runs.
fn end_requests(
    conn: &rusqlite::Connection,
    workspace_id: &str,
    snapshot: &mut Value,
    event: &RemoteEvent,
) -> Result<()> {
    if !matches!(
        event.kind.as_str(),
        "turn_completed" | "turn_failed" | "cancelled" | "interrupted"
    ) {
        return Ok(());
    }
    let Some(pending) = snapshot["pendingRequests"].as_array_mut() else {
        return Ok(());
    };
    let mut open = Vec::new();
    for request in pending.drain(..) {
        // The task lists its requests without their turn, but the event that asked names it.
        let turn: Option<String> = conn.query_row("SELECT json_extract(raw,'$.turnId') FROM cloud_events WHERE workspace_id=?1 AND json_extract(normalized,'$.type') IN ('question','permissionRequest') AND json_extract(normalized,'$.requestId')=?2 ORDER BY seq DESC LIMIT 1", params![workspace_id, request["id"].as_str()], |r| r.get(0)).optional()?.flatten();
        if turn.is_some() && event.turn_id.is_some() && turn != event.turn_id {
            open.push(request);
        }
    }
    *pending = open;
    Ok(())
}
fn project(snapshot: &mut Value, event: &RemoteEvent) {
    if !snapshot.is_object() {
        *snapshot = json!({});
    }
    if !snapshot["task"].is_object() {
        snapshot["task"] = json!({});
    }
    match event.kind.as_str() {
        "status" => {
            snapshot["task"]["status"] = event.payload["status"].clone();
            let task = snapshot["task"].as_object_mut().unwrap();
            match event.payload.get("step") {
                Some(step) => task.insert("step".into(), step.clone()),
                None => task.remove("step"),
            };
            project_allocation(snapshot, &event.payload);
        }
        "interrupted"
            if event.turn_id.is_none()
                && allocation_message(
                    event.payload["availabilityReason"]
                        .as_str()
                        .or_else(|| event.payload["reason"].as_str()),
                )
                .is_some() =>
        {
            snapshot["task"]["status"] = json!("interrupted");
            project_allocation(snapshot, &event.payload);
        }
        "error" if event.payload["code"] == "resume_unavailable" => {
            snapshot["task"]["status"] = json!("interrupted");
            project_allocation(snapshot, &event.payload);
        }
        // It is in the chat now, and waits no more.
        "user_message" if event.payload["queuedId"].is_string() => {
            if let Some(queue) = snapshot
                .pointer_mut("/task/queue")
                .and_then(Value::as_array_mut)
            {
                queue.retain(|item| item["id"] != event.payload["queuedId"]);
            }
        }
        "model_selected" | "model_changed" => super::model::project(&mut snapshot["task"], event),
        "config" => snapshot["task"]["configOptions"] = event.payload["configOptions"].clone(),
        "session" => {
            snapshot["task"]["acpSessionId"] = event.payload["sessionId"].clone();
            if event.payload["runtimeCapabilities"].is_object() {
                snapshot["task"]["runtimeCapabilities"] =
                    event.payload["runtimeCapabilities"].clone();
            }
        }
        "checkpoint" | "checkpoint_restored" => {
            let manifest = if event.kind == "checkpoint" {
                &event.payload["checkpoint"]
            } else {
                &event.payload["undoCheckpoint"]
            };
            if manifest["version"] == 1 && manifest["sha"].as_str().is_some_and(super::valid_sha) {
                if !snapshot["task"]["checkpoints"].is_array() {
                    snapshot["task"]["checkpoints"] = json!([]);
                }
                let list = snapshot["task"]["checkpoints"].as_array_mut().unwrap();
                if !list.iter().any(|m| m["sha"] == manifest["sha"]) {
                    list.push(manifest.clone());
                }
            }
        }
        "question" | "permission" => {
            let request = asked(event);
            if !snapshot["pendingRequests"].is_array() {
                snapshot["pendingRequests"] = json!([]);
            }
            let pending = snapshot["pendingRequests"].as_array_mut().unwrap();
            pending.retain(|r| r["id"] != request["id"]);
            pending.push(request);
        }
        "resolved" => {
            let id = resolved(event);
            if let Some(pending) = snapshot["pendingRequests"].as_array_mut() {
                pending.retain(|r| r["id"] != id);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_missing_start_commit_reads_as_its_cause_other_errors_stay_generic() {
        let event = |payload: Value| RemoteEvent {
            schema_version: 1,
            id: "e1".into(),
            task_id: "t".into(),
            seq: 1,
            turn_id: None,
            ts: "2026-10-30T12:00:00.123Z".into(),
            kind: "error".into(),
            payload,
        };
        let missing = normalize(
            "s",
            &event(json!({"code":"source_revision_unavailable","message":"x"})),
            0,
        );
        assert_eq!(missing["error"], SOURCE_REVISION_UNAVAILABLE);
        assert_eq!(missing["state"], "error");
        let other = normalize("s", &event(json!({"code":"execution_failed"})), 0);
        assert_eq!(
            other["error"],
            "Cloud execution reported an error; reconnect to reconcile server state"
        );
    }
    #[test]
    fn each_status_reads_as_its_state_and_phase() {
        let read = |kind: &str, payload: Value| {
            let event = RemoteEvent {
                schema_version: 1,
                id: "e1".into(),
                task_id: "t".into(),
                seq: 1,
                turn_id: None,
                ts: "2026-10-30T12:00:00.123Z".into(),
                kind: kind.into(),
                payload,
            };
            let value = normalize("s", &event, 0);
            (
                value["state"].clone(),
                value["phase"].clone(),
                !value["error"].is_null(),
            )
        };
        for (status, state, error) in [
            ("queued", "connecting", false),
            ("provisioning", "connecting", false),
            ("ready", "connecting", false),
            ("running", "running", false),
            ("cancelling", "running", false),
            ("waiting_for_input", "running", false),
            ("idle", "idle", false),
            ("cancelled", "idle", false),
            ("archived", "idle", false),
            ("failed", "error", true),
            ("interrupted", "error", true),
            ("expired", "error", true),
            // A status of a newer cloud.
            ("hibernating", "idle", false),
        ] {
            assert_eq!(
                read("status", json!({"status":status})),
                (json!(state), json!({"status":status}), error),
                "{status}"
            );
        }
        // A step belongs to the start, and only as text.
        for (payload, phase) in [
            (
                json!({"status":"provisioning","step":"sandbox"}),
                json!({"status":"provisioning","step":"sandbox"}),
            ),
            (
                json!({"status":"provisioning","step":7}),
                json!({"status":"provisioning"}),
            ),
            (
                json!({"status":"running","step":"agent"}),
                json!({"status":"running"}),
            ),
            (json!({}), json!({"status":"interrupted"})),
        ] {
            assert_eq!(read("status", payload).1, phase);
        }
        assert_eq!(
            read("error", json!({"code":"launch_uncertain","message":"raw"})),
            (
                json!("connecting"),
                json!({"status":"provisioning","late":true}),
                false
            )
        );
    }
    #[test]
    fn cache_is_atomic_contiguous_and_deduplicated() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open(&dir.path().join("cache.sqlite"))?;
        store.cloud_schema()?;
        let repo = crate::Repo {
            id: "r".into(),
            name: "repo".into(),
            path: dir.path().to_str().unwrap().into(),
            default_branch: "main".into(),
        };
        store.add_repo(&repo)?;
        let w = Workspace {
            id: "w".into(),
            repo_id: repo.id,
            name: "Cloud".into(),
            branch: "main".into(),
            base_branch: "main".into(),
            path: "phantom://w".into(),
            status: "ready".into(),
            created_at: 0,
            title: String::new(),
            archived_at: None,
            delete_at: None,
            unread: false,
        };
        let link = Link {
            workspace_id: "w".into(),
            session_id: Some("s".into()),
            task_id: Some(uuid::Uuid::new_v4().to_string()),
            fingerprint: "f".into(),
            repository_id: "r".into(),
            remote_url: "https://github.com/a/b".into(),
            revision: "a".repeat(40),
            cursor: 0,
            projection: json!({}),
        };
        store.cloud_create(&w, &link, None)?;
        let event = |seq| RemoteEvent {
            schema_version: 1,
            id: format!("e{seq}"),
            task_id: link.task_id.clone().unwrap(),
            seq,
            turn_id: None,
            ts: "2026-10-30T12:00:00.123Z".into(),
            kind: "status".into(),
            payload: json!({"status":"running"}),
        };
        assert!(store
            .cloud_cache_page(&link, &[event(1), event(3)])
            .is_err());
        assert_eq!(store.cloud_link("w")?.cursor, 0);
        assert!(store.cloud_history("s")?.is_empty());
        assert_eq!(
            store.cloud_cache_page(&link, &[event(1), event(2)])?.len(),
            2
        );
        assert!(store
            .cloud_cache_page(&link, &[event(1), event(2)])?
            .is_empty());
        assert_eq!(store.cloud_link("w")?.cursor, 2);
        let mut changed = event(1);
        changed.payload = json!({"status":"idle"});
        assert!(store.cloud_cache_page(&link, &[changed]).is_err());
        drop(store);
        let reopened = Store::open(&dir.path().join("cache.sqlite"))?;
        assert_eq!(reopened.cloud_link("w")?.cursor, 2);
        assert_eq!(reopened.cloud_history("s")?.len(), 2);
        Ok(())
    }
    #[test]
    fn a_save_of_the_changes_that_failed_or_worked_says_nothing_about_the_task() {
        let read = |kind: &str, payload: Value| {
            let event = RemoteEvent {
                schema_version: 1,
                id: "e1".into(),
                task_id: "t".into(),
                seq: 1,
                turn_id: Some("turn".into()),
                ts: "2026-12-01T10:10:00.000Z".into(),
                kind: kind.into(),
                payload,
            };
            normalize("s", &event, 0)
        };
        let since = "2026-12-01T10:05:40.000Z";
        assert_eq!(
            read(
                "error",
                json!({"code":"diff_unavailable","message":"raw","since":since})
            ),
            json!({"type":"changesMissing","sessionId":"s","since":since,"reason":null,"saved":null,"cloudSeq":1})
        );
        // The app has its own words for the cause.
        assert_eq!(
            read(
                "error",
                json!({"code":"diff_unavailable","message":"raw","since":since,"reason":"too_large"})
            ),
            json!({"type":"changesMissing","sessionId":"s","since":since,"reason":"too_large","saved":null,"cloudSeq":1})
        );
        // An older cloud names no time.
        assert_eq!(
            read("error", json!({"code":"diff_unavailable","message":"raw"})),
            json!({"type":"changesMissing","sessionId":"s","since":null,"reason":null,"saved":null,"cloudSeq":1})
        );
        // Whether any changed files of the task are saved; anything but a yes or no counts as not said.
        for (saved, passed) in [
            (json!(true), json!(true)),
            (json!(false), json!(false)),
            (json!("false"), json!(null)),
        ] {
            assert_eq!(
                read(
                    "error",
                    json!({"code":"diff_unavailable","message":"raw","since":since,"saved":saved})
                ),
                json!({"type":"changesMissing","sessionId":"s","since":since,"reason":null,"saved":passed,"cloudSeq":1})
            );
        }
        assert_eq!(
            read(
                "status",
                json!({"status":"running","reason":"changes_saved"})
            ),
            json!({"type":"changesSaved","sessionId":"s","cloudSeq":1})
        );
    }
    #[test]
    fn a_save_of_the_whole_diff_is_told_and_the_runners_own_diff_is_not() {
        let command = "aaaaaaaa-0000-4000-8000-000000000001";
        let read = |artifact: Value| {
            let event = RemoteEvent {
                schema_version: 1,
                id: "e1".into(),
                task_id: "t".into(),
                seq: 1,
                turn_id: None,
                ts: "2026-12-01T10:10:00.000Z".into(),
                kind: "artifact".into(),
                payload: json!({ "artifact": artifact }),
            };
            normalize("s", &event, 0)
        };
        // `src/dev/phantom-events.test.mjs` has the same list for the web.
        assert_eq!(
            read(json!({"kind":"diff","name":format!("{command}.changes.diff")})),
            json!({"type":"changesStored","sessionId":"s","cloudSeq":1})
        );
        for other in [
            json!({"kind":"diff","name":format!("{command}.diff")}),
            json!({"kind":"log","name":format!("{command}.changes.diff")}),
            json!({"kind":"diff","name":"notes.changes.diff"}),
            json!({"kind":"diff","name":format!("{command}.changes.diff.txt")}),
            json!({"kind":"diff","name":5}),
            json!({"kind":"diff"}),
            json!(null),
        ] {
            assert_eq!(
                read(other.clone()),
                json!({"type":"cloudIgnored","sessionId":"s","cloudSeq":1}),
                "{other}"
            );
        }
    }
}
