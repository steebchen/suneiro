//! Revision-bound Phantom workspace operations. Mutations are submitted once;
//! command observation can stop without cancelling or replaying remote work.
use super::{cache::Link, http, publish, safe_relative_path, valid_sha, Cloud};
use anyhow::{bail, ensure, Context, Result};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum Operation {
    Checkpoint,
    RestoreCheckpoint,
    RevertFile,
    Commit,
    FileDiff,
    List,
    Read,
    Review,
    SourceSnapshot,
    Push,
    Pr,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    operation: Operation,
    /// In a task with several repositories: the one it is about.
    #[serde(skip_serializing_if = "Option::is_none")]
    repository_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    checkpoint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    expected_revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    expected_content_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    confirm: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    base: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    body: Option<String>,
}
/// The repositories of a task after its first one, as the cloud last said.
fn added_repositories(link: &Link) -> Vec<&str> {
    link.projection["task"]["additionalSources"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|source| source["repositoryId"].as_str())
        .collect()
}
/// A workspace command that may be sent: checked against what the cloud allows and offers.
pub(super) struct Prepared {
    pub link: Link,
    pub session: String,
    pub operation: Operation,
    pub body: Value,
    max_result_bytes: usize,
}
impl Cloud {
    pub(super) fn owned_workspace(&self, workspace_id: &str) -> Result<Link> {
        let link = self.store.cloud_link(workspace_id)?;
        let session = link
            .session_id
            .as_deref()
            .context("Cloud task has no primary chat")?;
        self.session_link(session)
    }
    pub(super) async fn require_feature(
        &self,
        link: &Link,
        feature: &str,
        scope: Option<&str>,
    ) -> Result<Value> {
        let caps = self
            .read("/v1/capabilities", Some(&link.fingerprint))
            .await?;
        ensure!(
            caps["features"][feature].as_bool() == Some(true),
            "Cloud feature {feature} is not advertised; no local fallback was used"
        );
        if let Some(scope) = scope {
            ensure!(
                caps["auth"]["capabilities"]
                    .as_array()
                    .is_some_and(|list| list.iter().any(|s| s == scope)),
                "Cloud account lacks {scope} permission"
            );
        }
        Ok(caps)
    }
    pub async fn command(&self, workspace_id: &str, command_id: &str) -> Result<Value> {
        uuid::Uuid::parse_str(command_id).context("Invalid cloud command ID")?;
        let link = self.owned_workspace(workspace_id)?;
        let task = link
            .task_id
            .as_deref()
            .context("Cloud task has not started")?;
        let value = self
            .read(
                &format!(
                    "/v1/tasks/{}/commands/{}",
                    http::segment(task),
                    http::segment(command_id)
                ),
                Some(&link.fingerprint),
            )
            .await?;
        ensure!(
            value["command"]["id"].as_str() == Some(command_id),
            "Cloud command response identity mismatch"
        );
        ensure!(
            value["command"]["taskId"]
                .as_str()
                .is_none_or(|id| id == task),
            "Cloud command task mismatch"
        );
        Ok(value["command"].clone())
    }
    pub(super) async fn prepare_workspace(
        &self,
        workspace_id: &str,
        input: Value,
    ) -> Result<Prepared> {
        let mut request: Request =
            serde_json::from_value(input).context("Invalid cloud task operation")?;
        let link = self.owned_workspace(workspace_id)?;
        // The cloud takes no command for a task with several repositories that doesn't say which one.
        let several = added_repositories(&link);
        let repository = request
            .repository_id
            .take()
            .unwrap_or_else(|| link.repository_id.clone());
        ensure!(
            repository == link.repository_id || several.contains(&repository.as_str()),
            "This repository is not in the task"
        );
        ensure!(
            repository == link.repository_id
                || !matches!(request.operation, Operation::Push | Operation::Pr),
            "Pull requests from here are only for the task's first repository"
        );
        if !several.is_empty() {
            request.repository_id = Some(repository);
        }
        let mutation = !matches!(
            request.operation,
            Operation::FileDiff | Operation::List | Operation::Read | Operation::Review
        );
        let publish = matches!(request.operation, Operation::Push | Operation::Pr);
        let caps = self
            .require_feature(
                &link,
                "workspaceCommands",
                if publish {
                    Some("git:publish")
                } else if mutation {
                    Some("workspace:write")
                } else {
                    None
                },
            )
            .await?;
        let max_result_bytes = match caps.pointer("/limits/maxWorkspaceResultBytes") {
            Some(value) => value
                .as_u64()
                .filter(|n| *n > 0)
                .map(|n| n.min(1_000_000) as usize)
                .context("Cloud task result budget is invalid")?,
            None => 1_000_000,
        };
        match request.operation {
            Operation::SourceSnapshot => ensure!(
                caps["features"]["sourceSnapshots"] == true,
                "Cloud source snapshots are not advertised"
            ),
            Operation::Review => ensure!(
                caps["features"]["workspaceReview"] == true,
                "Atomic cloud review is not advertised"
            ),
            Operation::Checkpoint => ensure!(
                caps["features"]["checkpoints"] == true,
                "Cloud checkpoints are not advertised"
            ),
            Operation::RestoreCheckpoint => ensure!(
                caps["features"]["checkpointRestore"] == true,
                "Cloud checkpoint restore is not advertised"
            ),
            Operation::Push | Operation::Pr => {
                let repository = caps["repositories"]
                    .as_array()
                    .and_then(|repos| repos.iter().find(|repo| repo["id"] == link.repository_id))
                    .context("Repository is not authorized for publishing")?;
                ensure!(repository["permissions"].as_array().is_some_and(|permissions|permissions.iter().any(|p|p=="read") && permissions.iter().any(|p|p=="publish")),"This repository has no explicit signed publish permission; read consent does not authorize publishing");
                ensure!(
                    caps["features"]["gitPublish"] == true,
                    "Cloud publishing is not advertised"
                );
                ensure!(
                    caps["auth"]["capabilities"]
                        .as_array()
                        .is_some_and(|s| s.iter().any(|s| s == "git:publish")),
                    "Cloud account lacks git:publish permission"
                );
            }
            _ => {}
        }
        if let Some(path) = &request.path {
            ensure!(
                safe_relative_path(path),
                "Cloud task path must be repository-relative"
            );
        }
        if let Some(sha) = &request.checkpoint {
            ensure!(
                valid_sha(sha),
                "Cloud checkpoint must be its immutable manifest SHA"
            );
        }
        if let Some(message) = &request.message {
            ensure!(
                !message.trim().is_empty() && message.len() <= 10000,
                "Cloud operation message must contain 1–10000 bytes"
            );
        }
        ensure!(
            request.max_bytes.is_none_or(|n| n > 0 && n <= 1024 * 1024),
            "Cloud read size exceeds safe limit"
        );
        if matches!(
            request.operation,
            Operation::RestoreCheckpoint
                | Operation::RevertFile
                | Operation::Commit
                | Operation::SourceSnapshot
                | Operation::Push
                | Operation::Pr
        ) {
            ensure!(
                request.expected_revision.as_deref().is_some_and(valid_sha),
                "Cloud mutation requires an authoritative expected revision"
            );
            ensure!(
                request
                    .expected_content_hash
                    .as_deref()
                    .is_some_and(valid_hash),
                "Cloud mutation requires an authoritative expected content hash"
            );
            ensure!(
                request.confirm == Some(true),
                "Cloud mutation requires explicit confirmation"
            );
        }
        if publish {
            // Installation tokens are repository-scoped, not branch-scoped: the only
            // branch a cloud task may push is its own server-generated task branch. Without
            // one in the request the server fills it in; each takes only the name it makes itself.
            let task = link
                .task_id
                .as_deref()
                .context("Cloud task has not started; nothing to publish")?;
            let own = task_publish_branches(task);
            ensure!(
                request
                    .branch
                    .as_deref()
                    .is_none_or(|branch| own.iter().any(|name| name == branch)),
                "Cloud publishing only pushes this task's own branch, never a default or chosen branch"
            );
            if request.operation == Operation::Pr {
                ensure!(
                    // Nor another task's.
                    !request.base.as_deref().is_some_and(publish::is_task_branch),
                    "Cloud PR base must differ from the task branch"
                );
                ensure!(
                    request.base.as_deref().is_some_and(valid_branch)
                        && request
                            .title
                            .as_deref()
                            .is_some_and(|s| !s.trim().is_empty() && s.encode_utf16().count() <= 200),
                    "Cloud PR requires an explicit base branch and title"
                );
            }
            ensure!(
                request
                    .body
                    .as_ref()
                    .is_none_or(|s| s.encode_utf16().count() <= 65_536 && !s.contains('\0')),
                "Cloud PR body exceeds safe limit"
            );
        } else {
            ensure!(
                request.branch.is_none()
                    && request.base.is_none()
                    && request.title.is_none()
                    && request.body.is_none(),
                "Publish parameters are not valid for this cloud operation"
            );
        }
        let session = link
            .session_id
            .clone()
            .context("Cloud task has no primary chat")?;
        Ok(Prepared {
            body: serde_json::to_value(&request)?,
            operation: request.operation,
            link,
            session,
            max_result_bytes,
        })
    }
    pub async fn workspace_operation(
        self: &Arc<Self>,
        workspace_id: &str,
        input: Value,
    ) -> Result<Value> {
        let prepared = self.prepare_workspace(workspace_id, input).await?;
        let lock = self.lock(&prepared.session);
        let guard = lock
            .try_lock()
            .context("Cloud session has a control request in progress")?;
        self.start_watcher(
            &prepared.session,
            self.reader_epoch.load(std::sync::atomic::Ordering::SeqCst),
        );
        let accepted = self
            .mutate(
                &prepared.link,
                "workspace",
                "workspace",
                Method::POST,
                prepared.body.clone(),
            )
            .await?;
        let command_id = accepted_command(&accepted, &prepared.link)?;
        drop(guard);
        loop {
            let command=self.command(workspace_id,&command_id).await.with_context(||format!("Cloud task command {command_id} is durably accepted; observation failed, no mutation was replayed"))?;
            ensure!(
                command["kind"] == "workspace",
                "Cloud command is not a workspace operation"
            );
            match command["status"].as_str() {
                Some("completed") => return self.workspace_result(&prepared, &command),
                Some("interrupted") => bail!(
                    "Cloud task command {command_id} was interrupted; it was not replayed"
                ),
                Some("accepted" | "dispatched") => {
                    tokio::time::sleep(Duration::from_millis(250)).await
                }
                _ => bail!("Cloud task command {command_id} returned invalid status"),
            }
        }
    }
    /// The result of a command that has ended, or why there is none.
    pub(super) fn workspace_result(&self, prepared: &Prepared, command: &Value) -> Result<Value> {
        let Prepared {
            link,
            operation,
            max_result_bytes,
            ..
        } = prepared;
        let command_id = command["id"].as_str().unwrap_or("");
        let error = &command["result"]["error"];
        let result = &command["result"]["result"];
        let opened = *operation == Operation::Pr
            && result["url"].as_str().is_some_and(|url| {
                result["number"]
                    .as_u64()
                    .is_some_and(|number| valid_pr_url(url, &link.remote_url, Some(number)))
            });
        // Its work is done, and only the clean-up after it isn't confirmed.
        let done = opened
            || (*operation == Operation::Push
                && error["code"] == "publish_revocation_pending"
                && result.is_object());
        if error["code"] == "workspace_result_too_large" {
            bail!("Cloud task command {command_id} exceeded the inline result budget; no content was truncated and no fallback or replay was attempted");
        }
        ensure!(
            !error.is_object() || done,
            "Cloud task command {command_id} failed; reconnect to inspect its committed result"
        );
        let result = result
            .as_object()
            .context("Cloud task result is unavailable")?;
        ensure!(serde_json::to_vec(result)?.len()<=*max_result_bytes,"Cloud task command {command_id} exceeded the serialized UTF-8 result budget; no content was truncated and no fallback or replay was attempted");
        ensure!(
            result.get("operation") == Some(&serde_json::to_value(operation)?),
            "Cloud task result operation mismatch"
        );
        if matches!(operation, Operation::Push | Operation::Pr) {
            ensure!(
                result
                    .get("branch")
                    .and_then(Value::as_str)
                    .zip(link.task_id.as_deref())
                    .is_some_and(|(branch, task)| task_publish_branches(task)
                        .iter()
                        .any(|own| own == branch))
                    && result
                        .get("revision")
                        .and_then(Value::as_str)
                        .is_some_and(valid_sha),
                "Cloud publish result is not bound to the requested branch/revision"
            );
            ensure!(
                opened || *operation != Operation::Pr,
                "Cloud PR result URL is not bound to this repository"
            );
        }
        let result = Value::Object(result.clone());
        let asked = &prepared.body["repositoryId"];
        ensure!(
            asked.is_null() || command["payload"]["repositoryId"] == *asked,
            "Cloud task result is about another repository"
        );
        // What is kept is the first repository's.
        if asked.is_null() || *asked == link.repository_id {
            self.store
                .cache_cloud_workspace_result(&link.workspace_id, &result)?;
        }
        Ok(result)
    }
    pub async fn checkpoint(self: &Arc<Self>, workspace_id: &str) -> Result<Value> {
        let result = self
            .workspace_operation(workspace_id, json!({"operation":"checkpoint"}))
            .await?;
        let checkpoint = &result["checkpoint"];
        ensure!(
            checkpoint["version"] == 1 && checkpoint["sha"].as_str().is_some_and(valid_sha),
            "Cloud checkpoint manifest is invalid"
        );
        Ok(checkpoint.clone())
    }
    pub async fn checkpoints(&self, workspace_id: &str) -> Result<Value> {
        let link = self.owned_workspace(workspace_id)?;
        self.require_feature(&link, "checkpoints", None).await?;
        let task = link
            .task_id
            .as_deref()
            .context("Cloud task has not started")?;
        self.read(
            &format!("/v1/tasks/{}/checkpoints", http::segment(task)),
            Some(&link.fingerprint),
        )
        .await
    }
    /// `repository_id`: one of the task's added repositories; without it, its first one.
    pub async fn workspace_state(
        self: &Arc<Self>,
        workspace_id: &str,
        repository_id: Option<&str>,
    ) -> Result<Value> {
        let mut request = json!({"operation":"review"});
        if let Some(id) = repository_id {
            request["repositoryId"] = json!(id);
        }
        let result = self.workspace_operation(workspace_id, request).await?;
        ensure!(
            result["revision"].as_str().is_some_and(valid_sha)
                && result["contentHash"].as_str().is_some_and(valid_hash)
                && result["diff"].is_string()
                && result["files"].is_array(),
            "Cloud task review omitted bound content or tokens"
        );
        Ok(result)
    }
    pub async fn restore_checkpoint(
        &self,
        _workspace_id: &str,
        _checkpoint: &str,
    ) -> Result<String> {
        bail!("Cloud restore requires the revision/content hash from the reviewed cloud task; use the guarded cloud operation");
    }
    pub async fn revert_file(&self, _workspace_id: &str, _path: &str) -> Result<()> {
        bail!("Cloud revert requires the revision/content hash from the reviewed cloud task; use the guarded cloud operation");
    }
    pub async fn commit(&self, _workspace_id: &str, _message: &str) -> Result<String> {
        bail!("Cloud commit requires the revision/content hash from the reviewed cloud task; use the guarded cloud operation");
    }
    pub async fn restore_checkpoint_at(
        self: &Arc<Self>,
        workspace_id: &str,
        checkpoint: &str,
        revision: &str,
        hash: &str,
    ) -> Result<String> {
        ensure!(
            valid_sha(checkpoint),
            "Cloud checkpoint must be an immutable manifest SHA"
        );
        let known = self.checkpoints(workspace_id).await?;
        ensure!(
            known["checkpoints"].as_array().is_some_and(|list| list
                .iter()
                .any(|manifest| manifest["sha"] == checkpoint && manifest["version"] == 1)),
            "Cloud checkpoint is not in this task's immutable checkpoint manifest"
        );
        let result=self.workspace_operation(workspace_id,json!({"operation":"restore_checkpoint","checkpoint":checkpoint,"expectedRevision":revision,"expectedContentHash":hash,"confirm":true})).await?;
        result["undoCheckpoint"]["sha"]
            .as_str()
            .filter(|s| valid_sha(s))
            .map(str::to_owned)
            .context("Cloud restore completed without a verified undo checkpoint")
    }
    pub async fn revert_file_at(
        self: &Arc<Self>,
        workspace_id: &str,
        path: &str,
        revision: &str,
        hash: &str,
    ) -> Result<()> {
        ensure!(
            safe_relative_path(path),
            "Cloud file path must be repository-relative"
        );
        self.workspace_operation(workspace_id,json!({"operation":"revert_file","path":path,"expectedRevision":revision,"expectedContentHash":hash,"confirm":true})).await?;
        Ok(())
    }
    pub async fn commit_at(
        self: &Arc<Self>,
        workspace_id: &str,
        message: &str,
        revision: &str,
        hash: &str,
    ) -> Result<String> {
        ensure!(
            !message.trim().is_empty() && message.len() <= 10000,
            "Cloud commit message is required"
        );
        let result=self.workspace_operation(workspace_id,json!({"operation":"commit","message":message,"expectedRevision":revision,"expectedContentHash":hash,"confirm":true})).await?;
        result["commit"]
            .as_str()
            .filter(|s| valid_sha(s))
            .map(str::to_owned)
            .context("Cloud commit result omitted committed SHA")
    }
    pub async fn read_file(self: &Arc<Self>, workspace_id: &str, path: &str) -> Result<String> {
        ensure!(
            safe_relative_path(path),
            "Cloud file path must be repository-relative"
        );
        let result = self
            .workspace_operation(
                workspace_id,
                json!({"operation":"read","path":path,"maxBytes":1048576}),
            )
            .await?;
        result["content"]
            .as_str()
            .map(str::to_owned)
            .context("Cloud file result omitted content")
    }
}
fn valid_pr_url(value: &str, repository: &str, number: Option<u64>) -> bool {
    let Ok(url) = reqwest::Url::parse(value) else {
        return false;
    };
    if url.scheme() != "https"
        || url.host_str() != Some("github.com")
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return false;
    }
    let Some(expected) = repository.strip_prefix("github.com/") else {
        return false;
    };
    let parts: Vec<_> = url.path().trim_start_matches('/').split('/').collect();
    parts.len() == 4
        && format!("{}/{}", parts[0], parts[1]).eq_ignore_ascii_case(expected)
        && parts[2] == "pull"
        && parts[3]
            .parse::<u64>()
            .is_ok_and(|n| n > 0 && number.is_none_or(|expected| expected == n))
}
/// The ID of the command that the cloud took for this chat's task.
pub(super) fn accepted_command(accepted: &Value, link: &Link) -> Result<String> {
    let command_id=accepted["commandId"].as_str().context("Cloud task acknowledgement omitted command ID; reconnect to reconcile, do not replay")?.to_owned();
    uuid::Uuid::parse_str(&command_id).context("Invalid accepted cloud command ID")?;
    ensure!(
        accepted["task"]["id"].as_str() == link.task_id.as_deref(),
        "Cloud task acknowledgement task mismatch"
    );
    Ok(command_id)
}
/// The names that the one branch a task may push can have, by the server's version. Only to check what is
/// asked for and what comes back: never send one of them unasked. Mirrored in `lib/web/cloudOps.ts`.
fn task_publish_branches(task_id: &str) -> [String; 2] {
    [
        format!("phantom/task-{task_id}"),
        format!("suneiro/task-{task_id}"),
    ]
}
pub(super) fn valid_branch(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 250
        && !value.starts_with('-')
        && !value.starts_with('/')
        && !value.ends_with('/')
        && !value.ends_with('.')
        && !value.ends_with(".lock")
        && !value.contains("..")
        && !value.contains("@{")
        && !value.contains("//")
        && !value.chars().any(|c| {
            c.is_control()
                || c.is_whitespace()
                || matches!(c, '~' | '^' | ':' | '?' | '*' | '[' | '\\')
        })
}
fn valid_hash(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}
