//! Explicit recovery of the same cloud conversation. Observation never provisions
//! resources or replays a prompt. HTTP receipt keys remain native and durable.
use super::{cache::Link, http, valid_sha, Cloud};
use anyhow::{ensure, Context, Result};
use reqwest::Method;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::{atomic::Ordering, Arc};

const MAX_SAFE: u64 = 9_007_199_254_740_991;
const OBSERVATION_FAILED: &str = "Recovery status is not confirmed. No recovery request or prompt was replayed; check status again.";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CloudRecoveryBackup {
    pub version: u8,
    pub generation: String,
    pub captured_seq: u64,
    pub published_seq: u64,
    pub revision: String,
    pub content_hash: String,
    pub created_at: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CloudRecoveryRequest {
    pub generation: String,
    pub expected_last_seq: u64,
    pub expected_revision: String,
    pub expected_content_hash: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CloudRecoveryConfirmation {
    pub preview_id: String,
    pub task_id: String,
    pub conversation_id: String,
    pub source_revision: String,
    pub execution_expires_at: Option<i64>,
    pub request: CloudRecoveryRequest,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudRecoveryPreview {
    #[serde(default)]
    pub preview_id: String,
    pub last_seq: u64,
    pub backups: Vec<CloudRecoveryBackup>,
    pub available: bool,
    pub reason: Option<String>,
    pub task_id: String,
    pub conversation_id: String,
    pub source_revision: String,
    pub execution_expires_at: Option<i64>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CloudRecoveryStatus {
    Idle,
    Unconfirmed,
    Stopping,
    Reserved,
    Restored,
    Uncertain,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudRecoveryState {
    pub task_id: String,
    pub conversation_id: String,
    pub source_revision: String,
    pub execution_expires_at: Option<i64>,
    pub operation_id: Option<String>,
    pub generation: Option<String>,
    pub expected_last_seq: Option<u64>,
    pub status: CloudRecoveryStatus,
    pub attempt_id: Option<String>,
    pub epoch: Option<u64>,
    pub requires_explicit_send: bool,
    pub reason: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PreviewResponse {
    last_seq: u64,
    backups: Vec<CloudRecoveryBackup>,
    available: bool,
    #[serde(default)]
    reason: Option<String>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Receipt {
    status: CloudRecoveryStatus,
    conversation_id: String,
    #[serde(default)]
    attempt_id: Option<String>,
    #[serde(default)]
    epoch: Option<u64>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecoveryContext {
    operation_id: String,
    fingerprint: String,
    task_id: String,
    conversation_id: String,
    repository_id: String,
    source_revision: String,
    execution_expires_at: Option<i64>,
    base_epoch: u64,
    request: CloudRecoveryRequest,
}
#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RecoveryCache {
    preview: Option<CloudRecoveryPreview>,
    preview_binding: Option<PreviewBinding>,
    state: Option<CloudRecoveryState>,
    acknowledged_operation_id: Option<String>,
    backups: Vec<CloudRecoveryBackup>,
    observed_restored: Option<RestoredEvent>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PreviewBinding {
    fingerprint: String,
    workspace_id: String,
    session_id: Option<String>,
    repository_id: String,
    epoch: u64,
    attempt_id: Option<String>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RestoredEvent {
    generation: String,
    attempt_id: String,
    epoch: u64,
    conversation_id: String,
}
struct Record {
    key: String,
    context: RecoveryContext,
    state: String,
    receipt: Option<Receipt>,
}
struct Identity {
    task_id: String,
    conversation_id: String,
    source_revision: String,
    deadline: Option<i64>,
    epoch: u64,
    attempt_id: Option<String>,
    last_seq: u64,
    pending: bool,
    reason: Option<String>,
    snapshot: Value,
}

impl Cloud {
    pub async fn recovery_preview(&self, workspace_id: &str) -> Result<CloudRecoveryPreview> {
        let link = self.owned_workspace(workspace_id)?;
        let session = link
            .session_id
            .as_deref()
            .context("Cloud task has no primary chat")?;
        let lock = self.lock(session);
        let _guard = lock
            .try_lock()
            .context("Cloud task has a control request in progress; preview was not replaced")?;
        let identity = self.recovery_identity(&link).await?;
        let caps = self
            .read("/v1/capabilities", Some(&link.fingerprint))
            .await?;
        let enabled = caps["features"]["recovery"] == true;
        let mut preview = if enabled {
            let response = self
                .recovery_json(Method::GET, &link, "recovery", None, None)
                .await?;
            let raw: PreviewResponse =
                serde_json::from_value(response).context("Invalid recovery preview")?;
            validate_preview(&raw)?;
            CloudRecoveryPreview {
                preview_id: uuid::Uuid::new_v4().to_string(),
                last_seq: raw.last_seq,
                backups: raw.backups,
                available: raw.available,
                reason: raw.reason,
                task_id: identity.task_id.clone(),
                conversation_id: identity.conversation_id.clone(),
                source_revision: identity.source_revision.clone(),
                execution_expires_at: identity.deadline,
            }
        } else {
            CloudRecoveryPreview {
                preview_id: uuid::Uuid::new_v4().to_string(),
                last_seq: identity.last_seq,
                backups: Vec::new(),
                available: false,
                reason: Some(
                    "This cloud service does not advertise verified same-conversation recovery."
                        .into(),
                ),
                task_id: identity.task_id.clone(),
                conversation_id: identity.conversation_id.clone(),
                source_revision: identity.source_revision.clone(),
                execution_expires_at: identity.deadline,
            }
        };
        if !has_scope(&caps, "tasks:write") {
            preview.available = false;
            preview.reason = Some(
                "This cloud account cannot request recovery (tasks:write is required).".into(),
            );
        }
        if identity.pending {
            preview.available = false;
            preview.reason=Some("Resolve the outstanding question or permission request before recovery; nothing was answered automatically.".into());
        }
        if identity.deadline.is_none()
            || matches!(
                identity.reason.as_deref(),
                Some("execution_allocation_ending" | "execution_allocation_expired")
            )
        {
            preview.available = false;
            preview.reason=Some("The original execution allocation is unavailable; recovery cannot renew it. Saved history remains available.".into());
        }
        self.recovery_account(&link)?;
        self.update_recovery_cache(workspace_id, |cache| {
            cache.preview = Some(preview.clone());
            cache.preview_binding = Some(PreviewBinding {
                fingerprint: link.fingerprint.clone(),
                workspace_id: link.workspace_id.clone(),
                session_id: link.session_id.clone(),
                repository_id: link.repository_id.clone(),
                epoch: identity.epoch,
                attempt_id: identity.attempt_id.clone(),
            });
            Ok(())
        })?;
        Ok(preview)
    }

    pub async fn request_recovery(
        self: &Arc<Self>,
        workspace_id: &str,
        confirmation: CloudRecoveryConfirmation,
    ) -> Result<CloudRecoveryState> {
        let request = &confirmation.request;
        validate_request(request)?;
        let link = self.owned_workspace(workspace_id)?;
        let session = link
            .session_id
            .as_deref()
            .context("Cloud task has no primary chat")?;
        let lock = self.lock(session);
        let _guard = lock
            .try_lock()
            .context("Cloud task has a control request in progress; recovery was not queued")?;
        let cache = self.recovery_cache(workspace_id)?;
        validate_confirmation(&confirmation, &cache, &link)?;
        if let Some(record) = self.latest_recovery(workspace_id)? {
            if active_record(&record.state) {
                return self.observe_recovery_operation(&link, &record.key).await;
            }
        }
        let preview = cache.preview.as_ref().context(
            "Inspect and confirm a recovery preview before requesting resource recovery",
        )?;
        ensure!(
            preview.available,
            "Recovery is unavailable; inspect its current preview before confirming"
        );

        let caps = self
            .read("/v1/capabilities", Some(&link.fingerprint))
            .await?;
        ensure!(
            caps["features"]["recovery"] == true && has_scope(&caps, "tasks:write"),
            "Verified cloud recovery is not enabled or authorized; no resource was provisioned"
        );
        let current = self.recovery_identity(&link).await?;
        let binding = cache
            .preview_binding
            .as_ref()
            .context("Recovery preview has no native binding")?;
        ensure!(
            current.epoch == binding.epoch && current.attempt_id == binding.attempt_id,
            "Cloud recovery execution identity changed; inspect and confirm again"
        );
        ensure!(current.task_id == confirmation.task_id && current.conversation_id==confirmation.conversation_id && current.source_revision==confirmation.source_revision && current.deadline==confirmation.execution_expires_at,"Cloud recovery identity, source or absolute allocation changed; no replacement conversation was created");
        ensure!(
            current.last_seq == request.expected_last_seq,
            "Recovery preview is stale; inspect and confirm its new sequence explicitly"
        );
        ensure!(
            !current.pending,
            "Outstanding questions and permissions cannot be invalidated by recovery"
        );
        ensure!(
            current.deadline.is_some()
                && !matches!(
                    current.reason.as_deref(),
                    Some("execution_allocation_ending" | "execution_allocation_expired")
                ),
            "Recovery cannot renew or replace an unavailable execution allocation"
        );
        self.recovery_account(&link)?;
        let context = RecoveryContext {
            operation_id: uuid::Uuid::new_v4().to_string(),
            fingerprint: link.fingerprint.clone(),
            task_id: current.task_id,
            conversation_id: current.conversation_id,
            repository_id: link.repository_id.clone(),
            source_revision: link.revision.clone(),
            execution_expires_at: current.deadline,
            base_epoch: current.epoch,
            request: request.clone(),
        };
        let key = format!("recovery_{}", uuid::Uuid::new_v4());
        self.insert_recovery(&link, &key, &context, &confirmation)?;
        self.emit_recovery_state(&link, true)?;
        self.start_watcher(session, self.reader_epoch.load(Ordering::SeqCst));
        let body = serde_json::to_value(&context.request)?;
        let response = self
            .recovery_json(
                Method::POST,
                &link,
                "recovery/resume",
                Some(&body),
                Some(&key),
            )
            .await;
        match response {
            Ok(value) => match self.accept_recovery_receipt(&link, &key, value).await {
                Ok(state) => Ok(state),
                Err(_) => {
                    self.recovery_observation_failed(&link, &key, OBSERVATION_FAILED)?;
                    self.emit_recovery_state(&link, false)?;
                    self.recovery_state(&link)
                }
            },
            Err(error) => {
                let rejected = super::definite_rejection(&error);
                let reason = if rejected {
                    "Recovery request was rejected. Inspect a fresh preview before explicitly confirming again; no prompt was sent."
                } else {
                    OBSERVATION_FAILED
                };
                self.store.conn.lock().execute(
                    "UPDATE cloud_commands SET state=?2 WHERE id=?1",
                    params![key, if rejected { "rejected" } else { "uncertain" }],
                )?;
                self.recovery_observation_failed(&link, &key, reason)?;
                self.emit_recovery_state(&link, false)?;
                self.recovery_state(&link)
            }
        }
    }

    pub async fn recovery_status(&self, workspace_id: &str) -> Result<CloudRecoveryState> {
        let link = self.owned_workspace(workspace_id)?;
        if let Some(record) = self.latest_recovery(workspace_id)? {
            if record.state != "rejected" {
                return self.observe_recovery_operation(&link, &record.key).await;
            }
        }
        let cache = self.recovery_cache(workspace_id)?;
        if cache.state.is_none()
            && cache.preview.is_none()
            && link.projection["task"]["conversationId"].is_null()
        {
            let current = self.recovery_identity(&link).await?;
            self.update_recovery_cache(workspace_id, |cache| {
                cache.state = Some(idle_state(&current));
                Ok(())
            })?;
        }
        let state = self.recovery_state(&link)?;
        self.emit_recovery_state(&link, true)?;
        Ok(state)
    }

    pub(super) async fn observe_recovery_operation(
        &self,
        link: &Link,
        key: &str,
    ) -> Result<CloudRecoveryState> {
        let record = self.recovery_record(link, key)?;
        if record.state == "rejected" {
            return self.recovery_state(link);
        }
        match self
            .recovery_json(Method::GET, link, "recovery/resume", None, Some(key))
            .await
        {
            Ok(value) => {
                if self
                    .accept_recovery_receipt(link, key, value)
                    .await
                    .is_err()
                {
                    self.recovery_observation_failed(link, key, OBSERVATION_FAILED)?;
                }
            }
            Err(_) => {
                self.recovery_observation_failed(link, key, OBSERVATION_FAILED)?;
            }
        }
        self.emit_recovery_state(link, false)?;
        self.recovery_state(link)
    }

    async fn accept_recovery_receipt(
        &self,
        link: &Link,
        key: &str,
        value: Value,
    ) -> Result<CloudRecoveryState> {
        let record = self.recovery_record(link, key)?;
        let mut receipt: Receipt =
            serde_json::from_value(value).context("Invalid recovery receipt")?;
        validate_receipt(&receipt, &record.context)?;
        if receipt.status == CloudRecoveryStatus::Restored {
            let snapshot = self.recovery_identity(link).await?;
            validate_identity(&snapshot, &record.context)?;
            ensure!(
                snapshot.epoch > record.context.base_epoch,
                "Recovery has not established a new fenced execution epoch"
            );
            if let Some(epoch) = receipt.epoch {
                ensure!(
                    epoch == snapshot.epoch,
                    "Recovery receipt epoch does not match the same task"
                );
            }
            if let Some(attempt) = &receipt.attempt_id {
                ensure!(
                    snapshot.attempt_id.as_deref() == Some(attempt.as_str()),
                    "Recovery attempt does not match the same task"
                );
            }
            receipt.epoch = Some(snapshot.epoch);
            receipt.attempt_id = snapshot.attempt_id;
            ensure!(
                receipt.attempt_id.is_some(),
                "Recovery has not confirmed its new execution attempt"
            );
            let previous = self.store.cloud_link(&link.workspace_id)?.projection;
            self.store
                .cloud_snapshot(&link.workspace_id, &snapshot.snapshot)?;
            if let Some(session) = &link.session_id {
                self.emit_snapshot(session, &snapshot.snapshot, &previous, true)?;
            }
        }
        self.recovery_account(link)?;
        self.store_recovery_receipt(link, key, &receipt)?;
        self.emit_recovery_state(link, false)?;
        self.recovery_state(link)
    }

    async fn recovery_json(
        &self,
        method: Method,
        link: &Link,
        suffix: &str,
        body: Option<&Value>,
        key: Option<&str>,
    ) -> Result<Value> {
        let task = link
            .task_id
            .as_deref()
            .context("An unstarted draft has no execution to recover")?;
        uuid::Uuid::parse_str(task).context("Invalid cloud recovery task ID")?;
        let response = http::response(
            &self.client,
            &self.auth,
            method.clone(),
            &format!("/v1/tasks/{}/{suffix}", http::segment(task)),
            body,
            key,
            Some(&link.fingerprint),
        )
        .await?;
        ensure!(
            method != Method::POST || response.status() == reqwest::StatusCode::ACCEPTED,
            "Recovery admission was not acknowledged as a durable 202 receipt"
        );
        let bytes = http::read_limited(response, 64 * 1024).await?;
        self.recovery_account(link)?;
        serde_json::from_slice(&bytes).context("Invalid cloud recovery JSON")
    }
    async fn recovery_identity(&self, link: &Link) -> Result<Identity> {
        let task = link
            .task_id
            .as_deref()
            .context("An unstarted draft has no execution to recover")?;
        uuid::Uuid::parse_str(task).context("Invalid cloud recovery task ID")?;
        let snapshot = self
            .read(
                &format!("/v1/tasks/{}", http::segment(task)),
                Some(&link.fingerprint),
            )
            .await?;
        self.recovery_account(link)?;
        identity(link, &snapshot)
    }
    fn recovery_account(&self, link: &Link) -> Result<()> {
        ensure!(
            self.auth.fingerprint()? == link.fingerprint,
            "Cloud recovery belongs to a different endpoint or account"
        );
        Ok(())
    }
    fn recovery_cache(&self, workspace: &str) -> Result<RecoveryCache> {
        let raw: String = self.store.conn.lock().query_row(
            "SELECT recovery_cache FROM cloud_links WHERE workspace_id=?1",
            [workspace],
            |r| r.get(0),
        )?;
        serde_json::from_str(&raw).context("Invalid saved recovery metadata")
    }
    fn update_recovery_cache(
        &self,
        workspace: &str,
        update: impl FnOnce(&mut RecoveryCache) -> Result<()>,
    ) -> Result<()> {
        let mut conn = self.store.conn.lock();
        let tx = conn.transaction()?;
        let mut cache = read_cache(&tx, workspace)?;
        update(&mut cache)?;
        write_cache(&tx, workspace, &cache)?;
        tx.commit()?;
        Ok(())
    }
    fn latest_recovery(&self, workspace: &str) -> Result<Option<Record>> {
        let conn = self.store.conn.lock();
        let row:Option<(String,String,String,Option<String>)>=conn.query_row("SELECT id,request,state,response FROM cloud_commands WHERE workspace_id=?1 AND kind='recovery' ORDER BY rowid DESC LIMIT 1",[workspace],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).optional()?;
        row.map(parse_record).transpose()
    }
    fn recovery_record(&self, link: &Link, key: &str) -> Result<Record> {
        let conn = self.store.conn.lock();
        let row=conn.query_row("SELECT id,request,state,response FROM cloud_commands WHERE id=?1 AND workspace_id=?2 AND kind='recovery'",params![key,link.workspace_id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)))?;
        let record = parse_record(row)?;
        ensure_context(&record.context, link)?;
        Ok(record)
    }
    fn insert_recovery(
        &self,
        link: &Link,
        key: &str,
        context: &RecoveryContext,
        confirmation: &CloudRecoveryConfirmation,
    ) -> Result<()> {
        let mut conn = self.store.conn.lock();
        let tx = conn.transaction()?;
        let active:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM cloud_commands WHERE workspace_id=?1 AND kind='recovery' AND state IN ('pending','uncertain','recovery_stopping','recovery_reserved','recovery_uncertain'))",[&link.workspace_id],|r|r.get(0))?;
        ensure!(!active,"A recovery receipt is already pending or uncertain; observe it instead of creating another attempt");
        let unchanged:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM cloud_links l JOIN workspaces w ON w.id=l.workspace_id WHERE l.workspace_id=?1 AND l.task_id=?2 AND l.fingerprint=?3 AND l.repository_id=?4 AND l.revision=?5 AND l.session_id IS ?6 AND w.status!='archived')",params![link.workspace_id,context.task_id,context.fingerprint,context.repository_id,context.source_revision,link.session_id],|r|r.get(0))?;
        ensure!(unchanged, "Cloud recovery target changed before admission");
        let mut cache = read_cache(&tx, &link.workspace_id)?;
        validate_confirmation(confirmation, &cache, link)?;
        tx.execute("INSERT INTO cloud_commands(id,workspace_id,kind,request,state,created_at) VALUES(?1,?2,'recovery',?3,'pending',?4)",params![key,link.workspace_id,serde_json::to_string(context)?,crate::store::now()])?;
        cache.state = Some(state_from(context, None, false, None));
        cache.acknowledged_operation_id = None;
        write_cache(&tx, &link.workspace_id, &cache)?;
        tx.commit()?;
        Ok(())
    }
    fn store_recovery_receipt(&self, link: &Link, key: &str, receipt: &Receipt) -> Result<()> {
        let mut conn = self.store.conn.lock();
        let tx = conn.transaction()?;
        let row=tx.query_row("SELECT id,request,state,response FROM cloud_commands WHERE id=?1 AND workspace_id=?2 AND kind='recovery'",params![key,link.workspace_id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)))?;
        let record = parse_record(row)?;
        ensure_context(&record.context, link)?;
        if let Some(old) = &record.receipt {
            if old.status == CloudRecoveryStatus::Restored {
                ensure!(
                    old == receipt,
                    "A completed recovery receipt changed its immutable outcome"
                );
                return Ok(());
            }
            if phase_rank(old.status) > phase_rank(receipt.status) {
                return Ok(());
            }
        }
        tx.execute(
            "UPDATE cloud_commands SET state=?2,response=?3 WHERE id=?1",
            params![
                key,
                receipt_state(receipt.status),
                serde_json::to_string(receipt)?
            ],
        )?;
        let latest:String=tx.query_row("SELECT id FROM cloud_commands WHERE workspace_id=?1 AND kind='recovery' ORDER BY rowid DESC LIMIT 1",[&link.workspace_id],|r|r.get(0))?;
        if latest == key {
            let mut cache = read_cache(&tx, &link.workspace_id)?;
            let older = cache
                .state
                .as_ref()
                .and_then(|state| state.epoch)
                .is_some_and(|epoch| receipt.epoch.is_some_and(|received| epoch > received));
            if !older {
                let acknowledged = cache.acknowledged_operation_id.as_deref()
                    == Some(record.context.operation_id.as_str());
                let newly_restored = receipt.status == CloudRecoveryStatus::Restored
                    && !cache.state.as_ref().is_some_and(|state| {
                        state.status == CloudRecoveryStatus::Restored
                            && state.operation_id.as_deref()
                                == Some(record.context.operation_id.as_str())
                            && state.epoch == receipt.epoch
                    });
                cache.state = Some(state_from(
                    &record.context,
                    Some(receipt),
                    acknowledged,
                    None,
                ));
                if newly_restored {
                    tx.execute(
                        "UPDATE cloud_links SET workspace_cache='{}' WHERE workspace_id=?1",
                        [&link.workspace_id],
                    )?;
                }
                write_cache(&tx, &link.workspace_id, &cache)?;
            }
        }
        tx.commit()?;
        Ok(())
    }
    fn recovery_observation_failed(&self, link: &Link, key: &str, reason: &str) -> Result<()> {
        let record = self.recovery_record(link, key)?;
        self.update_recovery_cache(&link.workspace_id, |cache| {
            if cache.state.as_ref().is_some_and(|s| {
                s.operation_id.as_deref() == Some(record.context.operation_id.as_str())
            }) {
                let acknowledged = cache.acknowledged_operation_id.as_deref()
                    == Some(record.context.operation_id.as_str());
                let mut state = state_from(
                    &record.context,
                    record.receipt.as_ref(),
                    acknowledged,
                    Some(reason.into()),
                );
                if record.state == "rejected" {
                    state.status = CloudRecoveryStatus::Idle;
                }
                cache.state = Some(state);
            }
            Ok(())
        })
    }
    fn recovery_state(&self, link: &Link) -> Result<CloudRecoveryState> {
        let cache = self.recovery_cache(&link.workspace_id)?;
        if let Some(state) = cache.state {
            return Ok(state);
        }
        if let Some(preview) = cache.preview {
            return Ok(CloudRecoveryState {
                task_id: preview.task_id,
                conversation_id: preview.conversation_id,
                source_revision: preview.source_revision,
                execution_expires_at: preview.execution_expires_at,
                operation_id: None,
                generation: None,
                expected_last_seq: None,
                status: CloudRecoveryStatus::Idle,
                attempt_id: None,
                epoch: None,
                requires_explicit_send: false,
                reason: preview.reason,
            });
        }
        let projection = &link.projection;
        let task = &projection["task"];
        let conversation = task["conversationId"]
            .as_str()
            .context("Reconnect to obtain the saved cloud conversation identity")?;
        Ok(CloudRecoveryState {
            task_id: link.task_id.clone().context("Cloud task has not started")?,
            conversation_id: conversation.into(),
            source_revision: link.revision.clone(),
            execution_expires_at: task["executionExpiresAt"].as_i64(),
            operation_id: None,
            generation: None,
            expected_last_seq: None,
            status: CloudRecoveryStatus::Idle,
            attempt_id: None,
            epoch: None,
            requires_explicit_send: false,
            reason: None,
        })
    }
    pub(super) fn emit_recovery_state(&self, link: &Link, force: bool) -> Result<()> {
        self.recovery_account(link)?;
        if self.recovery_cache(&link.workspace_id)?.state.is_none() {
            return Ok(());
        }
        let mut state = self.recovery_state(link)?;
        let session = link
            .session_id
            .as_deref()
            .context("Cloud task has no primary chat")?;
        ensure!(
            state.task_id == link.task_id.as_deref().unwrap_or("")
                && state.source_revision == link.revision,
            "Cached recovery state belongs to another task or source"
        );
        if state.execution_expires_at.is_none()
            && link.projection["task"]["conversationId"] == state.conversation_id
        {
            if let Some(deadline) = link.projection["task"]["executionExpiresAt"].as_i64() {
                state.execution_expires_at = Some(deadline);
                let updated = state.clone();
                self.update_recovery_cache(&link.workspace_id, |cache| {
                    if cache.state.as_ref().and_then(|s| s.operation_id.as_ref())
                        == updated.operation_id.as_ref()
                    {
                        cache.state = Some(updated);
                    }
                    Ok(())
                })?;
            }
        }
        let value = serde_json::to_value(&state)?;
        let changed = self
            .recovery_emitted
            .lock()
            .insert(session.into(), value.clone())
            .as_ref()
            != Some(&value);
        if changed || force {
            self.emitter.emit_remote(crate::Event::CloudRecoveryState {
                session_id: session.into(),
                state,
            });
        }
        Ok(())
    }
    pub(super) fn validate_recovery_snapshot(&self, link: &Link, snapshot: &Value) -> Result<()> {
        if let Some(record) = self.latest_recovery(&link.workspace_id)? {
            ensure_context(&record.context, link)?;
            let current = identity(link, snapshot)?;
            validate_identity(&current, &record.context)?;
            let minimum = record
                .receipt
                .as_ref()
                .and_then(|receipt| receipt.epoch)
                .unwrap_or(record.context.base_epoch);
            ensure!(
                current.epoch >= minimum,
                "Recovery snapshot regressed its fenced epoch"
            );
        }
        if let Some(state) = self
            .recovery_cache(&link.workspace_id)?
            .state
            .filter(|state| state.operation_id.is_some())
        {
            let current = identity(link, snapshot)?;
            ensure!(
                current.conversation_id == state.conversation_id
                    && current.source_revision == state.source_revision,
                "Recovery snapshot changed its cached conversation identity"
            );
            if let Some(deadline) = state.execution_expires_at {
                ensure!(
                    current.deadline == Some(deadline),
                    "Recovery snapshot changed its absolute execution allocation"
                );
            }
            if let Some(epoch) = state.epoch {
                ensure!(
                    current.epoch >= epoch,
                    "Recovery snapshot regressed an observed execution epoch"
                );
            }
        }
        Ok(())
    }
    pub(crate) fn ensure_recovery_idle(&self, workspace_id: &str) -> Result<()> {
        let link = self.owned_workspace(workspace_id)?;
        self.ensure_recovery_writes_allowed(&link)
    }
    pub(super) fn ensure_recovery_writes_allowed(&self, link: &Link) -> Result<()> {
        if let Some(record) = self.latest_recovery(&link.workspace_id)? {
            ensure!(!active_record(&record.state),"Cloud recovery is pending, unconfirmed or uncertain; check its receipt before submitting new work. No prompt was replayed.");
        }
        Ok(())
    }
    pub(super) fn acknowledge_recovery_send(&self, link: &Link) {
        if !self
            .recovery_cache(&link.workspace_id)
            .ok()
            .and_then(|cache| cache.state)
            .is_some_and(|state| state.operation_id.is_some() && state.requires_explicit_send)
        {
            return;
        }
        let result = self.update_recovery_cache(&link.workspace_id, |cache| {
            if let Some(state) = cache.state.as_mut() {
                if matches!(
                    state.status,
                    CloudRecoveryStatus::Restored | CloudRecoveryStatus::Idle
                ) {
                    cache.acknowledged_operation_id = state.operation_id.clone();
                    state.requires_explicit_send = false;
                }
            }
            Ok(())
        });
        if result.is_err() {
            log::warn!("Cloud explicit-send recovery acknowledgement could not be persisted");
        } else {
            let _ = self.emit_recovery_state(link, false);
        }
    }
}

fn idle_state(identity: &Identity) -> CloudRecoveryState {
    CloudRecoveryState {
        task_id: identity.task_id.clone(),
        conversation_id: identity.conversation_id.clone(),
        source_revision: identity.source_revision.clone(),
        execution_expires_at: identity.deadline,
        operation_id: None,
        generation: None,
        expected_last_seq: None,
        status: CloudRecoveryStatus::Idle,
        attempt_id: None,
        epoch: None,
        requires_explicit_send: false,
        reason: None,
    }
}
fn has_scope(caps: &Value, scope: &str) -> bool {
    caps["auth"]["capabilities"]
        .as_array()
        .is_some_and(|scopes| scopes.iter().any(|s| s == scope))
}
fn safe_number(value: u64) -> bool {
    value <= MAX_SAFE
}
fn valid_hash(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}
fn validate_confirmation(
    confirmation: &CloudRecoveryConfirmation,
    cache: &RecoveryCache,
    link: &Link,
) -> Result<()> {
    uuid::Uuid::parse_str(&confirmation.preview_id)
        .context("Invalid native recovery preview identity")?;
    let preview = cache
        .preview
        .as_ref()
        .context("Inspect and confirm a native recovery preview first")?;
    let binding = cache
        .preview_binding
        .as_ref()
        .context("Recovery preview has no native binding; inspect and confirm again")?;
    ensure!(confirmation.preview_id == preview.preview_id
        && confirmation.task_id == preview.task_id
        && confirmation.conversation_id == preview.conversation_id
        && confirmation.source_revision == preview.source_revision
        && confirmation.execution_expires_at == preview.execution_expires_at
        && binding.fingerprint == link.fingerprint
        && binding.workspace_id == link.workspace_id
        && binding.session_id == link.session_id
        && binding.repository_id == link.repository_id
        && preview.task_id == link.task_id.as_deref().unwrap_or("")
        && preview.source_revision == link.revision
        && preview.last_seq == confirmation.request.expected_last_seq
        && preview.backups.iter().any(|backup| backup.generation == confirmation.request.generation
            && backup.revision == confirmation.request.expected_revision
            && backup.content_hash == confirmation.request.expected_content_hash),
        "The displayed recovery preview identity or protected backup changed; inspect and confirm again. No request was submitted.");
    Ok(())
}
fn validate_request(request: &CloudRecoveryRequest) -> Result<()> {
    uuid::Uuid::parse_str(&request.generation)?;
    ensure!(
        request.expected_last_seq > 0
            && safe_number(request.expected_last_seq)
            && valid_sha(&request.expected_revision)
            && valid_hash(&request.expected_content_hash),
        "Invalid recovery confirmation tokens"
    );
    Ok(())
}
fn validate_backup(backup: &CloudRecoveryBackup) -> Result<()> {
    uuid::Uuid::parse_str(&backup.generation)?;
    ensure!(
        backup.version == 1
            && backup.captured_seq > 0
            && backup.captured_seq <= backup.published_seq
            && safe_number(backup.published_seq)
            && valid_sha(&backup.revision)
            && valid_hash(&backup.content_hash),
        "Invalid protected recovery backup metadata"
    );
    ensure!(
        (20..=40).contains(&backup.created_at.len())
            && backup.created_at.contains('T')
            && !backup.created_at.chars().any(char::is_control),
        "Invalid recovery backup creation time"
    );
    Ok(())
}
fn validate_preview(preview: &PreviewResponse) -> Result<()> {
    ensure!(
        safe_number(preview.last_seq)
            && preview.backups.len() <= 8
            && preview
                .reason
                .as_ref()
                .is_none_or(|reason| reason.len() <= 2000),
        "Invalid recovery preview bounds"
    );
    let mut seen = std::collections::HashSet::new();
    for backup in &preview.backups {
        validate_backup(backup)?;
        ensure!(
            backup.published_seq <= preview.last_seq && seen.insert(&backup.generation),
            "Recovery backup sequence or generation is inconsistent"
        );
    }
    ensure!(
        !preview.available || !preview.backups.is_empty(),
        "Recovery is available without a protected backup"
    );
    Ok(())
}
fn identity(link: &Link, snapshot: &Value) -> Result<Identity> {
    let task = &snapshot["task"];
    let task_id = link
        .task_id
        .as_deref()
        .context("Cloud task has not started")?;
    ensure!(
        task["id"].as_str() == Some(task_id)
            && task["source"]["repositoryId"] == link.repository_id
            && task["source"]["revision"] == link.revision,
        "Recovery snapshot changed task or original source identity"
    );
    let conversation = task["conversationId"]
        .as_str()
        .filter(|id| !id.is_empty() && id.len() <= 512 && !id.chars().any(char::is_control))
        .context("Recovery snapshot omitted its saved conversation identity")?;
    let epoch = task["epoch"]
        .as_u64()
        .filter(|epoch| *epoch > 0 && safe_number(*epoch))
        .context("Recovery snapshot omitted its execution epoch")?;
    let last_seq = snapshot["lastSeq"]
        .as_u64()
        .filter(|seq| safe_number(*seq))
        .context("Recovery snapshot omitted its event sequence")?;
    let deadline = if task["executionExpiresAt"].is_null() {
        None
    } else {
        Some(
            task["executionExpiresAt"]
                .as_i64()
                .filter(|deadline| *deadline > 0 && (*deadline as u64) <= MAX_SAFE)
                .context("Invalid original execution allocation deadline")?,
        )
    };
    let attempt = task["attemptId"].as_str().map(str::to_owned);
    if let Some(attempt) = &attempt {
        uuid::Uuid::parse_str(attempt)?;
    }
    let pending = snapshot["pendingRequests"]
        .as_array()
        .is_some_and(|requests| {
            requests
                .iter()
                .any(|request| request["resolvedAt"].is_null())
        });
    Ok(Identity {
        task_id: task_id.into(),
        conversation_id: conversation.into(),
        source_revision: link.revision.clone(),
        deadline,
        epoch,
        attempt_id: attempt,
        last_seq,
        pending,
        reason: task["availabilityReason"].as_str().map(str::to_owned),
        snapshot: snapshot.clone(),
    })
}
fn validate_identity(identity: &Identity, context: &RecoveryContext) -> Result<()> {
    ensure!(identity.task_id==context.task_id && identity.conversation_id==context.conversation_id && identity.source_revision==context.source_revision && identity.deadline==context.execution_expires_at,"Recovery changed the saved task, conversation, original source or absolute execution deadline");
    Ok(())
}
fn validate_receipt(receipt: &Receipt, context: &RecoveryContext) -> Result<()> {
    ensure!(
        matches!(
            receipt.status,
            CloudRecoveryStatus::Stopping
                | CloudRecoveryStatus::Reserved
                | CloudRecoveryStatus::Restored
                | CloudRecoveryStatus::Uncertain
        ) && receipt.conversation_id == context.conversation_id,
        "Recovery receipt changed conversation identity or returned an invalid phase"
    );
    if let Some(epoch) = receipt.epoch {
        ensure!(
            epoch > context.base_epoch && safe_number(epoch),
            "Recovery did not advance its fenced execution epoch"
        );
    }
    if let Some(attempt) = &receipt.attempt_id {
        uuid::Uuid::parse_str(attempt)?;
    }
    Ok(())
}
fn ensure_context(context: &RecoveryContext, link: &Link) -> Result<()> {
    validate_request(&context.request)?;
    uuid::Uuid::parse_str(&context.operation_id)?;
    ensure!(
        context.fingerprint == link.fingerprint
            && context.task_id == link.task_id.as_deref().unwrap_or("")
            && context.repository_id == link.repository_id
            && context.source_revision == link.revision,
        "Saved recovery receipt belongs to another account, task or source"
    );
    Ok(())
}
fn parse_record(row: (String, String, String, Option<String>)) -> Result<Record> {
    ensure!(
        (8..=200).contains(&row.0.len())
            && row
                .0
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_')),
        "Invalid saved recovery receipt key"
    );
    Ok(Record {
        key: row.0,
        context: serde_json::from_str(&row.1).context("Invalid saved recovery request")?,
        state: row.2,
        receipt: row
            .3
            .map(|value| serde_json::from_str(&value))
            .transpose()
            .context("Invalid saved recovery receipt")?,
    })
}
fn phase_rank(status: CloudRecoveryStatus) -> u8 {
    match status {
        CloudRecoveryStatus::Idle | CloudRecoveryStatus::Unconfirmed => 0,
        CloudRecoveryStatus::Stopping => 1,
        CloudRecoveryStatus::Reserved => 2,
        CloudRecoveryStatus::Restored | CloudRecoveryStatus::Uncertain => 3,
    }
}
fn receipt_state(status: CloudRecoveryStatus) -> &'static str {
    match status {
        CloudRecoveryStatus::Stopping => "recovery_stopping",
        CloudRecoveryStatus::Reserved => "recovery_reserved",
        CloudRecoveryStatus::Restored => "recovery_restored",
        CloudRecoveryStatus::Uncertain => "recovery_uncertain",
        _ => "uncertain",
    }
}
fn active_record(state: &str) -> bool {
    matches!(
        state,
        "pending" | "uncertain" | "recovery_stopping" | "recovery_reserved" | "recovery_uncertain"
    )
}
fn state_from(
    context: &RecoveryContext,
    receipt: Option<&Receipt>,
    acknowledged: bool,
    reason: Option<String>,
) -> CloudRecoveryState {
    let status = receipt.map_or(CloudRecoveryStatus::Unconfirmed, |receipt| receipt.status);
    CloudRecoveryState{task_id:context.task_id.clone(),conversation_id:context.conversation_id.clone(),source_revision:context.source_revision.clone(),execution_expires_at:context.execution_expires_at,operation_id:Some(context.operation_id.clone()),generation:Some(context.request.generation.clone()),expected_last_seq:Some(context.request.expected_last_seq),status,attempt_id:receipt.and_then(|receipt|receipt.attempt_id.clone()),epoch:receipt.and_then(|receipt|receipt.epoch),requires_explicit_send:!acknowledged,reason:reason.or_else(||(status==CloudRecoveryStatus::Uncertain).then(||"Recovery outcome is uncertain. Operator reconciliation is required; no new recovery attempt or prompt was replayed.".into()))}
}
fn read_cache(conn: &rusqlite::Connection, workspace: &str) -> Result<RecoveryCache> {
    let value: String = conn.query_row(
        "SELECT recovery_cache FROM cloud_links WHERE workspace_id=?1",
        [workspace],
        |row| row.get(0),
    )?;
    Ok(serde_json::from_str(&value)?)
}
fn write_cache(conn: &rusqlite::Connection, workspace: &str, cache: &RecoveryCache) -> Result<()> {
    conn.execute(
        "UPDATE cloud_links SET recovery_cache=?2 WHERE workspace_id=?1",
        params![workspace, serde_json::to_string(cache)?],
    )?;
    Ok(())
}

/// Fold only frozen recovery metadata in the same transaction as its event/cursor.
/// A signed restored event never recreates a local prompt or settles an unknown
/// local receipt by guessing which request caused that external epoch.
pub(super) fn fold_event(
    conn: &rusqlite::Connection,
    link: &Link,
    projection: &mut Value,
    event: &super::cache::RemoteEvent,
) -> Result<Option<Value>> {
    if !matches!(event.kind.as_str(), "recovery_backup" | "recovery_restored") {
        return Ok(None);
    }
    let mut cache = read_cache(conn, &link.workspace_id)?;
    if event.kind == "recovery_backup" {
        let backup: CloudRecoveryBackup = serde_json::from_value(event.payload.clone())
            .context("Invalid recovery backup publication")?;
        validate_backup(&backup)?;
        ensure!(
            backup.published_seq == event.seq,
            "Recovery publication does not match its committed event sequence"
        );
        cache
            .backups
            .retain(|existing| existing.generation != backup.generation);
        cache.backups.push(backup);
        cache
            .backups
            .sort_by_key(|backup| std::cmp::Reverse(backup.published_seq));
        cache.backups.truncate(8);
        if cache
            .preview
            .as_ref()
            .is_some_and(|preview| event.seq > preview.last_seq)
        {
            cache.preview = None;
        }
        write_cache(conn, &link.workspace_id, &cache)?;
        return Ok(None);
    }
    let restored: RestoredEvent = serde_json::from_value(event.payload.clone())
        .context("Invalid recovery restoration event")?;
    uuid::Uuid::parse_str(&restored.generation)?;
    uuid::Uuid::parse_str(&restored.attempt_id)?;
    ensure!(
        restored.epoch > 0
            && safe_number(restored.epoch)
            && !restored.conversation_id.is_empty()
            && restored.conversation_id.len() <= 512,
        "Invalid recovery restoration identity"
    );
    if projection["task"]["epoch"]
        .as_u64()
        .is_some_and(|epoch| epoch > restored.epoch)
    {
        return Ok(None);
    }
    if let Some(conversation) = projection["task"]["conversationId"].as_str() {
        ensure!(
            conversation == restored.conversation_id,
            "Recovery event changed the saved conversation"
        );
    }
    if let Some(preview) = &cache.preview {
        ensure!(
            preview.conversation_id == restored.conversation_id
                && preview.source_revision == link.revision,
            "Recovery event changed its preview identity"
        );
    }
    let row:Option<(String,String,String,Option<String>)>=conn.query_row("SELECT id,request,state,response FROM cloud_commands WHERE workspace_id=?1 AND kind='recovery' ORDER BY rowid DESC LIMIT 1",[&link.workspace_id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).optional()?;
    let record = row.map(parse_record).transpose()?;
    if let Some(record) = &record {
        ensure_context(&record.context, link)?;
        ensure!(
            record.context.conversation_id == restored.conversation_id,
            "Recovery event changed the saved task conversation"
        );
    }
    if !projection["task"].is_object() {
        projection["task"] = json!({});
    }
    projection["task"]["conversationId"] = json!(restored.conversation_id);
    projection["task"]["epoch"] = json!(restored.epoch);
    projection["task"]["attemptId"] = json!(restored.attempt_id);
    cache.observed_restored = Some(restored.clone());
    cache.preview = None;
    conn.execute(
        "UPDATE cloud_links SET workspace_cache='{}' WHERE workspace_id=?1",
        [&link.workspace_id],
    )?;
    let completed = record.as_ref().filter(|record| {
        record.receipt.as_ref().is_some_and(|receipt| {
            receipt.status == CloudRecoveryStatus::Restored
                && receipt.epoch == Some(restored.epoch)
                && receipt.attempt_id.as_deref() == Some(restored.attempt_id.as_str())
        })
    });
    if let Some(record) = completed {
        ensure!(
            record.context.request.generation == restored.generation,
            "Recovery event changed the generation of a completed receipt"
        );
        let acknowledged = cache.acknowledged_operation_id.as_deref()
            == Some(record.context.operation_id.as_str());
        cache.state = Some(state_from(
            &record.context,
            record.receipt.as_ref(),
            acknowledged,
            None,
        ));
    } else if let Some(record) = record
        .as_ref()
        .filter(|record| active_record(&record.state))
    {
        let acknowledged = cache.acknowledged_operation_id.as_deref()
            == Some(record.context.operation_id.as_str());
        cache.state=Some(state_from(&record.context,record.receipt.as_ref(),acknowledged,Some("A restored execution was observed. Verify the original recovery receipt before sending; no request was replayed.".into())));
    } else {
        let repeated = cache.state.as_ref().is_some_and(|state| {
            state.status == CloudRecoveryStatus::Restored
                && state.epoch == Some(restored.epoch)
                && state.attempt_id.as_deref() == Some(restored.attempt_id.as_str())
        });
        let operation = if repeated {
            cache
                .state
                .as_ref()
                .and_then(|state| state.operation_id.clone())
                .unwrap_or_else(|| uuid::Uuid::new_v4().to_string())
        } else {
            uuid::Uuid::new_v4().to_string()
        };
        let deadline = projection["task"]["executionExpiresAt"]
            .as_i64()
            .or_else(|| {
                record
                    .as_ref()
                    .and_then(|record| record.context.execution_expires_at)
            })
            .or_else(|| {
                cache
                    .state
                    .as_ref()
                    .and_then(|state| state.execution_expires_at)
            });
        cache.state = Some(CloudRecoveryState {
            task_id: link.task_id.clone().context("Recovery event has no task")?,
            conversation_id: restored.conversation_id,
            source_revision: link.revision.clone(),
            execution_expires_at: deadline,
            operation_id: Some(operation.clone()),
            generation: Some(restored.generation),
            expected_last_seq: None,
            status: CloudRecoveryStatus::Restored,
            attempt_id: Some(restored.attempt_id),
            epoch: Some(restored.epoch),
            requires_explicit_send: cache.acknowledged_operation_id.as_deref()
                != Some(operation.as_str()),
            reason: None,
        });
    }
    let state = cache
        .state
        .clone()
        .context("Recovery metadata is unavailable")?;
    write_cache(conn, &link.workspace_id, &cache)?;
    Ok(Some(
        json!({"type":"cloudRecoveryState","sessionId":link.session_id,"state":state}),
    ))
}
