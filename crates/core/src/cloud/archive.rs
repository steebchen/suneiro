//! The archive of cloud chats. Whether a chat is archived, since when, and when it will be deleted for good is only
//! the cloud's to say: this app shows it and works no date out. Its own mark is a copy that never travels back, so
//! nothing here archives or restores a chat but the user's own click. Once the cloud has deleted a chat, nothing of
//! it stays on this device; a chat that only can't be read right now stays.
use super::{cache::Link, http, Cloud};
use crate::{accounts::limits::epoch_ms, store::now, Event, Store, Workspace};
use anyhow::{bail, ensure, Result};
use reqwest::Method;
use rusqlite::params;
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    path::Path,
    sync::Arc,
    time::{Duration, Instant},
};

/// Said when somebody asks for a chat that the cloud has deleted by then (`NOT_IN_ARCHIVE` in lib/archive.ts).
const NOT_IN_ARCHIVE: &str =
    "This task reached its deletion date and was deleted for good, so it can't be restored.";
const MINUTE: i64 = 60_000;
const DAY: i64 = 86_400_000;
/// This clock and the cloud's may differ.
const CLOCKS: i64 = 5 * MINUTE;
const ASK_AGAIN: Duration = Duration::from_secs(300);

/// A chat as the cloud's task says it is.
#[derive(Debug, PartialEq)]
pub(super) struct State {
    pub status: &'static str,
    pub archived_at: Option<i64>,
    pub delete_at: Option<i64>,
}
impl State {
    /// Older clouds say only that it is archived: `known` is then what this app has, and there is no deletion date.
    pub(super) fn of(task: &Value, known: Option<i64>) -> Self {
        if task["status"] != "archived" {
            return Self {
                status: "ready",
                archived_at: None,
                delete_at: None,
            };
        }
        let at = |name: &str| task["archive"][name].as_str().and_then(epoch_ms);
        Self {
            status: "archived",
            archived_at: at("archivedAt").or(known).or_else(|| Some(now())),
            delete_at: at("deleteAt"),
        }
    }
}

/// Whether a read that failed like this may mean that the task is gone: the cloud doesn't find it, or its answer
/// doesn't fit what was read before. Not when the cloud can't be reached or can't read it right now.
pub(super) fn may_be_gone(error: &anyhow::Error) -> bool {
    missing(error) || (http::code(error).is_none() && !http::unreachable(error))
}
fn missing(error: &anyhow::Error) -> bool {
    http::has_status(error, 404) || http::has_status(error, 410)
}

/// Whether the task was deleted, here or on another device: its storage period then ends on the spot. A period that
/// ran out by itself is a whole number of days; that chat stays. The same rule as `isDeletedTask` in lib/retention.ts.
pub(super) fn is_deleted(task: &Value, now: i64) -> bool {
    if task["status"] != "expired" {
        return false;
    }
    if task["purgedAt"].is_string() {
        return true;
    }
    let (Some(until), Some(created)) = (
        task["retentionUntil"].as_i64(),
        task["createdAt"].as_str().and_then(epoch_ms),
    ) else {
        return false;
    };
    let kept = until - created;
    let whole_days = kept >= DAY - 2_000
        && ((kept + DAY / 2).rem_euclid(DAY) - DAY / 2).abs() < 2_000;
    until <= now + CLOCKS && !whole_days
}

/// Whether the chat is archived and its deletion may have begun.
fn is_due(workspace: &Workspace) -> bool {
    workspace.status == "archived" && workspace.delete_at.is_some_and(|at| at <= now() + CLOCKS)
}

/// `limits.archiveDeleteAfterDays` of the capabilities.
pub(super) fn days(capabilities: &Value) -> Option<u64> {
    capabilities["limits"]["archiveDeleteAfterDays"]
        .as_u64()
        .filter(|days| *days > 0)
}

