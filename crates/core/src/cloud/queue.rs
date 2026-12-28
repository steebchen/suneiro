//! Messages that wait in Suneiro Cloud (`features.messageQueue`): the cloud sends them, also with this app closed.
//! `lib/web/phantomTransport.ts` does the same for the web, and *Messages that wait* in `docs/WEB.md` has the rules.
//! Each message is a paid turn, so every write but `editing` has a key of its own. Without a clear answer the cloud is
//! asked for that key first, and only then the same request goes out again.
use super::{cache::Link, definite_rejection, http, send::known_to_the_cloud, send::Sent, Cloud};
use crate::{accounts::limits::epoch_ms, Event};
use anyhow::{bail, ensure, Context, Result};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;

/// How the cloud's list was told to the UI last (`Event::CloudQueue`).
pub(super) type Shown = (Option<Vec<Value>>, Vec<Value>, Option<u64>, Option<String>);

/// What the user does with a message of the list.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum QueueChange {
    /// `now`: instead of the running turn.
    Send {
        now: bool,
    },
    Save {
        prompt: String,
        expected_version: i64,
        edit_id: String,
    },
    Delete,
}

/// Why something with a waiting message didn't work, in the form in which the web's code reads a refusal.
#[derive(Debug, Clone, Serialize)]
pub struct QueueProblem {
    /// The class of the web's error (`sendProblem.ts`), for one that has a code. Never shown.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    pub status: u16,
    pub details: Value,
    pub message: String,
    /// Nothing was done.
    pub definite: bool,
    /// Nobody knows whether the cloud has it: only this key can say.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub operation: Option<String>,
    /// The cloud was asked for that key and doesn't have it (yet).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub missing: bool,
}
impl std::fmt::Display for QueueProblem {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for QueueProblem {}
impl QueueProblem {
    fn of(error: &anyhow::Error) -> Self {
        let refusal = http::refusal(error);
        Self {
            name: refusal.map(|_| "PhantomError"),
            code: refusal.map(|r| r.code.clone()),
            status: refusal.map_or(0, |r| r.status),
            details: refusal.map_or_else(|| json!({}), |r| r.details.clone()),
            message: format!("{error:#}"),
            definite: true,
            operation: None,
            missing: false,
        }
    }
    fn unclear(message: String, key: &str, missing: bool) -> Self {
        Self {
            name: None,
            code: None,
            status: 0,
            details: json!({}),
            message,
            definite: false,
            operation: Some(key.into()),
            missing,
        }
    }
}

/// Whether the task's machine has stopped or stops, and its files are kept. Only the task's own word counts.
pub(super) fn is_paused(task: &Value) -> bool {
    pause(task).is_some()
}
fn pause(task: &Value) -> Option<&str> {
    task["pauseState"]
        .as_str()
        .filter(|state| task["status"] != "expired" && matches!(*state, "pausing" | "paused"))
}
pub(super) fn paused() -> anyhow::Error {
    http::Refusal::own("task_paused", "The task was paused.")
}
pub(super) fn unavailable() -> anyhow::Error {
    http::Refusal::own(
        "queue_unavailable",
        "Messages can't wait in this task right now. Send it again once the agent is done.",
    )
}
fn stopped() -> anyhow::Error {
    http::Refusal::own("task_stopped", "Not sent: the task was stopped.")
}

/// `task.queue` as the UI reads it (`readQueue` in `messageQueue.ts`). An entry that it can't show is left out.
fn items(task: &Value) -> Vec<Value> {
    let entries = task["queue"].as_array().into_iter().flatten();
    entries
        .filter_map(|item| {
            let (id, text) = (item["id"].as_str()?, item["text"].as_str()?);
            let held = item["state"] == "held";
            let mut row = json!({
                "id": id,
                "text": text,
                "images": item["attachments"].as_array().map_or(0, Vec::len),
                "version": item["version"].as_i64()?,
                "state": if held { "held" } else { "waiting" },
            });
            for name in ["code", "limit"] {
                if item[name].is_string() {
                    row[name] = item[name].clone();
                }
            }
            if item["now"] == true && !held {
                row["now"] = json!(true);
            }
            let until = &item["editingUntil"];
            if let Some(until) = until.as_i64().or_else(|| until.as_str().and_then(epoch_ms)) {
                row["editingUntil"] = json!(until);
            }
            Some(row)
        })
        .collect()
}
/// The IDs of the entries for which this holds.
fn ids(task: &Value, which: impl Fn(&Value) -> bool) -> Vec<&str> {
    let entries = task["queue"].as_array().into_iter().flatten();
    entries
        .filter(|item| which(item))
        .filter_map(|item| item["id"].as_str())
        .collect()
}
/// Whether an entry isn't in the list any more.
pub(super) fn left(before: &Value, after: &Value) -> bool {
    let there = ids(after, |_| true);
    ids(before, |_| true).iter().any(|id| !there.contains(id))
}

impl Cloud {
    pub(super) fn queue_on(&self) -> bool {
        self.features.lock()["messageQueue"] == true
    }
    /// How often the user has pressed Stop in this chat.
    pub(super) fn stops(&self, session_id: &str) -> u64 {
        self.stops.lock().get(session_id).copied().unwrap_or(0)
    }
    /// The user pressed Stop: what is on its way by then doesn't go out after it.
    pub(super) fn count_stop(&self, session_id: &str) {
        *self.stops.lock().entry(session_id.into()).or_default() += 1;
    }
    /// `stops`: the count when the user sent it.
    pub(super) fn not_stopped(&self, session_id: &str, stops: u64) -> Result<()> {
        if stops != self.stops(session_id) {
            return Err(stopped());
        }
        Ok(())
    }
    /// The user pressed Stop while a message was on its way, so it can have reached the cloud behind it: the cloud stops
    /// and holds once more. Not counted as a Stop, which would take back what the user has sent since.
    pub(super) async fn stop_again(&self, session_id: &str, stops: u64) {
        if stops != self.stops(session_id) && self.stop_task(session_id).await.is_err() {
            log::warn!("A message that met the user's Stop could not be stopped again");
        }
    }

