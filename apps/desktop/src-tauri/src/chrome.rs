use crate::{err, App, Res};
use serde_json::Value;
use tauri::State;

#[tauri::command]
pub fn chrome_info(app: State<'_, App>) -> Res<Value> {
    #[cfg(unix)]
    return serde_json::to_value(app.core.chrome_info()).map_err(|e| err(e.into()));
    #[cfg(not(unix))]
    {
        let _ = app;
        Ok(serde_json::json!({"available": false, "extensionUrl": null, "status": null}))
    }
}
/// Async: the app's socket needs the runtime.
#[tauri::command]
pub async fn set_chrome(app: State<'_, App>, session_id: String, on: bool) -> Res<()> {
    #[cfg(unix)]
    return app.core.set_chrome(&session_id, on).map_err(err);
    #[cfg(not(unix))]
    {
        let _ = (app, session_id, on);
        Err("Chrome is only available on the Mac".into())
    }
}