impl Cloud {
    /// After how many days the cloud deletes an archived chat for good, if it has said that it does.
    pub fn archive_days(&self) -> Option<u64> {
        *self.archive_days.lock()
    }
    fn own_link(&self, workspace_id: &str) -> Result<Link> {
        let link = self.store.cloud_link(workspace_id)?;
        ensure!(
            self.auth.fingerprint()? == link.fingerprint,
            "Reconnect the cloud account that owns this task"
        );
        Ok(link)
    }
    /// Archives the chat and returns when the cloud will delete it, if it says so.
    pub async fn archive(&self, workspace_id: &str) -> Result<Option<i64>> {
        let link = self.own_link(workspace_id)?;
        self.reconcile_commands(&link).await?;
        let link = self.store.cloud_link(workspace_id)?;
        ensure!(!self.store.cloud_unconfirmed(workspace_id)?,"Cloud prompt acknowledgement is uncertain; reconnect to reconcile before archiving. Work was not cancelled.");
        let _guard = self.lock(lock_key(&link)).lock_owned().await;
        let task = if link.task_id.is_some() {
            self.lifecycle(&link, "archive").await?
        } else {
            json!({"status": "archived"})
        };
        self.take_archive(&self.store.workspace(workspace_id)?, &task)?;
        Ok(self.store.workspace(workspace_id)?.delete_at)
    }
    pub async fn restore(self: &Arc<Self>, workspace_id: &str) -> Result<()> {
        let link = self.own_link(workspace_id)?;
        {
            let _guard = self.lock(lock_key(&link)).lock_owned().await;
            let task = if link.task_id.is_some() {
                match self.lifecycle(&link, "restore").await {
                    // It may have been deleted since the list was read.
                    Err(error)
                        if (missing(&error) || http::code(&error).is_some())
                            && self.forget_if_gone(&link).await? =>
                    {
                        bail!(NOT_IN_ARCHIVE)
                    }
                    result => result?,
                }
            } else {
                json!({"status": "idle"})
            };
            self.take_archive(&self.store.workspace(workspace_id)?, &task)?;
        }
        if let Some(session) = link.session_id {
            // It is restored, whether or not it can be read now: the chat shows its connection itself.
            if self.connect(&session).await.is_err() {
                log::warn!("A restored cloud chat could not be read yet; it is read again");
            }
        }
        Ok(())
    }
    /// Asks the cloud, and returns the task as the cloud then has it. Without an answer the task is read again:
    /// whether it happened, and the date, is only the cloud's to say. The command is never sent twice.
    async fn lifecycle(&self, link: &Link, action: &str) -> Result<Value> {
        let task = link.task_id.as_deref().unwrap_or_default();
        let done = |found: &Value| {
            found["id"] == task
                && found["status"] != "expired"
                && (found["status"] == "archived") == (action == "archive")
        };
        let lost = match self
            .mutate(link, action, action, Method::POST, json!({}))
            .await
        {
            Ok(answer) if done(&answer["task"]) => return Ok(answer["task"].clone()),
            Ok(_) => None,
            Err(error) if http::definite_rejection(&error) => return Err(error),
            Err(error) => Some(error),
        };
        match self.read_task(link).await {
            Ok(snapshot) if done(&snapshot["task"]) => Ok(snapshot["task"].clone()),
            Err(error) if lost.is_none() && missing(&error) => Err(error),
            _ => Err(lost.unwrap_or_else(|| {
                anyhow::anyhow!("Suneiro Cloud did not confirm that the chat was {action}d")
            })),
        }
    }
    async fn read_task(&self, link: &Link) -> Result<Value> {
        let task = link.task_id.as_deref().unwrap_or_default();
        self.read(
            &format!("/v1/tasks/{}", http::segment(task)),
            Some(&link.fingerprint),
        )
        .await
    }
    /// Takes over what the cloud says about the chat's archive. The cloud always wins over the copy here.
    pub(super) fn take_archive(&self, workspace: &Workspace, task: &Value) -> Result<()> {
        let state = State::of(task, workspace.archived_at);
        let same = workspace.status == state.status;
        if same
            && (workspace.archived_at, workspace.delete_at) == (state.archived_at, state.delete_at)
        {
            return Ok(());
        }
        self.store.conn.lock().execute(
            "UPDATE workspaces SET status=?2,archived_at=?3,delete_at=?4 WHERE id=?1",
            params![
                workspace.id,
                state.status,
                state.archived_at,
                state.delete_at
            ],
        )?;
        if !same {
            self.emitter.emit_remote(Event::WorkspaceStatus {
                workspace_id: workspace.id.clone(),
                status: state.status.into(),
            });
        }
        if state.status == "archived" {
            self.emitter.emit_remote(Event::WorkspaceArchive {
                workspace_id: workspace.id.clone(),
                archived_at: state.archived_at,
                delete_at: state.delete_at,
            });
        } else if workspace.status == "archived" {
            // An archived chat isn't in the app's list: restored on another device, it comes back into it.
            self.emitter.emit_remote(Event::WorkspaceAdded {
                workspace: self.store.workspace(&workspace.id)?,
            });
            for session in self.store.sessions(&workspace.id)? {
                self.emitter.emit_remote(Event::SessionAdded { session });
            }
        }
        Ok(())
    }

