//! cargo run -p suneiro-core --example computer_smoke -- <agent> <model or -> <prompt file>
//! Real agent in a disposable repository with the computer-use grant from
//! `SUNEIRO_COMPUTER_SESSION`. Prints one JSON line per tool call, the reply and
//! the turn end. Normally started by `scripts/computer-smoke/run.mjs`, which
//! shares a fixture tab in a real Chrome. Uses the existing login; billed.
use std::{collections::HashMap, sync::Arc, time::Duration};

use anyhow::{bail, ensure, Context, Result};
use parking_lot::Mutex;
use serde_json::{json, Value};
use suneiro_core::{git::git, Core, Event, Repo, Session, Workspace};

#[tokio::main]
async fn main() -> Result<()> {
    std::env::set_var("SUNEIRO_NO_AI_TITLES", "1");
    let args: Vec<String> = std::env::args().skip(1).collect();
    ensure!(args.len() == 3, "usage: computer_smoke <agent> <model or -> <prompt file>");
    let session = std::env::var("SUNEIRO_COMPUTER_SESSION").context("SUNEIRO_COMPUTER_SESSION")?;
    let prompt = std::fs::read_to_string(&args[2])?;
    let model = Some(args[1].clone()).filter(|model| model != "-");
    let dir = tempfile::tempdir()?;
    let repo = dir.path().join("repo");
    std::fs::create_dir(&repo)?;
    git(&repo, &["init", "-b", "main"]).await?;
    git(&repo, &["-c", "user.name=Smoke", "-c", "user.email=smoke@example.invalid", "commit", "--allow-empty", "-m", "fixture"]).await?;
    let events: Arc<Mutex<Vec<Event>>> = Arc::default();
    let sink = events.clone();
    let core = Core::new(&dir.path().join("data"), Arc::new(move |event| sink.lock().push(event)))?;
    let path = repo.display().to_string();
    core.store.add_repo(&Repo { id: "r".into(), name: "smoke".into(), path: path.clone(), default_branch: "main".into() })?;
    core.store.add_workspace(&Workspace {
        id: "w".into(), repo_id: "r".into(), name: "smoke".into(), branch: "main".into(), base_branch: "main".into(),
        path, status: "ready".into(), created_at: 0, title: "Computer smoke".into(), archived_at: None, unread: false,
    })?;
    core.store.add_session(&Session {
        id: session.clone(), workspace_id: "w".into(), agent_id: args[0].clone(), acp_session_id: None,
        title: "Computer smoke".into(), created_at: 0, model: model.clone(), effort: None, parent_session_id: None,
    })?;
    core.agents.preset(&session, false, model, None)?;
    core.agents.prompt(&session, prompt)?;
    let mut calls: HashMap<String, Value> = HashMap::new();
    let mut text = String::new();
    let deadline = std::time::Instant::now() + Duration::from_secs(600);
    while std::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(50)).await;
        for event in std::mem::take(&mut *events.lock()) {
            match event {
                Event::SessionUpdate { update, .. } => match update["sessionUpdate"].as_str() {
                    Some("agent_message_chunk") => text.push_str(update["content"]["text"].as_str().unwrap_or("")),
                    Some("tool_call" | "tool_call_update") => {
                        let id = update["toolCallId"].as_str().unwrap_or("").to_owned();
                        let call = calls.entry(id).or_insert_with(|| json!({}));
                        for key in ["title", "kind", "status", "rawInput", "rawOutput", "content"] {
                            if !update[key].is_null() {
                                call[key] = update[key].clone();
                            }
                        }
                        if matches!(update["status"].as_str(), Some("completed" | "failed")) {
                            println!("{}", json!({"tool": call}));
                        }
                    }
                    _ => {}
                },
                Event::TurnEnd { stop_reason, .. } => {
                    println!("{}", json!({"reply": text.trim(), "stopReason": stop_reason, "model": core.store.session(&session)?.model}));
                    core.shutdown();
                    return Ok(());
                }
                Event::SessionState { state, error: Some(error), .. } if state == "error" => bail!(error),
                _ => {}
            }
        }
    }
    core.shutdown();
    bail!("timed out")
}
