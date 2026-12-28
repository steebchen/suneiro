//! A message to a cloud task, from Send to the cloud's answer. The UI names it with a key, which
//! is its Idempotency-Key each time it is tried, so the cloud takes it at most once.
use super::{cache::Prompt, definite_rejection, http, images, pause, queue, Cloud};
use crate::Event;
use anyhow::{ensure, Context, Result};
use reqwest::Method;
use serde::Serialize;
use serde_json::{json, Value};
use std::sync::{atomic::Ordering, Arc};

/// Why a message to a cloud task doesn't count as sent. Without this error it was accepted.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "outcome", rename_all = "camelCase")]
pub enum Unsent {
    /// The cloud didn't take it, or it never left this app.
    Refused {
        message: String,
        /// About the messages that wait in the cloud (`queue_full`, `queue_unavailable`), and any reason why a paused
        /// task doesn't go on, with its details.
        #[serde(skip_serializing_if = "Option::is_none")]
        code: Option<String>,
        #[serde(skip_serializing_if = "Value::is_null")]
        details: Value,
    },
    /// It may have arrived: only the cloud can say, asked by the key `operation`.
    Unclear {
        message: String,
        operation: String,
        /// The cloud was asked and doesn't have it. The request can still be on its way.
        missing: bool,
        /// It can't be sent again: an image was changed or deleted since. The user can give it up (`give_up`).
        #[serde(rename = "imageLost", skip_serializing_if = "std::ops::Not::not")]
        image_lost: bool,
    },
}
impl Unsent {
    fn refused(message: String) -> Self {
        Self::Refused {
            message,
            code: None,
            details: Value::Null,
        }
    }
}
impl std::fmt::Display for Unsent {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let (Self::Refused { message, .. } | Self::Unclear { message, .. }) = self;
        f.write_str(message)
    }
}
impl std::error::Error for Unsent {}

/// What is known about a message that got no clear answer.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum Lookup {
    /// The cloud is being asked for it.
    Checking,
    /// The cloud doesn't have it (yet).
    Missing,
    /// The cloud has it. `queued`: in its list of messages that wait, so the chat doesn't have it yet.
    Found {
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        queued: bool,
    },
    /// Nobody can say. The message itself, for a chat that doesn't show it any more.
    Unsure { text: String, images: Vec<String> },
}

/// What kind of message it is.
#[derive(Clone, Copy)]
pub(super) struct How {
    /// The user sent it while the agent worked (`queue_message`).
    pub when_busy: Option<&'static str>,
    /// The user goes on with a paused task (`pause.rs`).
    pub goes_on: bool,
}
pub(super) enum Sent {
    Accepted,
    /// It did not go out: a message that the user had given up arrived after all.
    Earlier,
    Unclear {
        message: String,
        missing: bool,
        image_lost: bool,
    },
}
pub(super) const EARLIER: &str = "Your earlier message had reached Suneiro Cloud after all, so this one was not sent. Send it if you still need it.";
/// How long after it was sent a request can still reach the cloud: this app ends it after 30 seconds, and the web gives it
/// another minute (`ARRIVES_WITHIN_MS` in `sentDraft.ts`).
pub(super) const ARRIVES_WITHIN_MS: u64 = 90_000;

/// The cloud has a request under this key already, and doesn't say what came of it.
pub(super) fn known_to_the_cloud(error: &anyhow::Error) -> bool {
    ["idempotency_conflict", "operation_uncertain"]
        .iter()
        .any(|code| http::refused_with(error, code))
}