    /// Tells the UI the cloud's list, when it is another one or `anyway`. While the queue is switched off only what is
    /// still in it (`held`), and nothing at all where there never was one. `pause` comes along while the queue is on.
    pub(super) fn emit_queue(&self, session_id: &str, anyway: bool) -> Result<()> {
        if !self.features.lock().is_object() {
            return Ok(());
        }
        let workspace_id = self.store.session(session_id)?.workspace_id;
        let link = self.store.cloud_link(&workspace_id)?;
        if link.task_id.is_none() {
            return Ok(());
        }
        let task = &link.projection["task"];
        let (on, list) = (self.queue_on(), items(task));
        let now: Shown = if on {
            let pause = pause(task).map(str::to_owned);
            (Some(list), vec![], *self.queue_limit.lock(), pause)
        } else {
            (None, list, *self.queue_limit.lock(), None)
        };
        {
            let mut shown = self.queues.lock();
            let before = shown.get(session_id);
            let nothing = |s: &Shown| s.0.is_none() && s.1.is_empty();
            if nothing(&now) && before.is_none_or(nothing) || (!anyway && before == Some(&now)) {
                return Ok(());
            }
            shown.insert(session_id.into(), now.clone());
        }
        let (items, held, limit, pause) = now;
        self.emitter.emit_remote(Event::CloudQueue {
            session_id: session_id.into(),
            held: items.is_none().then_some(held),
            items,
            limit,
            pause,
        });
        Ok(())
    }
    /// The capabilities were read: what they say of the queue counts for every chat that is open.
    pub(super) fn queue_offered(&self, capabilities: &Value) {
        *self.queue_limit.lock() = capabilities["limits"]["maxQueuedMessages"].as_u64();
        let sessions: Vec<_> = self.connections.lock().keys().cloned().collect();
        for session_id in sessions {
            let _ = self.emit_queue(&session_id, false);
        }
    }
    /// The task's list says that the queue was switched off, or on, since the capabilities were read.
    pub(super) async fn queue_switched(&self, before: &Value, after: &Value) {
        if !self.features.lock().is_object() {
            return;
        }
        let on = self.queue_on();
        let telling = |item: &Value| {
            if on {
                item["state"] == "held" && item["code"] == "queue_unavailable"
            } else {
                item["state"] == "waiting"
            }
        };
        let known = ids(before, telling);
        if ids(after, telling).iter().any(|id| !known.contains(id)) {
            let _ = self.capabilities().await;
        }
    }
    /// `queue_unavailable`: perhaps the cloud keeps no messages any more, which only its capabilities say.
    /// Nothing is sent again. Never under the chat's lock, which the read of the task takes.
    pub(super) async fn if_switched_off(&self, session_id: &str, error: &anyhow::Error) {
        if http::refusal(error).is_some_and(|r| r.code == "queue_unavailable") {
            let _ = self.capabilities().await;
            let _ = self.queue_refresh(session_id).await;
        }
    }

