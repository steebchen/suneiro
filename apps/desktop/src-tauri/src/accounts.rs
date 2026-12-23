use std::collections::HashMap;

use crate::{err, App, Res};
use suneiro_core::accounts::{Account, SignIn};
use tauri::State;

#[tauri::command]
pub fn accounts(app: State<'_, App>, provider: String) -> Res<Vec<Account>> {
    app.core.accounts.list(&provider).map_err(err)
}
#[tauri::command]
pub fn session_accounts(app: State<'_, App>) -> HashMap<String, String> {
    app.core.session_accounts()
}
#[tauri::command]
pub async fn refresh_accounts(app: State<'_, App>, provider: String) -> Res<Vec<Account>> {
    app.core.refresh_accounts(&provider).await.map_err(err)
}
#[tauri::command]
pub fn begin_sign_in(app: State<'_, App>, provider: String, account_id: Option<String>) -> Res<SignIn> {
    app.core.begin_sign_in(&provider, account_id.as_deref()).map_err(err)
}
#[tauri::command]
pub async fn finish_sign_in(app: State<'_, App>, provider: String, account_id: String) -> Res<Vec<Account>> {
    app.core.finish_sign_in(&provider, &account_id).await.map_err(err)
}
#[tauri::command]
pub fn order_accounts(app: State<'_, App>, provider: String, account_ids: Vec<String>) -> Res<Vec<Account>> {
    app.core.order_accounts(&provider, &account_ids).map_err(err)
}
#[tauri::command]
pub async fn sign_out_account(app: State<'_, App>, provider: String, account_id: String) -> Res<Vec<Account>> {
    app.core.sign_out_account(&provider, &account_id).await.map_err(err)
}
