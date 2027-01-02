//! Dispatch at the task boundary. Cloud identifiers must never reach local git,
//! ACP, setup scripts or terminals, including through non-desktop callers.
use std::sync::Arc;

use anyhow::{ensure, Result};
use serde_json::Value;

use crate::{cloud::{CloudAccount, CloudConfig}, Core, Event, Workspace};

impl Core {
    pub(crate) fn is_cloud_session(&self, session_id: &str) -> Result<bool> {
        let session = self.store.session(session_id)?;
        Ok(self.store.workspace(&session.workspace_id)?.is_cloud())
    }

    fn ensure_cloud_session_unrestricted(&self, session_id: &str) -> Result<()> {
        ensure!(
            !self.agents.is_reviewer(session_id),
            "restricted sessions cannot be run in cloud without an advertised remote restriction"
        );
        Ok(())
    }

    pub fn cloud_config(&self) -> CloudConfig {
        self.cloud.config()
    }

    pub fn save_cloud_config(&self, config: &CloudConfig) -> Result<()> {
        self.cloud.save_config(config)
    }

    pub fn cloud_account(&self) -> CloudAccount {
        self.cloud.account()
    }

    pub async fn cloud_connect_key(&self, api_key: &str) -> Result<CloudAccount> {
        self.cloud.connect_key(api_key).await
    }

    pub async fn cloud_begin_sign_in(&self, create: bool) -> Result<crate::cloud::SignInPage> {
        self.cloud.begin_sign_in(create).await
    }

    pub async fn cloud_finish_sign_in(&self, id: &str) -> Result<CloudAccount> {
        self.cloud.finish_sign_in(id).await
    }

    pub fn cloud_cancel_sign_in(&self, id: &str) {
        self.cloud.cancel_sign_in(id)
    }

    pub fn cloud_sign_out(&self) -> Result<()> {
        self.cloud.sign_out()
    }

    pub async fn cloud_capabilities(&self) -> Result<Value> {
        self.cloud.capabilities().await
    }

    /// Root in Suneiro Cloud, never the Root of this Mac (`root_chat`). Opening and reading change nothing there.
    pub async fn cloud_root_open(&self) -> Result<Option<crate::cloud::CloudRootView>> {
        self.cloud.open_root_view().await
    }
    pub async fn cloud_root_read(&self, view: &str) -> Result<crate::cloud::CloudRootPage> {
        self.cloud.read_root_view(view).await
    }
    pub async fn cloud_root_send(
        &self,
        view: &str,
        text: &str,
        seen: &crate::cloud::CloudRootConsent,
        operation: &str,
        again: bool,
    ) -> Result<()> {
        let sent = self.cloud.send_root_view(view, text, seen, operation, again);
        Ok(sent.await?)
    }
    pub async fn cloud_root_lookup(
        &self,
        view: &str,
        operation: &str,
    ) -> Result<crate::cloud::CloudRootLookup> {
        self.cloud.lookup_root_view(view, operation).await
    }
    pub async fn cloud_root_model(
        &self,
        view: &str,
        model: &str,
        payer: Option<&str>,
    ) -> Result<()> {
        self.cloud.choose_root_view_model(view, model, payer).await
    }

    /// Explicitly reconcile saved/new cloud tasks after signing in or restarting.
    /// Merely inspecting local state must not start network activity.
    pub async fn cloud_refresh(&self) -> Result<()> {
        self.cloud.import_tasks().await
    }

    pub async fn cloud_connections(&self) -> Result<Value> {
        self.cloud.connections().await
    }

    fn ensure_cloud_recovery_target(&self,workspace_id:&str)->Result<()> {
        ensure!(self.store.workspace(workspace_id)?.is_cloud(),"workspace is not a cloud task");
        for session in self.store.sessions(workspace_id)? {self.ensure_cloud_session_unrestricted(&session.id)?;}
        Ok(())
    }

    pub async fn cloud_recovery_preview(&self,workspace_id:&str)->Result<crate::cloud::CloudRecoveryPreview> {
        self.ensure_cloud_recovery_target(workspace_id)?;
        self.cloud.recovery_preview(workspace_id).await
    }

    pub async fn cloud_request_recovery(self:&Arc<Self>,workspace_id:&str,request:crate::cloud::CloudRecoveryConfirmation)->Result<crate::cloud::CloudRecoveryState> {
        self.ensure_cloud_recovery_target(workspace_id)?;
        self.cloud.request_recovery(workspace_id,request).await
    }

    pub async fn cloud_recovery_status(&self,workspace_id:&str)->Result<crate::cloud::CloudRecoveryState> {
        self.ensure_cloud_recovery_target(workspace_id)?;
        self.cloud.recovery_status(workspace_id).await
    }

