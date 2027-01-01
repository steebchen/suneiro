//! A pull request from a cloud task, step by step (`lib/publishRun.ts` runs it; the web's half is in
//! `phantomTransport.ts`). A step is sent once. Without a clear answer the cloud is asked for it under its own key,
//! until it has it or it can't arrive any more. Until then the ledger knows that a pull request may be on its way
//! and into which branch, also after a restart: `kind` is `publish`, and no title, description or file is in it.
use super::{
    cache::Link,
    http,
    send::ARRIVES_WITHIN_MS,
    workspace::{accepted_command, Operation},
    Cloud,
};
use crate::{
    events::Event,
    store::{now, Store},
};
use anyhow::{ensure, Context, Result};
use reqwest::Method;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};

const KIND: &str = "publish";
const PREFIX: &str = "suneiro/task-";

/// The only branch of a task that is ever sent to GitHub.
pub(super) fn branch(task_id: &str) -> String {
    format!("{PREFIX}{task_id}")
}
/// A cloud task's own branch, by its old or its new name. No pull request goes into one.
pub(super) fn is_task_branch(name: &str) -> bool {
    name.starts_with(PREFIX) || name.starts_with("phantom/task-")
}
/// Whether the cloud offers a pull request for this task. One that names another branch doesn't.
pub(super) fn offered(task: &Value, task_id: &str) -> bool {
    task["publish"]["available"] == true && task["publish"]["branch"] == branch(task_id)
}
/// What the task says of its pull request, and when its machine ends. The app checks it (`publishOffer`).
/// `cloudTask` in `phantomEvents.ts`.
pub(super) fn task_event(session_id: &str, task: &Value) -> Event {
    let publish = &task["publish"];
    let status = task["status"].as_str().unwrap_or("interrupted");
    Event::CloudTask {
        session_id: session_id.into(),
        task_id: task["id"].as_str().unwrap_or("").into(),
        repository_id: task["source"]["repositoryId"].as_str().unwrap_or("").into(),
        additional: task["additionalSources"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|source| {
                let mut value = json!({"repositoryId":source["repositoryId"].as_str()?});
                if let Some(path) = source["path"].as_str() {
                    value["path"] = json!(path);
                }
                if source["publish"]["reason"] == "access_ended" {
                    value["lost"] = json!(true);
                }
                Some(value)
            })
            .collect(),
        publish: match (publish["branch"].as_str(), publish["available"].as_bool()) {
            (Some(branch), Some(available)) => {
                let mut value = json!({"branch":branch,"available":available});
                if let Some(reason) = publish["reason"].as_str() {
                    value["reason"] = json!(reason);
                }
                Some(value)
            }
            _ => None,
        },
        execution_expires_at: task["executionExpiresAt"].as_i64().filter(|at| *at > 0),
        ended: has_ended(task, status),
        machine_size: task["machineSize"]
            .as_str()
            .filter(|size| !size.is_empty())
            .map(str::to_owned),
        asks: task["turns"]
            .as_array()
            .and_then(|turns| turns.last())
            .filter(|turn| turn["asks"] == true)
            .and_then(|turn| turn["id"].as_str())
            .map(str::to_owned),
    }
}
/// Nothing runs in this task any more. `hasEnded` in `taskFailure.ts`.
fn has_ended(task: &Value, status: &str) -> bool {
    if let (Some(pause), true) = (super::pause::state(task), status != "archived") {
        return pause == "files_gone";
    }
    status != "archived"
        && (matches!(status, "failed" | "interrupted" | "expired")
            || task["availabilityReason"]
                .as_str()
                .is_some_and(|r| !r.is_empty()))
}
/// Between two looks at the same thing: longer each time.
fn pause(tried: u32) -> Duration {
    Duration::from_millis(if cfg!(test) {
        5
    } else {
        (250 * u64::from(tried + 1)).min(5_000)
    })
}

/// The last step this Mac asked for in a task.
struct Asked {
    key: String,
    step: String,
    base: String,
    state: String,
    at: i64,
}
impl Store {
    fn cloud_asked(&self, workspace_id: &str) -> Result<Option<Asked>> {
        let row = self.conn.lock().query_row("SELECT id,request,state,created_at FROM cloud_commands WHERE workspace_id=?1 AND kind=?2 AND state<>'rejected' ORDER BY created_at DESC,rowid DESC LIMIT 1", params![workspace_id, KIND], |r| Ok((r.get(0)?,r.get::<_, String>(1)?,r.get(2)?,r.get(3)?))).optional()?;
        row.map(|(key, request, state, at)| {
            let request: Value = serde_json::from_str(&request)?;
            let text = |name: &str| request[name].as_str().unwrap_or("").to_owned();
            Ok(Asked {
                key,
                step: text("operation"),
                base: text("base"),
                state,
                at,
            })
        })
        .transpose()
    }
    /// It never got there: of a pull request, what was sent before it stays.
    fn cloud_never_arrived(&self, key: &str, step: &str) -> Result<()> {
        let conn = self.conn.lock();
        if step == "pr" {
            conn.execute("UPDATE cloud_commands SET state='accepted',request='{\"operation\":\"push\"}' WHERE id=?1", [key])?;
        } else {
            conn.execute(
                "UPDATE cloud_commands SET state='rejected' WHERE id=?1",
                [key],
            )?;
        }
        Ok(())
    }
}