impl Cloud {
    pub async fn prompt(
        self: &Arc<Self>,
        session_id: &str,
        text: String,
        images: Vec<String>,
    ) -> Result<()> {
        self.send(session_id, text, images, None).await.map(drop)
    }
    /// Sends a message, or tries it again under the same key (`operation`). An error is an `Unsent`.
    /// Returns whether it waits in the cloud's list, because another device was first with a turn.
    pub async fn send(
        self: &Arc<Self>,
        session_id: &str,
        text: String,
        images: Vec<String>,
        operation: Option<String>,
    ) -> Result<bool> {
        self.send_as(session_id, text, images, operation, false)
            .await
    }
    /// The user's message that goes on with a paused task. It goes out only if the task still is.
    pub async fn continue_task(
        self: &Arc<Self>,
        session_id: &str,
        text: String,
        images: Vec<String>,
        operation: Option<String>,
    ) -> Result<bool> {
        self.send_as(session_id, text, images, operation, true)
            .await
    }
    async fn send_as(
        self: &Arc<Self>,
        session_id: &str,
        text: String,
        images: Vec<String>,
        operation: Option<String>,
        goes_on: bool,
    ) -> Result<bool> {
        let how = How {
            when_busy: None,
            goes_on,
        };
        let key = operation.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let stops = self.stops(session_id);
        let sent = {
            let lock = self.lock(session_id);
            let _guard = lock.lock().await;
            self.submit(session_id, &key, text, &images, how, stops)
                .await
        };
        if matches!(sent, Ok(Sent::Accepted | Sent::Unclear { .. })) {
            self.stop_again(session_id, stops).await;
        }
        let unsent = match sent {
            Ok(Sent::Accepted) => {
                // Acceptance is durable even if the optional event reader disconnects.
                // Reporting a send failure here would invite a duplicate user submission.
                if self.connect(session_id).await.is_err() {
                    self.set_connection(session_id, false);
                    self.emit_account();
                }
                return self.store.cloud_was_queued(&key);
            }
            Ok(Sent::Earlier) => {
                let _ = self.connect(session_id).await;
                Unsent::refused(EARLIER.into())
            }
            Ok(Sent::Unclear {
                message,
                missing,
                image_lost,
            }) => Unsent::Unclear {
                message,
                operation: key,
                missing,
                image_lost,
            },
            // This app's own trouble says nothing about an earlier try.
            // Without the record of it nobody knows, either.
            Err(error) if self.unclear(&key).unwrap_or(true) => Unsent::Unclear {
                message: format!("{error:#}"),
                operation: key,
                missing: false,
                image_lost: false,
            },
            Err(error) => {
                self.if_switched_off(session_id, &error).await;
                if goes_on {
                    // Perhaps it goes on already, stops again, or is over: the app says why by what the task is now.
                    let _ = self.queue_refresh(session_id).await;
                }
                let about = http::refusal(&error)
                    .filter(|r| goes_on || r.code == "task_paused" || r.code.starts_with("queue_"));
                Unsent::Refused {
                    message: format!("{error:#}"),
                    code: about.map(|r| r.code.clone()),
                    details: about.map_or(Value::Null, |r| r.details.clone()),
                }
            }
        };
        if matches!(unsent, Unsent::Unclear { .. }) {
            self.show_unclear(session_id);
        }
        Err(unsent.into())
    }
    /// `stops`: how often the user had pressed Stop when they sent it.
    pub(super) async fn submit(
        self: &Arc<Self>,
        session_id: &str,
        key: &str,
        text: String,
        images: &[String],
        How { when_busy, goes_on }: How,
        stops: u64,
    ) -> Result<Sent> {
        ensure!(
            uuid::Uuid::parse_str(key).is_ok(),
            "Invalid key for a cloud message"
        );
        ensure!(
            (!text.trim().is_empty() || !images.is_empty()) && text.len() <= 100000,
            "Cloud prompt requires text or explicit images and at most 100000 text bytes"
        );
        let link = self.session_link(session_id)?;
        let earlier = self.store.cloud_prompt(key)?;
        if let Some(earlier) = &earlier {
            let sent = &earlier.request;
            let attached = [&sent["attachments"], &sent["attachmentIds"]]
                .iter()
                .find_map(|a| a.as_array())
                .map_or(0, Vec::len);
            ensure!(
                earlier.workspace_id == link.workspace_id
                    && sent["prompt"] == text.as_str()
                    && attached == images.len(),
                "This key belongs to another message; nothing was sent"
            );
            if earlier.state == "accepted" {
                return Ok(Sent::Accepted);
            }
            ensure!(
                earlier.state != "given_up",
                "This message was given up; nothing was sent"
            );
        }
        let again = earlier.filter(|p| p.state != "rejected");
        let workspace = self.store.workspace(&link.workspace_id)?;
        ensure!(
            workspace.status != "archived",
            "Restore this task before replying"
        );
        if again.is_some() {
            self.emit_lookup(session_id, key, link.cursor, Lookup::Checking);
        }
        self.reconcile_commands(&link).await?;
        if again.is_some() && !self.unclear(key)? {
            return Ok(Sent::Accepted);
        }
        if again.is_none() && self.find_given_up(&link).await? {
            return Ok(Sent::Earlier);
        }
        let link = self.session_link(session_id)?;
        self.ensure_recovery_writes_allowed(&link)?;
        // In a paused task it would wait behind the message that goes on with the task, and be a second paid turn.
        let waiting = when_busy.is_some()
            || again
                .as_ref()
                .is_some_and(|p| !p.request["whenBusy"].is_null());
        let paused = pause::is_paused(&link.projection["task"]);
        // Only the user's own Continue goes on with it. What the app sends by itself, or what was sent before the chat knew
        // of the pause, doesn't.
        if paused && (waiting || !goes_on) {
            return Err(queue::paused());
        }
        if goes_on && !images.is_empty() {
            return Err(http::Refusal::own(
                "images_paused",
                "Images can't be sent while the task is paused",
            ));
        }
        // Said before its images go up.
        if when_busy.is_some()
            && again.is_none()
            && self.store.cloud_unconfirmed(&link.workspace_id)?
        {
            return Err(http::Refusal::own(
                "earlier_unconfirmed",
                "First try the message above again.",
            ));
        }
        // The first request can still arrive: this one is the same, byte for byte.
        let again = match again {
            Some(Prompt { kind, request, .. }) => match self.restore_images(request).await {
                Ok(request) => Some((kind, request)),
                Err(error) => {
                    return Ok(Sent::Unclear {
                        message: format!("{error:#}"),
                        missing: true,
                        image_lost: true,
                    })
                }
            },
            None => None,
        };
        // The turn of an unclear message may still be admitted.
        let held = (again.is_some() || when_busy.is_some())
            && self.permits.lock().contains_key(session_id);
        let permit = if held {
            None
        } else {
            Some(
                self.admissions
                    .admit(&self.store, session_id, &workspace.repo_id)?,
            )
        };
        let admitted = permit.is_some();
        let (kind, request) = match again {
            Some(again) => {
                if goes_on {
                    self.still_paused(&link).await?;
                }
                self.not_stopped(session_id, stops)?;
                self.store.cloud_sent_again(key)?;
                again
            }
            None => {
                let how = How { when_busy, goes_on };
                let (kind, request) = self
                    .new_prompt(&link, session_id, &text, images, how)
                    .await?;
                if goes_on {
                    self.still_paused(&link).await?;
                }
                self.not_stopped(session_id, stops)?;
                self.store.cloud_command_as(
                    key,
                    &link.workspace_id,
                    kind,
                    &images::durable_prompt(&request)?,
                )?;
                (kind.to_owned(), request)
            }
        };
        let path = if kind == "create" {
            "/v1/tasks".into()
        } else {
            let task = link.task_id.as_deref().context("Cloud task not started")?;
            format!("/v1/tasks/{}/messages", http::segment(task))
        };
        if let Some(permit) = permit {
            self.permits.lock().insert(session_id.to_owned(), permit);
        }
        self.start_watcher(session_id, self.reader_epoch.load(Ordering::SeqCst));
        let answer = http::request(
            &self.client,
            &self.auth,
            Method::POST,
            &path,
            Some(&request),
            Some(key),
            Some(&link.fingerprint),
        )
        .await
        .and_then(|value| self.accept(&link, &kind, key, &value));
        if let Err(error) = answer {
            let refused = definite_rejection(&error) && !known_to_the_cloud(&error);
            self.store.cloud_command_result(key, None, refused)?;
            // The reader can have learned meanwhile that an earlier try arrived.
            let accepted = self
                .store
                .cloud_prompt(key)?
                .is_some_and(|p| p.state == "accepted");
            if refused && !accepted {
                // The turn that it was to wait for runs on.
                if when_busy.is_none() || admitted {
                    self.permits.lock().remove(session_id);
                }
                return Err(error);
            }
            self.emit_lookup(session_id, key, link.cursor, Lookup::Checking);
            let asked = self.reconcile_commands(&link).await.is_ok();
            if self.unclear(key)? {
                // The cloud itself broke off, doesn't have the message, and the task is still paused: then it was refused,
                // and the next one has a key of its own.
                if goes_on
                    && asked
                    && http::refused_with(&error, "operation_uncertain")
                    && self.still_paused(&link).await.is_ok()
                {
                    self.store.cloud_command_result(key, None, true)?;
                    self.permits.lock().remove(session_id);
                    return Err(http::Refusal::own(
                        "continue_unconfirmed",
                        "Suneiro Cloud doesn't have this message",
                    ));
                }
                return Ok(Sent::Unclear {
                    message: format!("{error:#}"),
                    missing: asked,
                    image_lost: false,
                });
            }
        }
        self.acknowledge_recovery_send(&link);
        Ok(Sent::Accepted)
    }
    /// The user gives up a message that can't be sent again, because an image of it was changed or deleted. Only when the
    /// cloud was asked and doesn't have it, and its request can't be on its way any more. Returns the paths of the images
    /// that are still as they were, or `None` if the cloud has the message. The errors are for the user.
    pub async fn give_up(
        self: &Arc<Self>,
        session_id: &str,
        key: &str,
    ) -> Result<Option<Vec<String>>> {
        const NO_ANSWER: &str = "Suneiro Cloud can't be reached, so nobody can say whether it has this message. Check your internet connection, then try again.";
        let lock = self.lock(session_id);
        let _guard = lock.lock().await;
        let link = self.session_link(session_id)?;
        let message = || -> Result<Prompt> {
            self.store
                .cloud_prompt(key)?
                .filter(|p| p.workspace_id == link.workspace_id)
                .context("This message is not in this chat any more.")
        };
        if message()?.state == "uncertain" {
            let asked = self.reconcile_commands(&link).await;
            asked.map_err(|_| anyhow::anyhow!(NO_ANSWER))?;
        }
        let Prompt {
            state,
            request,
            sent_at,
            ..
        } = message()?;
        match state.as_str() {
            "accepted" => return Ok(None),
            "given_up" => return Ok(Some(self.intact_images(&request).await)),
            _ => {}
        }
        // Without the repository the cloud knows none of its messages.
        let caps = self.capabilities().await;
        let caps = caps.map_err(|_| anyhow::anyhow!(NO_ANSWER))?;
        ensure!(
            caps["repositories"]
                .as_array()
                .is_some_and(|all| all.iter().any(|r| r["id"] == link.repository_id)),
            "Your account no longer has access to this task's repository, so Suneiro Cloud can't say whether it has this message. Connect the repository again, then try again."
        );
        ensure!(
            self.restore_images(request.clone()).await.is_err(),
            "The images of this message are as you sent them. Choose Try again to send it."
        );
        // A changed clock doesn't make it longer.
        ensure!(
            crate::store::now().abs_diff(sent_at) >= ARRIVES_WITHIN_MS,
            "This message may still be on its way to Suneiro Cloud. Wait a minute, then try again."
        );
        self.store.cloud_give_up(key)?;
        self.permits.lock().remove(session_id);
        Ok(Some(self.intact_images(&request).await))
    }
    /// Asks for messages that the user gave up, while the chat has no task. Whether one has arrived after all: it is in the chat then.
    pub(super) async fn find_given_up(&self, link: &super::Link) -> Result<bool> {
        for key in self.store.cloud_given_up(&link.workspace_id)? {
            let path = format!("/v1/operations/{}", http::segment(&key));
            match self.read(&path, Some(&link.fingerprint)).await {
                Ok(answer) => {
                    let result = &answer["result"];
                    if self
                        .store
                        .cloud_take_late(&link.workspace_id, &key, result)?
                    {
                        self.accepted_snapshot(&link.workspace_id, result)?;
                        return Ok(true);
                    }
                }
                Err(error) if http::has_status(&error, 404) => {}
                Err(error) => return Err(error),
            }
        }
        Ok(false)
    }
    /// The request for a message that goes out for the first time.
    async fn new_prompt(
        &self,
        link: &super::Link,
        session_id: &str,
        text: &str,
        images: &[String],
        How { when_busy, goes_on }: How,
    ) -> Result<(&'static str, Value)> {
        let session = self.store.session(session_id)?;
        let caps = self.capabilities().await?;
        let agent = caps["agents"]
            .as_array()
            .and_then(|a| a.iter().find(|a| a["family"] == session.agent_id))
            .context("Agent not offered by this cloud service")?;
        if agent["available"] != true {
            return Err(http::Refusal::own(
                "provider_unavailable",
                "This agent is unavailable in cloud; no provider credential was substituted",
            ));
        }
        if let Some(model) = &session.model {
            let offered = agent["models"]
                .as_array()
                .is_some_and(|ms| ms.iter().any(|m| m.as_str() == Some(model)));
            if !offered {
                return Err(http::Refusal::own(
                    "unsupported_model",
                    "Selected model is not advertised for this cloud agent",
                ));
            }
        }
        let prepared = self.prepare_images(link, &caps, agent, images).await?;
        if link.task_id.is_some() {
            let mut body = json!({"prompt":text});
            // Another device can be first with a turn: then it waits, instead of being refused. Never in a paused task: of
            // two devices' messages the second would wait, and be a second paid turn.
            if self.queue_on() && !goes_on {
                body["whenBusy"] = json!(when_busy.unwrap_or("queue"));
            } else if when_busy.is_some() {
                return Err(queue::unavailable());
            }
            if !prepared.is_empty() {
                body["attachmentIds"] = json!(self.upload_images(link, &prepared).await?);
            }
            return Ok(("message", body));
        }
        let plan = self
            .store
            .setting(&format!("cloud_plan:{session_id}"))?
            .as_deref()
            == Some("true");
        let mut agent = json!({"family":session.agent_id,"plan":plan});
        if let Some(model) = session.model {
            agent["model"] = json!(model);
        }
        if let Some(effort) = session.effort {
            agent["effort"] = json!(effort);
        }
        let mut body = json!({"source":{"repositoryId":link.repository_id,"revision":link.revision},"agent":agent,"prompt":text});
        if !prepared.is_empty() {
            body["attachments"] = json!(prepared);
        }
        let (parent, snapshot) = self.store.cloud_source_ids(&link.workspace_id)?;
        if let Some(parent) = parent {
            body["parentTaskId"] = json!(parent);
        }
        if let Some(snapshot) = snapshot {
            body["sourceSnapshotId"] = json!(snapshot);
        }
        if let Some(size) = self.picked_machine(session_id, &caps)? {
            body["machineSize"] = json!(size);
        }
        Ok(("create", body))
    }
    /// Whether nobody knows what came of the message with this key.
    pub(super) fn unclear(&self, key: &str) -> Result<bool> {
        Ok(self
            .store
            .cloud_prompt(key)?
            .is_some_and(|p| matches!(p.state.as_str(), "pending" | "uncertain")))
    }
    /// The cloud says that it has a command: the answer to it, or what it did with its key.
    pub(super) fn accept(
        &self,
        link: &super::Link,
        kind: &str,
        key: &str,
        answer: &Value,
    ) -> Result<()> {
        let message = matches!(kind, "create" | "message");
        let task = answer["task"]["id"].as_str();
        ensure!(
            !message || task.is_some(),
            "Cloud acceptance omitted task ID; reconnect to reconcile"
        );
        if let Some(task) = task {
            self.store.cloud_bind(&link.workspace_id, task)?;
        }
        self.accepted_snapshot(&link.workspace_id, answer)?;
        self.store.cloud_command_result(key, Some(answer), false)?;
        if let (true, Some(session)) = (message, link.session_id.as_deref()) {
            let seen = self
                .store
                .cloud_seen_before(&link.workspace_id, message_turn(answer))?;
            let queued = answer["queuedId"].is_string();
            self.emit_lookup(session, key, seen, Lookup::Found { queued });
        }
        if let (true, Some(session)) = (answer["queuedId"].is_string(), link.session_id.as_deref())
        {
            self.emit_queue(session, true)?;
        }
        Ok(())
    }
    /// Shows a message without a clear answer in its chat, which may have been closed since.
    /// Best effort: neither reading the task nor the message's own outcome depends on it.
    pub(super) fn show_unclear(&self, session_id: &str) {
        let _ = self.try_show_unclear(session_id);
    }
    fn try_show_unclear(&self, session_id: &str) -> Result<()> {
        let link = self.session_link(session_id)?;
        let Some((key, request)) = self.store.cloud_unclear_prompt(&link.workspace_id)? else {
            return Ok(());
        };
        let dir = self.attachment_dir.lock().clone().unwrap_or_default();
        let images = self
            .store
            .cloud_image_names(&link.workspace_id, &request)?
            .iter()
            .map(|name| dir.join(name).to_string_lossy().into_owned())
            .collect();
        let text = request["prompt"].as_str().unwrap_or("").to_owned();
        self.emit_lookup(
            session_id,
            &key,
            link.cursor,
            Lookup::Unsure { text, images },
        );
        Ok(())
    }
    /// `seen`: the last event that can't be this message.
    pub(super) fn emit_lookup(&self, session_id: &str, key: &str, seen: u64, lookup: Lookup) {
        self.emitter.emit_remote(Event::MessageLookup {
            session_id: session_id.into(),
            operation: key.into(),
            seen,
            lookup,
        });
    }
}
/// The turn that a message began, as its answer names it.
fn message_turn(answer: &Value) -> Option<&str> {
    let command = answer["commandId"].as_str()?;
    answer["task"]["turns"]
        .as_array()?
        .iter()
        .find(|turn| turn["commandId"] == command)?["id"]
        .as_str()
}