    pub async fn cloud_workspace_state(&self, workspace_id: &str) -> Result<Value> {
        ensure!(self.store.workspace(workspace_id)?.is_cloud(), "workspace is not a cloud task");
        self.cloud.ensure_recovery_idle(workspace_id)?;
        self.cloud.workspace_state(workspace_id).await
    }

    /// The changes the cloud saved last. Reading them needs no machine, so it works while the task runs and after it.
    pub async fn cloud_saved_changes(&self, workspace_id: &str) -> Result<Option<crate::cloud::SavedChanges>> {
        ensure!(self.store.workspace(workspace_id)?.is_cloud(), "workspace is not a cloud task");
        self.cloud.saved_changes(workspace_id).await
    }

    /// Submit a capability-scoped operation with the revision/content tokens the
    /// user actually reviewed. Never refresh those tokens behind a confirmation.
    pub async fn cloud_workspace_operation(&self, workspace_id: &str, request: Value) -> Result<Value> {
        ensure!(self.store.workspace(workspace_id)?.is_cloud(), "workspace is not a cloud task");
        for session in self.store.sessions(workspace_id)? {
            self.ensure_cloud_session_unrestricted(&session.id)?;
        }
        self.cloud.ensure_recovery_idle(workspace_id)?;
        self.cloud.workspace_operation(workspace_id, request).await
    }

    pub async fn cloud_checkpoints(&self, workspace_id: &str) -> Result<Value> {
        ensure!(self.store.workspace(workspace_id)?.is_cloud(), "workspace is not a cloud task");
        self.cloud.checkpoints(workspace_id).await
    }

    pub async fn cloud_publish_step(&self, workspace_id: &str, request: Value, operation: &str) -> Result<Value> {
        self.cloud.publish_step(workspace_id, request, operation).await
    }
    pub async fn cloud_publish_check(&self, workspace_id: &str) -> Result<Value> {
        self.cloud.publish_check(workspace_id).await
    }
    pub async fn cloud_publish_command(&self, workspace_id: &str, command_id: &str, wait: bool) -> Result<Value> {
        self.cloud.publish_command(workspace_id, command_id, wait).await
    }
    pub async fn cloud_command(&self, workspace_id: &str, command_id: &str) -> Result<Value> {
        ensure!(self.store.workspace(workspace_id)?.is_cloud(), "workspace is not a cloud task");
        self.cloud.command(workspace_id, command_id).await
    }

    pub async fn cloud_connect_provider(&self, family: &str, provider: &str, api_key: &str) -> Result<Value> {
        self.cloud.connect_provider(family, provider, api_key).await
    }

    pub async fn cloud_disconnect_provider(&self, family: &str) -> Result<()> {
        self.cloud.disconnect_provider(family).await
    }

    pub async fn cloud_set_machine_size(&self, size: &str) -> Result<Value> {
        self.cloud.set_machine_size(size).await
    }

    pub async fn cloud_pick_machine(&self, session_id: &str, size: Option<&str>) -> Result<()> {
        ensure!(self.is_cloud_session(session_id)?, "chat is not a cloud task");
        self.ensure_cloud_session_unrestricted(session_id)?;
        self.cloud.pick_machine(session_id, size).await
    }

    pub async fn create_cloud_workspace(
        self: &Arc<Self>,
        repo_id: &str,
        branch: Option<&str>,
        pr: Option<u64>,
    ) -> Result<Workspace> {
        self.cloud.create_workspace(repo_id, branch, pr).await
    }

    pub async fn configure_cloud_session(
        self: &Arc<Self>,
        session_id: &str,
        agent_id: &str,
        model: Option<String>,
        effort: Option<String>,
    ) -> Result<crate::Session> {
        ensure!(self.is_cloud_session(session_id)?, "chat is not a cloud task");
        self.ensure_cloud_session_unrestricted(session_id)?;
        self.agents.def(agent_id)?;
        self.cloud.configure_draft(session_id, agent_id, model, effort).await
    }

    pub async fn cloud_bootstrap(&self) -> Result<CloudConfig> {
        self.cloud.bootstrap().await
    }

    pub async fn cloud_begin_repository_connection(&self, permissions: Vec<String>, ttl_seconds: Option<u64>) -> Result<Value> {
        self.cloud.begin_repository_connection(permissions, ttl_seconds).await
    }

    pub async fn cloud_repository_connection(&self, consent_id: &str) -> Result<Value> {
        self.cloud.repository_connection(consent_id).await
    }