impl Cloud {
    /// One step (`commit`, `push` or `pr`) under the app's own key. What became of it: `PublishOutcome` in `api.ts`.
    pub async fn publish_step(
        self: &Arc<Self>,
        workspace_id: &str,
        input: Value,
        key: &str,
    ) -> Result<Value> {
        uuid::Uuid::parse_str(key).context("Invalid operation key")?;
        let mut prepared = self.prepare_workspace(workspace_id, input).await?;
        ensure!(
            matches!(
                prepared.operation,
                Operation::Commit | Operation::Push | Operation::Pr
            ),
            "Not a step of a pull request"
        );
        if prepared.operation != Operation::Commit {
            let task = prepared.link.task_id.as_deref().unwrap_or("");
            // The cloud fills in the branch. One that would take another name than this never gets a request.
            ensure!(
                offered(&prepared.link.projection["task"], task),
                "Suneiro Cloud doesn't offer a pull request for this task"
            );
            if let Some(body) = prepared.body.as_object_mut() {
                body.remove("branch");
            }
        }
        let link = &prepared.link;
        let task = link.task_id.as_deref().context("Cloud task not created")?;
        let step = prepared.body["operation"].as_str().unwrap_or("").to_owned();
        let mut asked = json!({ "operation": step });
        if prepared.operation == Operation::Pr {
            asked["base"] = prepared.body["base"].clone();
        }
        let sent = {
            // Not beside a read of the same task, but after it.
            let lock = self.lock(&prepared.session);
            let _guard = lock.lock().await;
            self.start_watcher(
                &prepared.session,
                self.reader_epoch.load(std::sync::atomic::Ordering::SeqCst),
            );
            self.store
                .cloud_command_as(key, workspace_id, KIND, &asked)?;
            http::request(
                &self.client,
                &self.auth,
                Method::POST,
                &format!("/v1/tasks/{}/workspace", http::segment(task)),
                Some(&prepared.body),
                Some(key),
                Some(&link.fingerprint),
            )
            .await
        };
        let accepted = match sent {
            Ok(value) => Some(value),
            Err(error)
                if http::definite_rejection(&error) && !super::send::known_to_the_cloud(&error) =>
            {
                self.store.cloud_command_result(key, None, true)?;
                return Ok(outcome("refused", http::code(&error).as_deref()));
            }
            Err(_) => {
                self.store.cloud_command_result(key, None, false)?;
                self.sent_with(link, key).await?
            }
        };
        let Some(accepted) = accepted else {
            self.store.cloud_never_arrived(key, &step)?;
            return Ok(outcome("missing", None));
        };
        self.store
            .cloud_command_result(key, Some(&accepted), false)?;
        let command_id = accepted_command(&accepted, link)?;
        let command = self.watched(link, &command_id).await?;
        // The chat has its events before this answer.
        let _ = self.sync_once(link, false).await;
        let Some(command) = command else {
            return Ok(outcome("lost", None));
        };
        if command["status"] == "interrupted" {
            return Ok(outcome("interrupted", None));
        }
        match self.workspace_result(&prepared, &command) {
            Ok(result)
                if prepared.operation != Operation::Commit && result["branch"] != branch(task) =>
            {
                Ok(outcome("failed", None))
            }
            Ok(result) => Ok(json!({"outcome":"done","result":result})),
            Err(_) => Ok(outcome(
                "failed",
                command["result"]["error"]["code"].as_str(),
            )),
        }
    }
    /// What the cloud made of the request with this key, however long that takes. None: it never got there, and can't any more.
    async fn sent_with(&self, link: &Link, key: &str) -> Result<Option<Value>> {
        for tried in 0.. {
            let late = self
                .store
                .cloud_asked(&link.workspace_id)?
                .is_none_or(|asked| now().abs_diff(asked.at) >= ARRIVES_WITHIN_MS);
            match self.lookup(link, key).await {
                Ok(Some(result)) => return Ok(Some(result)),
                Ok(None) if late => return Ok(None),
                _ => {}
            }
            self.still_here(link)?;
            tokio::time::sleep(pause(tried)).await;
        }
        unreachable!()
    }
    /// None: the cloud doesn't have it, which is no proof that it never will.
    async fn lookup(&self, link: &Link, key: &str) -> Result<Option<Value>> {
        let path = format!("/v1/operations/{}", http::segment(key));
        match self.read(&path, Some(&link.fingerprint)).await {
            Ok(value) => Ok(Some(
                value
                    .get("result")
                    .context("Cloud operation reconciliation omitted result")?
                    .clone(),
            )),
            Err(error) if http::has_status(&error, 404) => Ok(None),
            Err(error) => Err(error),
        }
    }
    /// Signed out, or the chat is gone: nothing of it goes on as another account.
    fn still_here(&self, link: &Link) -> Result<()> {
        ensure!(
            self.auth.fingerprint()? == link.fingerprint
                && self.store.cloud_link(&link.workspace_id)?.task_id == link.task_id,
            "You signed out, or this chat is gone"
        );
        Ok(())
    }
    /// A command until it has ended, however often a look at it fails. None: the task is over, or the cloud doesn't have it any more.
    async fn watched(&self, link: &Link, command_id: &str) -> Result<Option<Value>> {
        for tried in 0.. {
            let task = self.store.cloud_link(&link.workspace_id)?.projection["task"].take();
            let over = task["status"].as_str().is_some_and(|s| has_ended(&task, s));
            match self.command(&link.workspace_id, command_id).await {
                Ok(command) if command["kind"] != "workspace" => return Ok(None),
                Ok(command)
                    if matches!(
                        command["status"].as_str(),
                        Some("completed" | "interrupted")
                    ) =>
                {
                    return Ok(Some(command))
                }
                Err(error)
                    if [404, 410]
                        .iter()
                        .any(|status| http::has_status(&error, *status)) =>
                {
                    return Ok(None)
                }
                _ => {}
            }
            self.still_here(link)?;
            // Looked at once more since: a machine that is gone finishes nothing.
            if over {
                return Ok(None);
            }
            tokio::time::sleep(pause(tried)).await;
        }
        unreachable!()
    }
    /// The task's events, read to their end, and whether a request of this Mac can still arrive (`PublishCheck` in `api.ts`).
    pub async fn publish_check(self: &Arc<Self>, workspace_id: &str) -> Result<Value> {
        let link = self.owned_workspace(workspace_id)?;
        if link.task_id.is_none() {
            return Ok(json!({"events":[]}));
        }
        let mut answer = json!({});
        let mut asked = self.store.cloud_asked(workspace_id)?;
        if let Some(unclear) = asked
            .as_ref()
            .filter(|a| a.step == "pr" && matches!(a.state.as_str(), "pending" | "uncertain"))
        {
            if let Some(result) = self.lookup(&link, &unclear.key).await? {
                self.store
                    .cloud_command_result(&unclear.key, Some(&result), false)?;
            } else if now().abs_diff(unclear.at) < ARRIVES_WITHIN_MS {
                answer["waiting"] = json!({"base":unclear.base});
            } else {
                self.store.cloud_never_arrived(&unclear.key, "pr")?;
            }
            asked = self.store.cloud_asked(workspace_id)?;
        }
        self.sync_once(&link, false).await?;
        if let Some(asked) = asked.filter(|a| matches!(a.step.as_str(), "commit" | "push")) {
            answer["step"] = json!(asked.step);
        }
        let session = link.session_id.as_deref().unwrap_or("");
        let events: Vec<Value> = self
            .events(session)?
            .into_iter()
            .filter(|e| matches!(e["type"].as_str(), Some("workspaceCommand" | "turnEnd")))
            .collect();
        answer["events"] = json!(events);
        Ok(answer)
    }
    /// What the cloud was asked with one command, and how that ended (`PublishCommand` in `api.ts`). `wait`: once it has.
    pub async fn publish_command(
        self: &Arc<Self>,
        workspace_id: &str,
        command_id: &str,
        wait: bool,
    ) -> Result<Value> {
        let command = if wait {
            let link = self.owned_workspace(workspace_id)?;
            let command = self.watched(&link, command_id).await?;
            let _ = self.sync_once(&link, false).await;
            command
        } else {
            Some(self.command(workspace_id, command_id).await?)
        };
        let Some(command) = command else {
            return Ok(json!({"status":"lost"}));
        };
        // Whatever else the cloud calls it, it hasn't ended.
        let ended = ["completed", "interrupted"]
            .into_iter()
            .find(|status| command["status"] == *status);
        let mut answer = json!({"status":ended.unwrap_or("running")});
        for name in [
            "base",
            "title",
            "body",
            "expectedRevision",
            "expectedContentHash",
        ] {
            if let Some(text) = command["payload"][name].as_str() {
                answer[name] = json!(text);
            }
        }
        if let Some(at) = command["createdAt"].as_str() {
            answer["createdAt"] = json!(at);
        }
        if let Some(code) = command["result"]["error"]["code"].as_str() {
            answer["code"] = json!(code);
        }
        Ok(answer)
    }
}
fn outcome(kind: &str, code: Option<&str>) -> Value {
    let mut value = json!({ "outcome": kind });
    if let Some(code) = code {
        value["code"] = json!(code);
    }
    value
}
