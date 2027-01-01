#![cfg(unix)]
//! The user's MCP servers reach a chat's agent at its start, a change reaches it with the
//! next message, and what the agent says about a server keeps its secrets.
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Arc, time::Duration};
use suneiro_core::{
    cloud::TokenVault,
    delegation::{Isolation, Relation, TaskRequest},
    mcp::Input,
    AgentDef, Core, Event, Repo, Workspace,
};

#[derive(Default)]
struct Memory(Mutex<HashMap<String, String>>);
impl TokenVault for Memory {
    fn load(&self, key: &str) -> anyhow::Result<Option<String>> {
        Ok(self.0.lock().get(key).cloned())
    }
    fn save(&self, key: &str, secret: &str) -> anyhow::Result<()> {
        self.0.lock().insert(key.into(), secret.into());
        Ok(())
    }
    fn remove(&self, key: &str) -> anyhow::Result<()> {
        self.0.lock().remove(key);
        Ok(())
    }
}

struct App {
    core: Arc<Core>,
    log: Arc<Mutex<Vec<Event>>>,
    dir: tempfile::TempDir,
}
impl App {
    fn new() -> Self {
        std::env::set_var("SUNEIRO_NO_AI_TITLES", "1");
        let dir = tempfile::tempdir().unwrap();
        let log: Arc<Mutex<Vec<Event>>> = Arc::default();
        let sink = log.clone();
        let core = Core::new(&dir.path().join("data"), Arc::new(move |event| sink.lock().push(event))).unwrap();
        core.mcp.set_vault(Arc::new(Memory::default()));
        core.agents.register(AgentDef {
            id: "fake".into(),
            name: "Fake".into(),
            command: "node".into(),
            args: vec![concat!(env!("CARGO_MANIFEST_DIR"), "/tests/mcp_agent.mjs").into()],
        });
        let path = dir.path().display().to_string();
        core.store.add_repo(&Repo { id: "r".into(), name: "r".into(), path: path.clone(), default_branch: "main".into() }).unwrap();
        core.store
            .add_workspace(&Workspace {
                id: "w".into(), repo_id: "r".into(), name: "w".into(), branch: "b".into(), base_branch: "main".into(), path,
                status: "ready".into(), created_at: 0, title: "t".into(), archived_at: None, delete_at: None, unread: false,
            })
            .unwrap();
        Self { core, log, dir }
    }
    fn save(&self, name: &str, kind: &str, address: &str, values: Value) -> String {
        let input: Input = serde_json::from_value(json!({"id": null, "name": name, "kind": kind, "address": address, "values": values})).unwrap();
        self.core.mcp.save(input).unwrap().pop().unwrap().id
    }
    /// What the agent's process got at its last start, and its model at the last prompt.
    fn seen(&self, key: &str) -> Value {
        std::fs::read(self.dir.path().join("agent.json")).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()).map(|v| v[key].clone()).unwrap_or_default()
    }
    async fn idle(&self) {
        until("the agent", || self.log.lock().iter().any(|e| matches!(e, Event::SessionState { state, .. } if state == "idle"))).await;
    }
    async fn ask(&self, chat: &str) {
        until("the chat to rest", || !self.core.agents.is_running(chat)).await;
        self.log.lock().clear();
        self.core.agents.prompt(chat, "hello".into()).unwrap();
        until("the turn", || {
            let log = self.log.lock();
            assert!(!log.iter().any(|e| matches!(e, Event::SessionState { error: Some(_), .. })), "the turn failed");
            log.iter().any(|e| matches!(e, Event::TurnEnd { .. }))
        })
        .await;
    }
}