    pub async fn cloud_register_public_repository(&self, url: &str) -> Result<Value> {
        self.cloud.register_public_repository(url).await
    }

    pub async fn cloud_repository_access(&self, repo_id: &str) -> Result<Value> {
        self.cloud.repository_access(repo_id).await
    }

    pub async fn cloud_connect_repository(&self, repo_id: &str) -> Result<String> {
        self.cloud.connect_repository(repo_id).await
    }

    pub async fn create_related_cloud_workspace(
        self: &Arc<Self>,
        parent_session_id: &str,
        relation: &str,
        agent_id: Option<&str>,
        model: Option<String>,
        effort: Option<String>,
    ) -> Result<Workspace> {
        ensure!(matches!(relation, "child" | "sibling"), "related cloud relation must be child or sibling");
        ensure!(self.is_cloud_session(parent_session_id)?, "parent chat is not a cloud task");
        self.ensure_cloud_session_unrestricted(parent_session_id)?;
        if let Some(agent) = agent_id { self.agents.def(agent)?; }
        let source = self.store.session(parent_session_id)?;
        let parent = if relation == "child" { Some(source.id.as_str()) } else { source.parent_session_id.as_deref() };
        let depth = self.settings().max_tab_depth;
        crate::store::validate_parent(&self.store.conn.lock(), &uuid::Uuid::new_v4().to_string(), &source.workspace_id, parent, depth)?;
        self.cloud.create_related_workspace(parent_session_id, relation, agent_id, model.as_deref(), effort.as_deref(), depth).await
    }

    pub async fn connect_session(self: &Arc<Self>, session_id: &str) -> Result<()> {
        if self.is_cloud_session(session_id)? {
            self.ensure_cloud_session_unrestricted(session_id)?;
            self.cloud.connect(session_id).await
        } else {
            self.agents.warm_up(session_id);
            Ok(())
        }
    }

    pub fn session_events(&self, session_id: &str) -> Result<Vec<Value>> {
        if self.is_cloud_session(session_id)? {
            self.cloud.events(session_id)
        } else {
            self.store.events(session_id)
        }
    }

    /// `operation`: the key a message to a cloud task has each time it is sent; without one it gets its own.
    /// There the error is a `cloud::Unsent`, which tells a refused message from one without a clear answer.
    /// Returns whether it waits in the cloud's own list.
    pub async fn send_prompt(
        self: &Arc<Self>,
        session_id: &str,
        text: String,
        images: Vec<String>,
        operation: Option<String>,
    ) -> Result<bool> {
        if crate::root::is_root(session_id) {
            return self.root_prompt(text, images).await.map(|_| false);
        }
        if self.is_cloud_session(session_id)? {
            self.ensure_cloud_session_unrestricted(session_id)?;
            self.cloud.send(session_id, text, images, operation).await
        } else {
            self.agents.prompt_with(session_id, text, images).map(|_| false)
        }
    }

    /// The user goes on with a paused cloud task: a paid turn, sent only if no other device was first (`cloud/pause.rs`).
    pub async fn continue_task(self: &Arc<Self>, session_id: &str, text: String, images: Vec<String>, operation: Option<String>) -> Result<bool> {
        self.cloud_chat(session_id)?.continue_task(session_id, text, images, operation).await
    }

    fn cloud_chat(&self, session_id: &str) -> Result<&Arc<crate::cloud::Cloud>> {
        ensure!(self.is_cloud_session(session_id)?, "not a cloud chat");
        self.ensure_cloud_session_unrestricted(session_id)?;
        Ok(&self.cloud)
    }
    /// A message for after the running turn (`queue`), or in its place (`stop`), where the cloud keeps those itself.
    /// Returns whether it waits there. The error of this and the next two is a `cloud::QueueProblem`.
    pub async fn queue_message(&self, session_id: &str, text: String, images: Vec<String>, when_busy: &str, operation: &str) -> Result<bool> {
        self.cloud_chat(session_id)?.queue_message(session_id, text, images, when_busy, operation).await
    }
    /// Sends, changes or deletes a waiting message. Returns whether it had gone out before.
    pub async fn queue_change(&self, session_id: &str, item_id: &str, change: crate::cloud::QueueChange, operation: &str) -> Result<bool> {
        self.cloud_chat(session_id)?.queue_change(session_id, item_id, change, operation).await
    }
    pub async fn queue_editing(&self, session_id: &str, item_id: &str, edit_id: &str, expected_version: Option<i64>, done: bool) -> Result<()> {
        self.cloud_chat(session_id)?.queue_editing(session_id, item_id, edit_id, expected_version, done).await
    }
    pub async fn queue_lookup(&self, session_id: &str, operation: &str) -> Result<bool> {
        self.cloud_chat(session_id)?.queue_lookup(session_id, operation).await
    }
    pub async fn queue_refresh(&self, session_id: &str) -> Result<()> {
        self.cloud_chat(session_id)?.queue_refresh(session_id).await
    }
    /// The user took a waiting message without a clear answer out of the chat: it is never sent again.
    pub fn queue_forget(&self, session_id: &str, operation: &str) -> Result<()> {
        self.cloud_chat(session_id)?.queue_forget(session_id, operation)
    }

