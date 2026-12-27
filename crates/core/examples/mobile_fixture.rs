//! Synthetic desktop for mobile transport qualification; never opens user data or an agent.
//! cargo run -p suneiro-core --example mobile_fixture -- /private/fixture-directory
use std::{path::PathBuf, sync::Arc};
use anyhow::{ensure, Result};
use serde_json::json;
use suneiro_core::{Core, Event, Repo, Session, Workspace};

#[tokio::main]
async fn main() -> Result<()> {
    let root = PathBuf::from(std::env::args().nth(1).expect("provide a NEW private fixture directory"));
    ensure!(!root.exists(), "fixture directory must not exist");
    std::fs::create_dir_all(&root)?;
    #[cfg(unix)] {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700))?;
    }
    let data = root.join("data");
    std::fs::create_dir_all(&data)?;
    std::env::set_var("SUNEIRO_MOBILE_BIND", "0.0.0.0:9847");
    std::env::set_var("SUNEIRO_MOBILE_PAIR_FILE", root.join("pair.json"));
    std::env::set_var("SUNEIRO_MOBILE_ENDPOINT", "http://127.0.0.1:9847");
    let core = Core::new(&data, Arc::new(|_| {}))?;
    core.store.add_repo(&Repo { id: "fixture-repo".into(), name: "mobile-fixture".into(), path: root.to_string_lossy().into(), default_branch: "main".into() })?;
    core.store.add_workspace(&Workspace { id: "fixture-workspace".into(), repo_id: "fixture-repo".into(), name: "Mobile transport fixture".into(), branch: "fixture/mobile".into(), base_branch: "main".into(), path: root.to_string_lossy().into(), status: "ready".into(), created_at: 1, title: "Mobile transport fixture".into(), archived_at: None, delete_at: None, unread: false })?;
    for (id, title, parent) in [("fixture-chat", "Hello from your Mac", None), ("fixture-related", "Related chat", Some("fixture-chat"))] {
        core.store.add_session(&Session { id: id.into(), workspace_id: "fixture-workspace".into(), agent_id: "claude".into(), acp_session_id: None, title: title.into(), created_at: 1, model: None, effort: None, parent_session_id: parent.map(str::to_owned) })?;
        core.store.append_event(id, json!({"type":"userMessage","sessionId":id,"text":"Verify encrypted mobile sync with synthetic content only.","ts":1}));
        core.store.append_event(id, json!({"type":"sessionUpdate","sessionId":id,"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Your paired desktop is connected. This is an isolated fixture, not a real agent."}}}));
        suneiro_core::mobile::observe(&core.store, &Event::SessionState { session_id: id.into(), state: "idle".into(), error: None, phase: None });
    }
    println!("Synthetic mobile fixture ready on port 9847. Pairing secret stays in the private pair.json file.");
    tokio::signal::ctrl_c().await?;
    core.shutdown();
    Ok(())
}