    /// The chats of this account that its list doesn't have (any more). The listed ones are read one by one anyway.
    pub(super) async fn look_for_missing(
        &self,
        fingerprint: &str,
        listed: &HashSet<String>,
    ) -> Result<()> {
        for link in self.store.cloud_links()? {
            let gone_from_list = link.fingerprint == fingerprint
                && link.task_id.as_ref().is_some_and(|id| !listed.contains(id));
            // One whose storage period ran out isn't listed either, and says so in its chat already.
            if gone_from_list && link.projection["task"]["status"] != "expired" {
                self.read_archive(&link).await?;
            }
        }
        Ok(())
    }
    /// Reads one task for its archive alone. A chat that the cloud won't let this account read now stays as it is.
    async fn read_archive(&self, link: &Link) -> Result<()> {
        let _guard = self.lock(lock_key(link)).lock_owned().await;
        match self.read_task(link).await {
            Ok(snapshot) if snapshot["task"]["id"].as_str() != link.task_id.as_deref() => Ok(()),
            Ok(snapshot) if self.is_gone(link, &snapshot["task"])? => self.forget(link),
            Ok(snapshot) => self.take_archive(
                &self.store.workspace(&link.workspace_id)?,
                &snapshot["task"],
            ),
            Err(error) if missing(&error) => self.forget_if_gone(link).await.map(|_| ()),
            Err(error) if http::code(&error).is_some() => Ok(()),
            Err(error) => Err(error),
        }
    }

    /// Whether the cloud says that the chat is gone for good: the user deleted it, or it was archived and its date
    /// has passed.
    pub(super) fn is_gone(&self, link: &Link, task: &Value) -> Result<bool> {
        Ok(is_deleted(task, now())
            || (task["status"] == "expired"
                && is_due(&self.store.workspace(&link.workspace_id)?)))
    }
    /// The same for a reader, which comes back every few seconds: a chat that only can't be read asks once in a while.
    pub(super) async fn forget_if_gone_now(&self, link: &Link) -> Result<bool> {
        let asked = self
            .missing_since
            .lock()
            .get(&link.workspace_id)
            .is_some_and(|at| at.elapsed() < ASK_AGAIN);
        if asked {
            return Ok(false);
        }
        self.missing_since
            .lock()
            .insert(link.workspace_id.clone(), Instant::now());
        self.forget_if_gone(link).await
    }
    /// After an answer that a task is missing: asks for the task itself, and forgets the chat only if the cloud has
    /// really deleted it. A repository that the account has lost answers the same, and its chats still exist.
    pub(super) async fn forget_if_gone(&self, link: &Link) -> Result<bool> {
        let gone = match self.read_task(link).await {
            Ok(snapshot) => {
                snapshot["task"]["id"].as_str() == link.task_id.as_deref()
                    && self.is_gone(link, &snapshot["task"])?
            }
            Err(error) if http::has_status(&error, 410) => true,
            Err(error) if http::code(&error).as_deref() == Some("not_found") => {
                self.capabilities().await.is_ok_and(|caps| {
                    self.auth.fingerprint().ok().as_ref() == Some(&link.fingerprint)
                        && caps["repositories"].as_array().is_some_and(|repositories| {
                            repositories.iter().any(|r| r["id"] == link.repository_id)
                        })
                })
            }
            Err(_) => false,
        };
        if gone {
            self.forget(link)?;
        }
        Ok(gone)
    }
    /// The cloud has deleted the chat: removes everything this device has of it.
    pub(super) fn forget(&self, link: &Link) -> Result<()> {
        let workspace = self.store.workspace(&link.workspace_id)?;
        let forgotten = self.store.cloud_forget(&link.workspace_id)?;
        if let Some(dir) = self.attachment_dir.lock().clone() {
            for name in &forgotten.images {
                let _ = std::fs::remove_file(dir.join(name));
            }
        }
        self.missing_since.lock().remove(&link.workspace_id);
        for session in &forgotten.sessions {
            self.permits.lock().remove(session);
            self.connections.lock().remove(session);
            self.recovery_emitted.lock().remove(session);
            // A reader that still runs ends by itself: it finds no chat.
            self.watchers.lock().remove(session);
        }
        self.emitter.emit_remote(Event::WorkspaceDeleted {
            from_archive: is_due(&workspace),
            workspace_id: workspace.id,
            session_ids: forgotten.sessions,
            elsewhere: true,
        });
        Ok(())
    }
}
fn lock_key(link: &Link) -> &str {
    link.session_id.as_deref().unwrap_or(&link.workspace_id)
}