    /// The user gives up a message to a cloud task that can't be sent again (`cloud/send.rs`).
    pub async fn cloud_give_up(self: &Arc<Self>, session_id: &str, operation: &str) -> Result<Option<Vec<String>>> {
        ensure!(self.is_cloud_session(session_id)?, "not a cloud chat");
        self.ensure_cloud_session_unrestricted(session_id)?;
        self.cloud.give_up(session_id, operation).await
    }

    pub async fn steer(
        self: &Arc<Self>,
        session_id: &str,
        text: String,
        images: Vec<String>,
    ) -> Result<String> {
        if crate::root::is_root(session_id) {
            return self.root_steer(text, images).await;
        }
        if self.is_cloud_session(session_id)? {
            self.ensure_cloud_session_unrestricted(session_id)?;
            self.cloud.steer(session_id, text, images).await.map(str::to_owned)
        } else {
            self.agents.steer_with(session_id, text, images).await.map(str::to_owned)
        }
    }

    pub async fn cancel_prompt(&self, session_id: &str) -> Result<()> {
        if self.is_cloud_session(session_id)? {
            self.cloud.cancel(session_id).await
        } else {
            self.agents.cancel(session_id).await
        }
    }

    pub async fn set_config(
        self: &Arc<Self>,
        session_id: &str,
        config_id: &str,
        value: Value,
    ) -> Result<()> {
        if self.is_cloud_session(session_id)? {
            self.ensure_cloud_session_unrestricted(session_id)?;
            self.cloud.set_config(session_id, config_id, value).await
        } else {
            self.agents.set_config(session_id, config_id, value).await
        }
    }

    /// The chat goes on with another model, of the same agent or of another one (`Agents::switch_model`).
    pub async fn switch_model(self: &Arc<Self>, session_id: &str, agent_id: &str, model: &str, effort: Option<String>) -> Result<()> {
        ensure!(!self.is_cloud_session(session_id)?, "cloud tasks can't switch their model yet");
        self.agents.switch_model(session_id, agent_id, model, effort).await
    }

    pub async fn set_plan_mode(self: &Arc<Self>, session_id: &str, plan: bool) -> Result<()> {
        if self.is_cloud_session(session_id)? {
            self.ensure_cloud_session_unrestricted(session_id)?;
            self.cloud.set_plan_mode(session_id, plan).await
        } else {
            self.agents.set_plan_mode(session_id, plan).await
        }
    }

    pub async fn answer_question(
        self: &Arc<Self>,
        session_id: &str,
        request_id: &str,
        response: Value,
    ) -> Result<()> {
        if crate::root::is_root(session_id) {
            return self.root_decide(request_id, &response).await;
        }
        if self.is_cloud_session(session_id)? {
            self.cloud.answer_question(session_id, request_id, response).await
        } else {
            self.agents.answer_question(session_id, request_id, response).await
        }
    }

    pub async fn respond_permission(
        &self,
        session_id: &str,
        request_id: &str,
        option_id: Option<String>,
    ) -> Result<()> {
        if self.is_cloud_session(session_id)? {
            self.ensure_cloud_session_unrestricted(session_id)?;
            self.cloud.respond_permission(session_id, request_id, option_id).await
        } else {
            self.agents.respond_permission(session_id, request_id, option_id).await
        }
    }
}

impl crate::Emitter {
    /// Cloud events have already been durably committed with their remote cursor.
    /// Re-appending them to the local async transcript would duplicate replay.
    pub(crate) fn emit_remote(&self, event: Event) {
        let observed = supervision_event(&event);
        let changes = observed.as_ref().map(|event| self.store.observe_supervision(event))
            .transpose().unwrap_or_else(|error| {
                log::error!("cloud supervision persistence: {error:#}");
                None
            }).unwrap_or_default();
        if let Some(event) = &observed {
            crate::root::observe(&self.store, event);
        }
        if matches!(event, Event::CloudEvent { .. }) {
            crate::root::observe(&self.store, &event);
        }
        crate::mobile::observe(&self.store, &event);
        (self.sink)(event);
        for change in changes {
            crate::mobile::observe(&self.store, &change);
            (self.sink)(change);
        }
    }
}