async fn until(what: &str, done: impl Fn() -> bool) {
    for _ in 0..800 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("timed out waiting for {what}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_change_reaches_the_chat_with_its_next_message_and_its_model_stays() {
    let app = App::new();
    let one = app.save("one", "command", "one-server", json!({}));
    let chat = app.core.create_session("w", "fake", None, None).unwrap().id;
    app.idle().await;
    assert_eq!(app.seen("servers"), json!(["one"]));
    app.core.agents.set_config(&chat, "model", json!("smart")).await.unwrap();

    // Before the first message there is no conversation to resume.
    let two = app.save("two", "http", "https://example.com/mcp", json!({}));
    app.ask(&chat).await;
    assert_eq!((app.seen("servers"), app.seen("prompted")), (json!(["one", "two"]), json!("smart")));
    let conversation = app.core.store.session(&chat).unwrap().acp_session_id;

    // An edit and a removal: each time another process of the agent, which begins with "fast".
    let edit = json!({"id": two, "name": "two-b", "kind": "http", "address": null, "values": {}});
    app.core.mcp.save(serde_json::from_value(edit).unwrap()).unwrap();
    app.ask(&chat).await;
    assert_eq!((app.seen("servers"), app.seen("prompted")), (json!(["one", "two-b"]), json!("smart")));
    app.core.mcp.remove(&one).unwrap();
    app.ask(&chat).await;
    assert_eq!((app.seen("servers"), app.seen("prompted")), (json!(["two-b"]), json!("smart")));
    assert_eq!(app.core.store.session(&chat).unwrap().acp_session_id, conversation, "the same conversation goes on");
    app.core.shutdown();
}

/// Made up; each in another place of a server's entry.
const MADE_UP: [&str; 6] = ["made-up-path-11", "made-up-query-22", "made-up-header-33", "made-up-arg-44", "made-up-flag-55", "made-up-env-66"];
/// Also made up, and like ordinary words.
const WORDS: [&str; 3] = ["examplekey", "qwxyz", "vbnmk"];

fn assert_hidden(app: &App, what: &str) {
    let said = app.log.lock().iter().map(|e| serde_json::to_string(e).unwrap()).collect::<Vec<_>>().join("\n");
    assert!(said.contains("[hidden]"), "{what}: nothing was said");
    let data = app.dir.path().join("data");
    let files = std::fs::read_dir(data).unwrap().flatten().filter(|f| f.path().is_file()).map(|f| std::fs::read(f.path()).unwrap());
    for bytes in files.chain([said.into_bytes()]) {
        let text = String::from_utf8_lossy(&bytes).to_lowercase();
        assert!(!text.contains("rejected abc") && !text.contains("rejected 123456"));
        // Also no half of one.
        for secret in MADE_UP.iter().flat_map(|s| [*s, &s[8..]]).chain(WORDS) {
            assert!(!text.contains(secret), "{what}: {secret}");
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_normal_answer_is_shown_as_the_agent_wrote_it() {
    let app = App::new();
    let folder = app.dir.path().display().to_string();
    app.save("files", "command", &format!("npx -y files-server '{folder}'"), json!({"NODE_ENV": "production", "RETRIES": "3", "TOKEN": "examplekey"}));
    let chat = app.core.create_session("w", "fake", None, None).unwrap().id;
    app.idle().await;
    app.log.lock().clear();
    let text = format!("Deployed 3 files to production: see {folder}/notes.md and https://example.com/docs.");
    app.core.agents.prompt(&chat, text.clone()).unwrap();
    until("the turn", || app.log.lock().iter().any(|e| matches!(e, Event::TurnEnd { .. }))).await;
    let said = app.log.lock().iter().find_map(|e| match e {
        Event::SessionUpdate { update, .. } => update["content"]["text"].as_str().map(str::to_owned),
        _ => None,
    });
    assert_eq!(said, Some(text));
    app.core.shutdown();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn what_an_agent_says_about_a_server_keeps_its_secrets() {
    for kind in ["http", "command"] {
        for what in ["in-error", "in-stderr", "in-chat", "late"] {
            let name = format!("{kind} {what}");
            let app = App::new();
            let parent = app.core.create_session("w", "fake", None, None).unwrap().id;
            app.idle().await;
            app.log.lock().clear();
            if kind == "http" {
                app.save(what, kind, "https://example.com/Made-Up-Path-11/mcp?key=made-up-query-22", json!({"Authorization": "Bearer made-up-header-33", "X-Key": "examplekey", "X-Pin": "123456"}));
            } else {
                app.save(what, kind, "npx -y made-up-arg-44 --token=made-up-flag-55", json!({"TOKEN": "abc", "LONG": "made-up-env-66", "PIN": "vbnmk"}));
            }
            let task = TaskRequest {
                request_key: "k".into(),
                relation: Relation::Child,
                isolation: Isolation::SameWorkspace,
                base: Default::default(),
                agent_id: "fake".into(),
                model: None,
                effort: None,
                brief: "work".into(),
                acceptance_criteria: "done".into(),
                selected_context: String::new(),
            };
            let task = app.core.delegate(&parent, task).await.unwrap();
            if ["in-chat", "late"].contains(&what) {
                until("the turn", || app.log.lock().iter().any(|e| matches!(e, Event::TurnEnd { .. }))).await;
                if what == "late" {
                    let warnings: Vec<_> = app.log.lock().iter().filter_map(|e| match e {
                        Event::SessionUpdate { update, .. } => update["content"]["text"].as_str().filter(|s| s.starts_with("rejected ")).map(str::to_owned),
                        _ => None,
                    }).collect();
                    assert_eq!(warnings.len(), 3);
                    assert!(warnings.iter().all(|s| s == "rejected [hidden]" || s == "rejected Bearer [hidden]"));
                }
            } else {
                // What the parent's model reads.
                until("the report", || app.core.delegation.status(&parent, &task.id).unwrap().report.is_some()).await;
                let report = app.core.delegation.status(&parent, &task.id).unwrap().report.unwrap();
                assert!(report.contains("[hidden]"), "{name}: {report}");
                for secret in MADE_UP.iter().chain(&WORDS) {
                    assert!(!report.to_lowercase().contains(secret), "{name}: {report}");
                }
            }
            app.core.shutdown();
            assert_hidden(&app, &name);
        }
    }
}
