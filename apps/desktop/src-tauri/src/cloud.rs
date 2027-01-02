//! Optional cloud commands; authentication and transport remain in core.
use super::{err, unsent, App, Res};
use serde_json::Value;
use suneiro_core::cloud::{CloudAccount, CloudConfig, SignInPage};
use suneiro_core::Workspace;
use tauri::{AppHandle, Manager, State};

#[tauri::command]
pub async fn cloud_recovery_preview(
    app: State<'_, App>,
    workspace_id: String,
) -> Res<suneiro_core::cloud::CloudRecoveryPreview> {
    app.core
        .cloud_recovery_preview(&workspace_id)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn cloud_request_recovery(
    app: State<'_, App>,
    workspace_id: String,
    request: suneiro_core::cloud::CloudRecoveryConfirmation,
) -> Res<suneiro_core::cloud::CloudRecoveryState> {
    app.core
        .cloud_request_recovery(&workspace_id, request)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn cloud_recovery_status(
    app: State<'_, App>,
    workspace_id: String,
) -> Res<suneiro_core::cloud::CloudRecoveryState> {
    app.core
        .cloud_recovery_status(&workspace_id)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn cloud_give_up(
    app: State<'_, App>,
    session_id: String,
    operation: String,
) -> Res<Option<Vec<String>>> {
    app.core
        .cloud_give_up(&session_id, &operation)
        .await
        .map_err(err)
}

/// Root in Suneiro Cloud, apart from `root_chat`. `view` is the one that `cloud_root_open` gave the window.
#[tauri::command]
pub async fn cloud_root_open(app: State<'_, App>) -> Res<Option<suneiro_core::cloud::CloudRootView>> {
    app.core.cloud_root_open().await.map_err(err)
}
#[tauri::command]
pub async fn cloud_root_read(app: State<'_, App>, view: String) -> Res<suneiro_core::cloud::CloudRootPage> {
    app.core.cloud_root_read(&view).await.map_err(err)
}
#[tauri::command]
pub async fn cloud_root_send(
    app: State<'_, App>,
    view: String,
    text: String,
    seen: suneiro_core::cloud::CloudRootConsent,
    operation: String,
    again: bool,
) -> Result<(), Value> {
    app.core.cloud_root_send(&view, &text, &seen, &operation, again).await.map_err(unsent)
}
#[tauri::command]
pub async fn cloud_root_lookup(
    app: State<'_, App>,
    view: String,
    operation: String,
) -> Res<suneiro_core::cloud::CloudRootLookup> {
    app.core.cloud_root_lookup(&view, &operation).await.map_err(err)
}
#[tauri::command]
pub async fn cloud_root_model(
    app: State<'_, App>,
    view: String,
    model: String,
    payer: Option<String>,
) -> Res<()> {
    app.core.cloud_root_model(&view, &model, payer.as_deref()).await.map_err(err)
}

#[tauri::command]
pub fn cloud_config(app: State<'_, App>) -> CloudConfig {
    app.core.cloud_config()
}

#[tauri::command]
pub async fn cloud_bootstrap(app: State<'_, App>) -> Res<CloudConfig> {
    app.core.cloud_bootstrap().await.map_err(err)
}

#[tauri::command]
pub async fn configure_cloud_session(
    app: State<'_, App>,
    session_id: String,
    agent_id: String,
    model: Option<String>,
    effort: Option<String>,
) -> Res<suneiro_core::Session> {
    app.core
        .configure_cloud_session(&session_id, &agent_id, model, effort)
        .await
        .map_err(err)
}
#[tauri::command]
pub async fn cloud_begin_repository_connection(
    app: State<'_, App>,
    permissions: Vec<String>,
    ttl_seconds: Option<u64>,
) -> Res<Value> {
    app.core
        .cloud_begin_repository_connection(permissions, ttl_seconds)
        .await
        .map_err(err)
}
#[tauri::command]
pub async fn cloud_repository_connection(app: State<'_, App>, consent_id: String) -> Res<Value> {
    app.core
        .cloud_repository_connection(&consent_id)
        .await
        .map_err(err)
}
#[tauri::command]
pub async fn cloud_register_public_repository(app: State<'_, App>, url: String) -> Res<Value> {
    app.core
        .cloud_register_public_repository(&url)
        .await
        .map_err(err)
}
#[tauri::command]
pub fn save_cloud_config(app: State<'_, App>, config: CloudConfig) -> Res<()> {
    app.core.save_cloud_config(&config).map_err(err)
}
#[tauri::command]
pub fn cloud_account(app: State<'_, App>) -> CloudAccount {
    app.core.cloud_account()
}
/// Which page to open in the browser; `cloud_finish_sign_in` waits for its answer.
#[tauri::command]
pub async fn cloud_begin_sign_in(app: State<'_, App>, create: bool) -> Res<SignInPage> {
    app.core.cloud_begin_sign_in(create).await.map_err(err)
}
#[tauri::command]
pub async fn cloud_finish_sign_in(
    handle: AppHandle,
    app: State<'_, App>,
    id: String,
) -> Res<CloudAccount> {
    let account = app.core.cloud_finish_sign_in(&id).await.map_err(err)?;
    // The person is still looking at the browser.
    if let Some(window) = handle.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
    Ok(account)
}
#[tauri::command]
pub fn cloud_cancel_sign_in(app: State<'_, App>, id: String) {
    app.core.cloud_cancel_sign_in(&id)
}
#[tauri::command]
pub fn cloud_sign_out(app: State<'_, App>) -> Res<()> {
    app.core.cloud_sign_out().map_err(err)
}
#[tauri::command]
pub async fn cloud_capabilities(app: State<'_, App>) -> Res<Value> {
    app.core.cloud_capabilities().await.map_err(err)
}
#[tauri::command]
pub async fn create_cloud_workspace(
    app: State<'_, App>,
    repo_id: String,
    branch: Option<String>,
    pr: Option<u64>,
) -> Res<Workspace> {
    app.core
        .create_cloud_workspace(&repo_id, branch.as_deref(), pr)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn cloud_connections(app: State<'_, App>) -> Res<Value> {
    app.core.cloud_connections().await.map_err(err)
}

#[tauri::command]
pub async fn cloud_refresh(app: State<'_, App>) -> Res<()> {
    app.core.cloud_refresh().await.map_err(err)
}
#[tauri::command]
pub async fn cloud_connect_provider(
    app: State<'_, App>,
    family: String,
    provider: String,
    api_key: String,
) -> Res<Value> {
    app.core
        .cloud_connect_provider(&family, &provider, &api_key)
        .await
        .map_err(err)
}
#[tauri::command]
pub async fn cloud_disconnect_provider(app: State<'_, App>, family: String) -> Res<()> {
    app.core
        .cloud_disconnect_provider(&family)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn cloud_set_machine_size(app: State<'_, App>, size: String) -> Res<Value> {
    app.core.cloud_set_machine_size(&size).await.map_err(err)
}

#[tauri::command]
pub async fn cloud_pick_machine(
    app: State<'_, App>,
    session_id: String,
    size: Option<String>,
) -> Res<()> {
    app.core
        .cloud_pick_machine(&session_id, size.as_deref())
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn cloud_workspace_state(app: State<'_, App>, workspace_id: String) -> Res<Value> {
    app.core
        .cloud_workspace_state(&workspace_id)
        .await
        .map_err(err)
}
#[tauri::command]
pub async fn cloud_saved_changes(
    app: State<'_, App>,
    workspace_id: String,
) -> Res<Option<suneiro_core::cloud::SavedChanges>> {
    app.core
        .cloud_saved_changes(&workspace_id)
        .await
        .map_err(err)
}
#[tauri::command]
pub async fn cloud_workspace_operation(
    app: State<'_, App>,
    workspace_id: String,
    request: Value,
) -> Res<Value> {
    app.core
        .cloud_workspace_operation(&workspace_id, request)
        .await
        .map_err(err)
}
#[tauri::command]
pub async fn cloud_publish_step(
    app: State<'_, App>,
    workspace_id: String,
    request: Value,
    operation: String,
) -> Res<Value> {
    app.core
        .cloud_publish_step(&workspace_id, request, &operation)
        .await
        .map_err(err)
}
#[tauri::command]
pub async fn cloud_publish_check(app: State<'_, App>, workspace_id: String) -> Res<Value> {
    app.core
        .cloud_publish_check(&workspace_id)
        .await
        .map_err(err)
}
#[tauri::command]
pub async fn cloud_publish_command(
    app: State<'_, App>,
    workspace_id: String,
    command_id: String,
    wait: bool,
) -> Res<Value> {
    app.core
        .cloud_publish_command(&workspace_id, &command_id, wait)
        .await
        .map_err(err)
}
#[tauri::command]
pub async fn cloud_checkpoints(app: State<'_, App>, workspace_id: String) -> Res<Value> {
    app.core.cloud_checkpoints(&workspace_id).await.map_err(err)
}
#[tauri::command]
pub async fn cloud_command(
    app: State<'_, App>,
    workspace_id: String,
    command_id: String,
) -> Res<Value> {
    app.core
        .cloud_command(&workspace_id, &command_id)
        .await
        .map_err(err)
}

#[tauri::command]
pub async fn cloud_repository_access(app: State<'_, App>, repo_id: String) -> Res<Value> {
    app.core
        .cloud_repository_access(&repo_id)
        .await
        .map_err(err)
}
#[tauri::command]
pub async fn cloud_connect_repository(app: State<'_, App>, repo_id: String) -> Res<String> {
    app.core
        .cloud_connect_repository(&repo_id)
        .await
        .map_err(err)
}
#[tauri::command]
pub async fn create_related_cloud_workspace(
    app: State<'_, App>,
    parent_session_id: String,
    relation: String,
    agent_id: Option<String>,
    model: Option<String>,
    effort: Option<String>,
) -> Res<Workspace> {
    app.core
        .create_related_cloud_workspace(
            &parent_session_id,
            &relation,
            agent_id.as_deref(),
            model,
            effort,
        )
        .await
        .map_err(err)
}
