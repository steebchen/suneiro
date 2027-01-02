use std::sync::Arc;

use serde::Serialize;
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelRef {
    pub agent: String,
    pub model: String,
    pub name: String,
}

/// Everything the core reports to the UI. Session events that make up a
/// transcript are also persisted, so the same reducer rebuilds history.
#[derive(Debug, Clone, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Event {
    /// The one chat that may use Chrome right now, or none. Never saved.
    #[cfg(unix)]
    Chrome {
        status: Option<crate::computer_use::bridge::Status>,
    },
    CloudRecoveryState {
        session_id: String,
        state: crate::cloud::CloudRecoveryState,
    },
    CloudAccount {
        account: crate::cloud::CloudAccount,
    },
    /// Transport health is separate from the cloud agent's authoritative state.
    CloudConnection {
        session_id: String,
        connected: bool,
        error: Option<String>,
    },
    /// The messages that wait in Suneiro Cloud, after a read of the task or an answer that has the list.
    CloudQueue {
        session_id: String,
        /// None: the cloud keeps none itself (any more).
        items: Option<Vec<Value>>,
        /// Then: what is still in its list, only to be read and deleted.
        #[serde(skip_serializing_if = "Option::is_none")]
        held: Option<Vec<Value>>,
        limit: Option<u64>,
    },
    /// The task is paused, and its files are kept, or not. Comes with every news of such a task, and once when it goes on.
    CloudPause {
        session_id: String,
        task_id: String,
        /// `pausing`, `paused` or `files_gone`. None: it goes on.
        pause: Option<String>,
        /// The task's `pauseReason`, by which the UI chooses the words.
        reason: Option<String>,
        /// Until when its files are there, if the cloud says so.
        kept_until: Option<i64>,
        /// How its last turn failed, for one that ended before its limit: the event's type, time and payload.
        cause: Option<Value>,
    },
    /// A normalized event whose remote sequence was committed before delivery.
    CloudEvent {
        session_id: String,
        seq: u64,
        event: Value,
    },
    SessionUpdate {
        session_id: String,
        update: Value,
    },
    UserMessage {
        session_id: String,
        text: String,
        ts: i64,
        /// Attached images (files in the app's attachments folder).
        #[serde(skip_serializing_if = "Vec::is_empty")]
        images: Vec<String>,
        /// It went into the running turn, whose agent and model answer it.
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        steered: bool,
    },
    /// What the user answered to a question or a permission request. Only for an agent that takes over the chat later: some agents
    /// report no step for it. Never a secret.
    Answered {
        session_id: String,
        about: String,
        answer: String,
    },
    /// Snapshot of the worktree taken right before the last user message was
    /// sent, so the files can be put back to how they were.
    Checkpoint {
        session_id: String,
        commit: String,
    },
    /// The files were restored to the checkpoint taken before a message.
    CheckpointRestored {
        session_id: String,
        commit: String,
        undo: Option<String>,
        ts: i64,
    },
    /// The user chose another model for the chat. A running turn still ends with the one before.
    ModelSwitched {
        session_id: String,
        from: ModelRef,
        to: ModelRef,
        ts: i64,
    },
    TurnEnd {
        session_id: String,
        stop_reason: String,
        ts: i64,
        /// Local chats: the app stopped the turn for a message that goes out in its place. The user pressed no Stop.
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        for_message: bool,
    },
    SessionState {
        session_id: String,
        state: String,
        error: Option<String>,
        /// Cloud tasks only: what the cloud says about the start and the turn.
        #[serde(skip_serializing_if = "Option::is_none")]
        phase: Option<crate::cloud::Phase>,
    },
    /// Cloud tasks only: what is known about a message that got no clear answer, by its key.
    /// `seen`: the last event in the chat that can't be this message.
    MessageLookup {
        session_id: String,
        operation: String,
        seen: u64,
        #[serde(flatten)]
        lookup: crate::cloud::Lookup,
    },
    SessionConfig {
        session_id: String,
        config_options: Value,
    },
    /// Cloud tasks only: what the task says of its pull request, and until when its machine is there at the latest (ms).
    CloudTask {
        session_id: String,
        task_id: String,
        repository_id: String,
        publish: Option<Value>,
        execution_expires_at: Option<i64>,
        ended: bool,
        /// The machine it runs on, by its ID in the capabilities.
        #[serde(skip_serializing_if = "Option::is_none")]
        machine_size: Option<String>,
        /// The last turn, by its ID, if it ended with a question to the user.
        #[serde(skip_serializing_if = "Option::is_none")]
        asks: Option<String>,
        /// Who pays for its model: `ploy_ai`, which is the included one, or `api_key`, the user's own.
        #[serde(skip_serializing_if = "Option::is_none")]
        payer: Option<String>,
        /// The user's choice of another model waits for the next turn: what changes with it (`cloud/model.rs`).
        #[serde(skip_serializing_if = "Option::is_none")]
        switching: Option<Value>,
    },
    /// Cloud chats that haven't started: the machine picked for the task; none: the account's default.
    CloudMachine {
        session_id: String,
        size: Option<String>,
    },
    SessionCapabilities {
        session_id: String,
        capabilities: crate::capabilities::SessionCapabilities,
    },
    /// Accounts of one subscription provider, in the user's order.
    Accounts {
        provider: String,
        accounts: Vec<crate::accounts::Account>,
    },
    /// The account a chat's agent process was started with.
    SessionAccount {
        session_id: String,
        account_id: String,
    },
    /// The chat continues on another account. `limit` names what the account
    /// before ran into; without it the order or a sign-in changed, or a
    /// higher account is available again.
    AccountSwitched {
        session_id: String,
        from: Option<String>,
        to: String,
        limit: Option<String>,
        resets_at: Option<i64>,
        /// Both set when the chat runs on another model than before, e.g.
        /// because the account's plan does not include the chosen one.
        model_from: Option<String>,
        model_to: Option<String>,
        ts: i64,
    },
    SessionTitle {
        session_id: String,
        title: String,
    },

    /// Suneiro-level permission mode: plan (agent asks) or auto-accept everything.
    SessionMode {
        session_id: String,
        plan: bool,
    },
    /// A finished turn's usage (cost filled in or estimated when possible).
    Usage {
        session_id: String,
        usage: crate::usage::PricedUsage,
    },
    PermissionRequest {
        session_id: String,
        request_id: String,
        tool_call: Value,
        options: Value,
    },
    PermissionResolved {
        session_id: String,
        request_id: String,
    },
    /// The agent asks the user something (ACP form elicitation): `schema` is a
    /// JSON Schema object whose properties are the questions.
    Question {
        session_id: String,
        request_id: String,
        message: String,
        schema: Value,
        tool_call_id: Option<String>,
        /// Codex answers on its own after this long.
        auto_resolve_ms: Option<u64>,
    },
    QuestionResolved {
        session_id: String,
        request_id: String,
    },
    WorkspaceStatus {
        workspace_id: String,
        status: String,
    },
    /// What the cloud says about an archived cloud chat. No `delete_at`: it names no date.
    WorkspaceArchive {
        workspace_id: String,
        archived_at: Option<i64>,
        delete_at: Option<i64>,
    },
    /// The cloud has deleted this cloud chat, and nothing of it is left on this device.
    WorkspaceDeleted {
        workspace_id: String,
        session_ids: Vec<String>,
        /// Not at this app's request.
        elsewhere: bool,
        /// It was archived, and its deletion date has come.
        from_archive: bool,
    },
    WorkspaceTitle {
        workspace_id: String,
        title: String,
    },
    /// The workspace's branch was renamed (after its task).
    WorkspaceBranch {
        workspace_id: String,
        branch: String,
    },
    /// Latest PR for the workspace's branch (`null` if none).
    WorkspacePr {
        workspace_id: String,
        pr: Value,
        /// GitHub no longer tells: what was known before is not to be shown or used.
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        refused: bool,
    },
    ScriptOutput {
        workspace_id: String,
        data: String,
    },
    DelegationChanged {
        session_id: String,
        task: crate::delegation::Task,
    },
    WorkspaceAdded {
        workspace: crate::Workspace,
    },
    SessionAdded {
        session: crate::store::Session,
    },
    /// The chat has another agent or model. Its identity and tab hierarchy do not change.
    SessionChanged {
        session: crate::store::Session,
    },
    SessionHierarchyChanged {
        session_id: String,
        parent_session_id: Option<String>,
    },
    SessionRemoved {
        session_id: String,
        workspace_id: String,
    },

    /// Notes to Root that wait until the user writes to it again (loop limit).
    RootStatus {
        held: usize,
    },

    InboxUpdated {
        item: crate::supervision::InboxItem,
    },
    InboxResolved {
        id: String,
    },
    RepoControlsChanged {
        repo_id: String,
        controls: crate::supervision::RepoControls,
    },

    VerificationChanged {
        workspace_id: String,
        run: crate::verification::CheckRun,
    },
}

impl Event {
    /// The session whose transcript this event belongs to, if it should be stored.
    pub fn persist_key(&self) -> Option<&str> {
        match self {
            Event::SessionUpdate { session_id, update } => {
                let kind = update
                    .get("sessionUpdate")
                    .and_then(|k| k.as_str())
                    .unwrap_or("");
                let transient = matches!(kind, "available_commands_update" | "session_info_update");
                (!transient).then_some(session_id)
            }
            Event::UserMessage { session_id, .. }
            | Event::TurnEnd { session_id, .. }
            | Event::Checkpoint { session_id, .. }
            | Event::AccountSwitched { session_id, .. }
            | Event::ModelSwitched { session_id, .. }
            | Event::Answered { session_id, .. }
            | Event::CheckpointRestored { session_id, .. } => Some(session_id),
            Event::SessionState {
                session_id, state, ..
            } if state == "error" => Some(session_id),
            _ => None,
        }
    }
}

pub type Sink = Arc<dyn Fn(Event) + Send + Sync>;
