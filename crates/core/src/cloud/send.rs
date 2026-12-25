//! A message to a cloud task, from Send to the cloud's answer. The UI names it with a key, which
//! is its Idempotency-Key each time it is tried, so the cloud takes it at most once.
use super::{cache::Prompt, definite_rejection, http, images, Cloud};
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
    Refused { message: String },
    /// It may have arrived: only the cloud can say, asked by the key `operation`.
    Unclear {
        message: String,
        operation: String,
        /// The cloud was asked and doesn't have it. The request can still be on its way.
        missing: bool,
    },
}
impl std::fmt::Display for Unsent {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let (Self::Refused { message } | Self::Unclear { message, .. }) = self;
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
    /// The cloud has it.
    Found,
    /// Nobody can say. The message itself, for a chat that doesn't show it any more.
    Unsure { text: String, images: Vec<String> },
}

enum Sent {
    Accepted,
    Unclear { message: String, missing: bool },
}

/// The cloud has a request under this key already, and doesn't say what came of it.
fn known_to_the_cloud(error: &anyhow::Error) -> bool {
    let text = error.to_string();
    ["idempotency_conflict", "operation_uncertain"]
        .iter()
        .any(|code| text.contains(&format!("Phantom {code} (HTTP ")))
}

impl Cloud {
    pub async fn prompt(
        self: &Arc<Self>,
        session_id: &str,
        text: String,
        images: Vec<String>,
    ) -> Result<()> {
        self.send(session_id, text, images, None).await
    }
    /// Sends a message, or tries it again under the same key (`operation`). An error is an `Unsent`.
    pub async fn send(
        self: &Arc<Self>,
        session_id: &str,
        text: String,
        images: Vec<String>,
        operation: Option<String>,
    ) -> Result<()> {
        let key = operation.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let sent = {
            let lock = self.lock(session_id);
            let _guard = lock.lock().await;
            self.submit(session_id, &key, text, &images).await
        };
        let unsent = match sent {
            Ok(Sent::Accepted) => {
                // Acceptance is durable even if the optional event reader disconnects.
                // Reporting a send failure here would invite a duplicate user submission.
                if self.connect(session_id).await.is_err() {
                    self.set_connection(session_id, false);
                    self.emit_account();
                }
                return Ok(());
            }
            Ok(Sent::Unclear { message, missing }) => Unsent::Unclear {
                message,
                operation: key,
                missing,
            },
            // This app's own trouble says nothing about an earlier try.
            // Without the record of it nobody knows, either.
            Err(error) if self.unclear(&key).unwrap_or(true) => Unsent::Unclear {
                message: format!("{error:#}"),
                operation: key,
                missing: false,
            },
            Err(error) => Unsent::Refused {
                message: format!("{error:#}"),
            },
        };
        if matches!(unsent, Unsent::Unclear { .. }) {
            self.show_unclear(session_id);
        }
        Err(unsent.into())
    }
    async fn submit(
        self: &Arc<Self>,
        session_id: &str,
        key: &str,
        text: String,
        images: &[String],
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
        }
        let again = earlier.filter(|p| p.state != "rejected");
        let workspace = self.store.workspace(&link.workspace_id)?;
        ensure!(
            workspace.status != "archived",
            "Restore the cloud workspace before replying"
        );
        if again.is_some() {
            self.emit_lookup(session_id, key, link.cursor, Lookup::Checking);
        }
        self.reconcile_commands(&link).await?;
        if again.is_some() && !self.unclear(key)? {
            return Ok(Sent::Accepted);
        }
        let link = self.session_link(session_id)?;
        self.ensure_recovery_writes_allowed(&link)?;
        // The turn of an unclear message may still be admitted.
        let held = again.is_some() && self.permits.lock().contains_key(session_id);
        let permit = if held {
            None
        } else {
            Some(
                self.admissions
                    .admit(&self.store, session_id, &workspace.repo_id)?,
            )
        };
        let (kind, request) = match again {
            // The first request can still arrive: this one is the same, byte for byte.
            Some(Prompt { kind, request, .. }) => (kind, self.restore_images(request).await?),
            None => {
                let (kind, request) = self.new_prompt(&link, session_id, &text, images).await?;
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
                self.permits.lock().remove(session_id);
                return Err(error);
            }
            self.emit_lookup(session_id, key, link.cursor, Lookup::Checking);
            let asked = self.reconcile_commands(&link).await.is_ok();
            if self.unclear(key)? {
                return Ok(Sent::Unclear {
                    message: format!("{error:#}"),
                    missing: asked,
                });
            }
        }
        self.acknowledge_recovery_send(&link);
        Ok(Sent::Accepted)
    }
    /// The user gives up a message that can't be sent again.
    pub async fn give_up(self: &Arc<Self>, _: &str, _: &str) -> Result<Option<Vec<String>>> {
        anyhow::bail!("There is no way to do this yet")
    }
    /// The request for a message that goes out for the first time.
    async fn new_prompt(
        &self,
        link: &super::Link,
        session_id: &str,
        text: &str,
        images: &[String],
    ) -> Result<(&'static str, Value)> {
        let session = self.store.session(session_id)?;
        let caps = self.capabilities().await?;
        let agent = caps["agents"]
            .as_array()
            .and_then(|a| a.iter().find(|a| a["family"] == session.agent_id))
            .context("Agent not offered by this cloud service")?;
        ensure!(
            agent["available"] == true,
            "This agent is unavailable in cloud; no provider credential was substituted"
        );
        if let Some(model) = &session.model {
            ensure!(
                agent["models"]
                    .as_array()
                    .is_some_and(|ms| ms.iter().any(|m| m.as_str() == Some(model))),
                "Selected model is not advertised for this cloud agent"
            );
        }
        let prepared = self.prepare_images(link, &caps, agent, images).await?;
        if link.task_id.is_some() {
            let mut body = json!({"prompt":text});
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
        Ok(("create", body))
    }
    /// Whether nobody knows what came of the message with this key.
    fn unclear(&self, key: &str) -> Result<bool> {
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
            self.emit_lookup(session, key, seen, Lookup::Found);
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