/// Only normalized, locally scoped domain events drive notification state.
/// Transport loss must never resolve a pending server-owned question.
fn supervision_event(event: &Event) -> Option<Event> {
    let Event::CloudEvent { session_id, event: value, .. } = event else {
        return Some(event.clone());
    };
    if value["sessionId"].as_str() != Some(session_id.as_str()) {
        return None;
    }
    let text = |key: &str| value[key].as_str().map(str::to_owned);
    Some(match value["type"].as_str()? {
        "question" => Event::Question {
            session_id: session_id.clone(),
            request_id: text("requestId")?,
            message: text("message").unwrap_or_else(|| "Question".into()),
            schema: value["schema"].clone(),
            tool_call_id: text("toolCallId"),
            auto_resolve_ms: value["autoResolveMs"].as_u64(),
        },
        "permissionRequest" => Event::PermissionRequest {
            session_id: session_id.clone(), request_id: text("requestId")?,
            tool_call: value["toolCall"].clone(), options: value["options"].clone(),
        },
        "questionResolved" => Event::QuestionResolved { session_id: session_id.clone(), request_id: text("requestId")? },
        "permissionResolved" => Event::PermissionResolved { session_id: session_id.clone(), request_id: text("requestId")? },
        "sessionState" => Event::SessionState { session_id: session_id.clone(), state: text("state")?, error: text("error"), phase: None },
        "turnEnd" => Event::TurnEnd { session_id: session_id.clone(), stop_reason: text("stopReason").unwrap_or_else(|| "end_turn".into()), ts: value["ts"].as_i64().unwrap_or(0), for_message: false },
        "userMessage" => Event::UserMessage { session_id: session_id.clone(), text: text("text").unwrap_or_default(), ts: value["ts"].as_i64().unwrap_or(0), images: vec![], steered: false },
        "usage" => {
            let usage: crate::usage::PricedUsage = serde_json::from_value(value["usage"].clone()).ok()?;
            if usage.record.session_id != *session_id { return None; }
            Event::Usage { session_id: session_id.clone(), usage }
        },
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Emitter, Repo, Session, Store};
    use parking_lot::Mutex;
    use serde_json::json;

    #[test]
    fn cloud_notifications_survive_restart_and_transport_loss_without_duplicate_history() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(Store::open(&dir.path().join("test.sqlite")).unwrap());
        store.add_repo(&Repo { id:"repo".into(), name:"fixture".into(), path:dir.path().to_string_lossy().into_owned(), default_branch:"main".into() }).unwrap();
        store.add_workspace(&Workspace { id:"ws".into(),repo_id:"repo".into(),name:"cloud".into(),branch:"main".into(),base_branch:"main".into(),path:"phantom://ws".into(),status:"ready".into(),created_at:0,title:String::new(),archived_at:None,delete_at:None,unread:false }).unwrap();
        store.add_session(&Session {id:"session".into(),workspace_id:"ws".into(),agent_id:"claude".into(),acp_session_id:None,title:String::new(),created_at:0,model:None,effort:None,parent_session_id:None}).unwrap();
        let delivered = Arc::new(Mutex::new(Vec::new()));
        let sink = delivered.clone();
        let emitter = Emitter { store:store.clone(), sink:Arc::new(move |event| sink.lock().push(event)) };
        let question = Event::CloudEvent {session_id:"session".into(),seq:1,event:json!({"type":"question","sessionId":"session","requestId":"q","message":"Proceed?","schema":{}})};
        emitter.emit_remote(question.clone());
        emitter.emit_remote(question);
        assert_eq!(store.inbox().unwrap().len(),1);
        assert_eq!(delivered.lock().iter().filter(|e|matches!(e,Event::InboxUpdated {..})).count(),1);
        store.recover_inbox().unwrap();
        emitter.emit_remote(Event::CloudConnection {session_id:"session".into(),connected:false,error:Some("Device offline; cloud task may still be running".into())});
        assert_eq!(store.inbox().unwrap().len(),1);
        assert!(store.events("session").unwrap().is_empty());
        emitter.emit_remote(Event::CloudEvent {session_id:"session".into(),seq:2,event:json!({"type":"questionResolved","sessionId":"session","requestId":"q"})});
        assert!(store.inbox().unwrap().is_empty());
        // Stores used without Core/Cloud must still remove repositories safely.
        store.remove_repo("repo").unwrap();
        assert!(store.repos().unwrap().is_empty());
    }
}