    /// A message for after this turn, or (`stop`) instead of it, under the key that the UI gave it. Returns whether it is
    /// in the cloud's list; otherwise it is a turn. An error is a `QueueProblem`.
    pub async fn queue_message(
        self: &Arc<Self>,
        session_id: &str,
        text: String,
        images: Vec<String>,
        when_busy: &str,
        key: &str,
    ) -> Result<bool> {
        let when = match when_busy {
            "queue" => "queue",
            "stop" => "stop",
            _ => bail!("Unknown way to send a message"),
        };
        let stops = self.stops(session_id);
        ensure!(
            self.session_link(session_id)?.task_id.is_some(),
            "Cloud task not started"
        );
        let sent = {
            let lock = self.lock(session_id);
            let _guard = lock.lock().await;
            self.submit(session_id, key, text, &images, Some(when), stops)
                .await
        };
        if matches!(sent, Ok(Sent::Accepted | Sent::Unclear { .. })) {
            self.stop_again(session_id, stops).await;
        }
        let problem = match sent {
            Ok(Sent::Accepted) => {
                let queued = self.store.cloud_was_queued(key)?;
                // Acceptance is final, also when the list can't be read right now.
                let _ = self.queue_refresh(session_id).await;
                return Ok(queued);
            }
            Ok(Sent::Earlier) => QueueProblem::of(&anyhow::anyhow!(super::send::EARLIER)),
            Ok(Sent::Unclear {
                message, missing, ..
            }) => QueueProblem::unclear(message, key, missing),
            // This app's own trouble says nothing about an earlier try.
            Err(error) if self.unclear(key).unwrap_or(true) => {
                QueueProblem::unclear(format!("{error:#}"), key, false)
            }
            Err(error) => {
                self.if_switched_off(session_id, &error).await;
                QueueProblem::of(&error)
            }
        };
        // The refusal can be the first news of the task's end or its pause.
        if problem.status != 0 {
            let _ = self.queue_refresh(session_id).await;
        }
        Err(problem.into())
    }

    /// The user sends, changes or deletes a message of the list. Returns whether it was too late: it went out before.
    /// An error is a `QueueProblem`.
    pub async fn queue_change(
        &self,
        session_id: &str,
        item_id: &str,
        change: QueueChange,
        key: &str,
    ) -> Result<bool> {
        let stops = self.stops(session_id);
        let done = self
            .change_item(session_id, item_id, &change, key, stops)
            .await;
        // Taken, or nobody can say.
        let sent = match &done {
            Ok(_) => true,
            Err(error) => error.is::<QueueProblem>(),
        };
        if sent && matches!(change, QueueChange::Send { .. }) {
            self.stop_again(session_id, stops).await;
        }
        if let Err(error) = &done {
            self.if_switched_off(session_id, error).await;
        }
        // Whatever came of it: the list is the cloud's.
        let _ = self.queue_refresh(session_id).await;
        done.map_err(|error| match error.downcast::<QueueProblem>() {
            Ok(problem) => problem.into(),
            Err(error) => QueueProblem::of(&error).into(),
        })
    }
    async fn change_item(
        &self,
        session_id: &str,
        item_id: &str,
        change: &QueueChange,
        key: &str,
        stops: u64,
    ) -> Result<bool> {
        ensure!(
            uuid::Uuid::parse_str(key).is_ok(),
            "Invalid key for a change"
        );
        let link = self.session_link(session_id)?;
        let path = item_path(&link, item_id)?;
        let request = json!({"itemId": item_id, "change": change});
        let sends = matches!(change, QueueChange::Send { .. });
        let known = self.store.cloud_entry(key)?;
        if let Some(entry) = &known {
            ensure!(
                entry.workspace_id == link.workspace_id
                    && entry.kind == "queue"
                    && entry.request == request,
                "This key belongs to another change; nothing was sent"
            );
            if entry.state == "accepted" {
                return Ok(entry.response["sent"] == true);
            }
        }
        let again = known.is_some_and(|entry| entry.state != "rejected");
        if again {
            match self.find(&link, "queue", key).await {
                Ok(Some(answer)) => return Ok(answer["sent"] == true),
                Ok(None) => {}
                Err(e) => return Err(QueueProblem::unclear(format!("{e:#}"), key, false).into()),
            }
        }
        // Read again: the list can have changed while the cloud was asked.
        let link = self.session_link(session_id)?;
        let allowed = || -> Result<()> {
            if sends {
                self.ensure_recovery_writes_allowed(&link)?;
                if is_paused(&link.projection["task"]) {
                    return Err(paused());
                }
                self.not_stopped(session_id, stops)?;
            }
            if !matches!(change, QueueChange::Delete) && !self.queue_on() {
                return Err(unavailable());
            }
            Ok(())
        };
        if let Err(error) = allowed() {
            return Err(if again {
                QueueProblem::unclear(format!("{error:#}"), key, true).into()
            } else {
                error
            });
        }
        if again {
            self.store.cloud_sent_again(key)?;
        } else {
            self.store
                .cloud_command_as(key, &link.workspace_id, "queue", &request)?;
        }
        let (method, path, body) = match change {
            QueueChange::Delete => (Method::DELETE, path, None),
            QueueChange::Send { now: true } => (
                Method::POST,
                format!("{path}/send"),
                Some(json!({"whenBusy": "stop"})),
            ),
            QueueChange::Send { now: false } => {
                (Method::POST, format!("{path}/send"), Some(json!({})))
            }
            QueueChange::Save {
                prompt,
                expected_version,
                edit_id,
            } => (
                Method::PATCH,
                path,
                Some(
                    json!({"prompt": prompt, "expectedVersion": expected_version, "editId": edit_id}),
                ),
            ),
        };
        let answer = http::request(
            &self.client,
            &self.auth,
            method,
            &path,
            body.as_ref(),
            Some(key),
            Some(&link.fingerprint),
        )
        .await;
        let error = match answer {
            Ok(answer) => {
                self.settle(&link, "queue", key, &answer)?;
                return Ok(answer["sent"] == true);
            }
            Err(error) => error,
        };
        let refused = definite_rejection(&error) && !known_to_the_cloud(&error);
        self.store.cloud_command_result(key, None, refused)?;
        if refused {
            return Err(error);
        }
        let asked = self.find(&link, "queue", key).await;
        if let Ok(Some(answer)) = asked {
            return Ok(answer["sent"] == true);
        }
        Err(QueueProblem::unclear(format!("{error:#}"), key, asked.is_ok()).into())
    }
    /// The answer that the cloud gave to this key, if it has it. Nothing is sent.
    async fn find(&self, link: &Link, kind: &str, key: &str) -> Result<Option<Value>> {
        let path = format!("/v1/operations/{}", http::segment(key));
        match self.read(&path, Some(&link.fingerprint)).await {
            Ok(value) => {
                let answer = value
                    .get("result")
                    .context("Cloud operation reconciliation omitted result")?;
                self.settle(link, kind, key, answer)?;
                Ok(Some(answer.clone()))
            }
            Err(error) if http::has_status(&error, 404) => Ok(None),
            Err(error) => Err(error),
        }
    }
    /// The cloud took it. That the app can't use the rest of the answer doesn't change that.
    fn settle(&self, link: &Link, kind: &str, key: &str, answer: &Value) -> Result<()> {
        self.store.cloud_command_result(key, Some(answer), false)?;
        if self.accept(link, kind, key, answer).is_err() {
            log::warn!("The cloud's answer about a waiting message could not be read; its task is read again");
        }
        Ok(())
    }