pub(crate) struct Forgotten {
    pub sessions: Vec<String>,
    /// Names of files in the app's attachment folder that no other chat uses.
    pub images: Vec<String>,
}
impl Store {
    /// Removes a cloud chat with its history, messages, titles, notes and settings, all or nothing, and overwrites
    /// what it leaves in the file. The amounts it has used (tokens and cost, no text) stay, as in the cloud.
    pub(super) fn cloud_forget(&self, workspace_id: &str) -> Result<Forgotten> {
        let mut conn = self.conn.lock();
        conn.execute_batch("PRAGMA secure_delete=ON;")?;
        let result = forget_rows(&mut conn, workspace_id);
        // Older pages of the write-ahead log still have the text. Another reader may keep them for a moment longer.
        let _ = conn.execute_batch("PRAGMA secure_delete=FAST; PRAGMA wal_checkpoint(TRUNCATE);");
        result
    }
}
fn forget_rows(conn: &mut rusqlite::Connection, workspace_id: &str) -> Result<Forgotten> {
    let tx = conn.transaction()?;
    let is_cloud: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM workspaces w JOIN cloud_links l ON l.workspace_id=w.id WHERE w.id=?1 AND w.path LIKE 'phantom://%')",
        [workspace_id],
        |r| r.get(0),
    )?;
    ensure!(is_cloud, "Only a cloud chat can be forgotten");
    let forgotten = forget_chats(&tx, workspace_id)?;
    tx.commit()?;
    Ok(forgotten)
}
/// Removes a workspace, of the cloud or of this Mac, with its chats and everything that is known about them.
pub(crate) fn forget_chats(tx: &rusqlite::Transaction, workspace_id: &str) -> Result<Forgotten> {
    let strings = |sql: &str, id: &str| -> rusqlite::Result<Vec<String>> {
        tx.prepare(sql)?.query_map([id], |r| r.get(0))?.collect()
    };
    let sessions = strings("SELECT id FROM sessions WHERE workspace_id=?1", workspace_id)?;
    let mut images = strings(
        "SELECT json_extract(a.value,'$.name') FROM cloud_commands c, json_each(c.request,'$.attachments') a WHERE c.workspace_id=?1 AND json_extract(a.value,'$.name') IS NOT NULL
         UNION SELECT json_extract(request,'$.name') FROM cloud_commands WHERE workspace_id=?1 AND kind='attachment' AND json_extract(request,'$.name') IS NOT NULL",
        workspace_id,
    )?;
    // Messages of a chat on this Mac keep the whole path. Only the app's own copies are meant.
    let paths = strings(
        "SELECT i.value FROM events e JOIN sessions s ON s.id=e.session_id, json_each(CASE WHEN json_valid(e.data) THEN e.data ELSE '{}' END,'$.images') i WHERE s.workspace_id=?1 AND i.type='text'",
        workspace_id,
    )?;
    images.extend(paths.iter().map(Path::new).filter(|p| p.parent().and_then(Path::file_name) == Some("attachments".as_ref())).filter_map(|p| p.file_name()?.to_str().map(Into::into)));
    let tables: HashSet<String> = tx
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")?
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let delete = |table: &str, condition: &str, id: &str| -> rusqlite::Result<usize> {
        if !tables.contains(table) {
            return Ok(0);
        }
        tx.execute(&format!("DELETE FROM {table} WHERE {condition}"), [id])
    };
    for session in &sessions {
        delete("delegation_messages", "sender=?1 OR recipient=?1 OR task IN (SELECT id FROM delegated_tasks WHERE session=?1 OR caller=?1)", session)?;
        delete("delegated_tasks", "session=?1 OR caller=?1", session)?;
        for table in ["events", "session_agents", "supervision_inbox", "supervision_turns", "root_notes", "root_follow", "root_counters"] {
            delete(table, "session_id=?1", session)?;
        }
        delete("settings", "key LIKE '%:' || ?1", session)?;
        // Chats started from it are tasks of their own and stay.
        tx.execute(
            "UPDATE sessions SET parent_session_id=NULL WHERE parent_session_id=?1",
            [session],
        )?;
    }
    delete("settings", "key LIKE '%:' || ?1", workspace_id)?;
    for table in ["cloud_events", "cloud_commands", "cloud_links", "workspace_imports", "supervision_inbox"] {
        delete(table, "workspace_id=?1", workspace_id)?;
    }
    delete("sessions", "workspace_id=?1", workspace_id)?;
    delete("workspaces", "id=?1", workspace_id)?;
    images.retain(|name| Path::new(name).file_name().is_some_and(|n| n == name.as_str()));
    let mut unused = Vec::new();
    for name in images {
        let used: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM cloud_commands WHERE instr(request,?1)) OR EXISTS(SELECT 1 FROM cloud_events WHERE instr(normalized,?1)) OR EXISTS(SELECT 1 FROM events WHERE instr(data,?1))",
            [&name],
            |r| r.get(0),
        )?;
        if !used {
            unused.push(name);
        }
    }
    Ok(Forgotten {
        sessions,
        images: unused,
    })
}
