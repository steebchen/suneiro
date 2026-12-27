//! The app side of the real-Chrome checks in `scripts/computer-smoke`, which start
//! it: a disposable repository with one chat whose Chrome switch is on.
//!   computer_smoke <agent> <model or -> <prompt file>   a real agent; its login, billed
//!   computer_smoke --tools                              no model: each stdin line is a tool
//!     call, or `off`, `on` or `cancel`
//! Prints one JSON line per status change, tool call, reply and turn end. Like the
//! app, this executable is also the MCP server and the host Chrome starts.
use std::{collections::HashMap, io::BufRead, sync::Arc, time::Duration};

use anyhow::{bail, ensure, Result};
use parking_lot::Mutex;
use serde_json::{json, Value};
use suneiro_core::{computer_use, git::git, AgentDef, Core, Event, Repo, Session, Workspace};

const CHAT: &str = "chat";

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let runtime = tokio::runtime::Runtime::new()?;
    let result = match computer_use::cli_args(&args) {
        Some(args) => runtime.block_on(computer_use::run_cli(args)),
        None => runtime.block_on(run(args)),
    };
    if let Err(error) = &result {
        eprintln!("{error:#}");
    }
    // A blocked stdin read must not hold the process.
    std::process::exit(i32::from(result.is_err()));
}

async fn run(args: Vec<String>) -> Result<()> {
    std::env::set_var("SUNEIRO_NO_AI_TITLES", "1");
    let tools = args.first().is_some_and(|arg| arg == "--tools");
    ensure!(tools || args.len() == 3, "usage: computer_smoke <agent> <model or -> <prompt file> | --tools");
    let model = args.get(1).cloned().filter(|model| model != "-");
    let dir = tempfile::tempdir()?;
    let repo = dir.path().join("repo");
    std::fs::create_dir(&repo)?;
    git(&repo, &["init", "-b", "main"]).await?;
    git(&repo, &["-c", "user.name=Smoke", "-c", "user.email=smoke@example.invalid", "commit", "--allow-empty", "-m", "fixture"]).await?;
    let events: Arc<Mutex<Vec<Event>>> = Arc::default();
    let sink = events.clone();
    let core = Core::new(&dir.path().join("data"), Arc::new(move |event| sink.lock().push(event)))?;
    core.agents.register(AgentDef {
        id: "tools".into(),
        name: "Tools".into(),
        command: "node".into(),
        args: vec![concat!(env!("CARGO_MANIFEST_DIR"), "/tests/chrome_agent.mjs").into()],
    });
    let path = repo.display().to_string();
    core.store.add_repo(&Repo { id: "r".into(), name: "smoke".into(), path: path.clone(), default_branch: "main".into() })?;
    core.store.add_workspace(&Workspace {
        id: "w".into(), repo_id: "r".into(), name: "smoke".into(), branch: "main".into(), base_branch: "main".into(),
        path, status: "ready".into(), created_at: 0, title: "Computer smoke".into(), archived_at: None, delete_at: None, unread: false,
    })?;
    core.store.add_session(&Session {
        id: CHAT.into(), workspace_id: "w".into(), agent_id: if tools { "tools".into() } else { args[0].clone() }, acp_session_id: None,
        title: "Test the task app".into(), created_at: 0, model: model.clone(), effort: None, parent_session_id: None,
    })?;
    core.set_chrome_executable(&std::env::current_exe()?, None)?;
    core.set_chrome(CHAT, true)?;
    if tools {
        let core = core.clone();
        std::thread::spawn(move || {
            let runtime = tokio::runtime::Runtime::new().unwrap();
            let _guard = runtime.enter();
            for line in std::io::stdin().lock().lines().map_while(Result::ok) {
                let done = match line.as_str() {
                    "off" => core.set_chrome(CHAT, false),
                    "on" => core.set_chrome(CHAT, true),
                    "cancel" => runtime.block_on(core.agents.cancel(CHAT)),
                    call => core.agents.prompt(CHAT, call.into()),
                };
                if let Err(error) = done {
                    println!("{}", json!({"reply": format!("error:{error:#}")}));
                }
            }
            std::process::exit(0);
        });
    } else {
        // Wait for the tab, as a person would before sending.
        while !core.chrome.status().is_some_and(|status| status.origin.is_some()) {
            print_status(&events);
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        core.agents.preset(CHAT, false, model, None)?;
        core.agents.prompt(CHAT, std::fs::read_to_string(&args[2])?)?;
    }
    let mut calls: HashMap<String, Value> = HashMap::new();
    let mut text = String::new();
    let started = std::time::Instant::now();
    while started.elapsed() < Duration::from_secs(900) {
        tokio::time::sleep(Duration::from_millis(20)).await;
        // Not in the `for` itself: that would hold the lock while handling, and shutdown emits too.
        let batch = std::mem::take(&mut *events.lock());
        for event in batch {
            match event {
                Event::Chrome { status } => println!("{}", json!({"status": status})),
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
                    println!("{}", json!({"reply": std::mem::take(&mut text).trim(), "stopReason": stop_reason, "model": core.store.session(CHAT)?.model}));
                    if !tools {
                        core.shutdown();
                        return Ok(());
                    }
                }
                Event::SessionState { state, error: Some(error), .. } if state == "error" => {
                    ensure!(tools, error);
                    println!("{}", json!({"reply": format!("error:{error}")}));
                }
                _ => {}
            }
        }
    }
    core.shutdown();
    bail!("timed out")
}
fn print_status(events: &Mutex<Vec<Event>>) {
    events.lock().retain(|event| {
        if let Event::Chrome { status } = event {
            println!("{}", json!({"status": status}));
            return false;
        }
        true
    });
}