    /// While somebody edits a message, it and those behind it are not sent. The only write without a key: the same
    /// `edit_id` counts once. An error is a `QueueProblem`.
    pub async fn queue_editing(
        &self,
        session_id: &str,
        item_id: &str,
        edit_id: &str,
        expected_version: Option<i64>,
        done: bool,
    ) -> Result<()> {
        let result = async {
            let link = self.session_link(session_id)?;
            let path = format!("{}/editing", item_path(&link, item_id)?);
            let body = if done {
                json!({"editId": edit_id, "done": true})
            } else {
                json!({"editId": edit_id, "expectedVersion": expected_version})
            };
            http::request(
                &self.client,
                &self.auth,
                Method::POST,
                &path,
                Some(&body),
                None,
                Some(&link.fingerprint),
            )
            .await
        }
        .await;
        let Err(error) = result else { return Ok(()) };
        self.if_switched_off(session_id, &error).await;
        if http::refusal(&error).is_some_and(|r| r.code.contains("queue_item")) {
            let _ = self.queue_refresh(session_id).await;
        }
        Err(QueueProblem::of(&error).into())
    }
    /// Whether the cloud has the message with this key. An error: it can't say.
    pub async fn queue_lookup(&self, session_id: &str, key: &str) -> Result<bool> {
        let link = self.session_link(session_id)?;
        let mine = self.store.cloud_entry(key)?;
        if let Some(entry) = &mine {
            ensure!(
                entry.workspace_id == link.workspace_id,
                "This message is not in this chat any more."
            );
        }
        let found = match mine {
            Some(entry) if entry.state == "accepted" => true,
            Some(entry) => self.find(&link, &entry.kind, key).await?.is_some(),
            None => false,
        };
        if found {
            let _ = self.queue_refresh(session_id).await;
        }
        Ok(found)
    }
    /// Reads the cloud's list again.
    pub async fn queue_refresh(&self, session_id: &str) -> Result<()> {
        self.sync_once(&self.session_link(session_id)?, true).await
    }
    /// The user took a message without a clear answer out of the chat, or back into the text box.
    pub fn queue_forget(&self, session_id: &str, key: &str) -> Result<()> {
        let link = self.session_link(session_id)?;
        self.store.cloud_forget_message(&link.workspace_id, key)
    }
}
fn item_path(link: &Link, item_id: &str) -> Result<String> {
    let task = link.task_id.as_deref().context("Cloud task not started")?;
    Ok(format!(
        "/v1/tasks/{}/queue/{}",
        http::segment(task),
        http::segment(item_id)
    ))
}
