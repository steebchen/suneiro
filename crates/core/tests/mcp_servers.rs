#![cfg(unix)]
//! The user's MCP servers reach a chat's agent at its start, and a change reaches it with the next message.
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::{collections::HashMap, path::Path, sync::Arc, time::Duration};
use suneiro_core::{cloud::TokenVault, mcp::Input, AgentDef, Core, Event, Repo, Workspace};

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

async fn until(what: &str, done: impl Fn() -> bool) {
    for _ in 0..800 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("timed out waiting for {what}");
}

/// The servers the agent's process got at its last start.
fn servers(dir: &Path) -> Value {
    std::fs::read(dir.join("agent.json")).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()).map(|v| v["servers"].clone()).unwrap_or_default()
}

fn server(name: &str, kind: &str, address: &str) -> Input {
    serde_json::from_value(json!({"id": null, "name": name, "kind": kind, "address": address, "values": {}})).unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_change_reaches_the_chat_with_its_next_message() {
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
        args: vec![concat!(env!("CARGO_MANIFEST_DIR"), "/tests/chrome_agent.mjs").into()],
    });
    let path = dir.path().display().to_string();
    core.store.add_repo(&Repo { id: "r".into(), name: "r".into(), path: path.clone(), default_branch: "main".into() }).unwrap();
    core.store
        .add_workspace(&Workspace {
            id: "w".into(), repo_id: "r".into(), name: "w".into(), branch: "b".into(), base_branch: "main".into(), path,
            status: "ready".into(), created_at: 0, title: "t".into(), archived_at: None, delete_at: None, unread: false,
        })
        .unwrap();

    core.mcp.save(server("one", "command", "one-server")).unwrap();
    // This agent doesn't say that it takes remote servers.
    core.mcp.save(server("remote", "http", "https://example.com/mcp")).unwrap();
    let chat = core.create_session("w", "fake", None, None).unwrap().id;
    until("the agent", || log.lock().iter().any(|e| matches!(e, Event::SessionState { state, .. } if state == "idle"))).await;
    assert_eq!(servers(dir.path()), json!(["one"]));

    let ask = |text: &str| {
        log.lock().clear();
        core.agents.prompt(&chat, text.into()).unwrap();
    };
    let ended = || {
        let log = log.lock();
        assert!(!log.iter().any(|e| matches!(e, Event::SessionState { error: Some(_), .. })), "the turn failed");
        log.iter().any(|e| matches!(e, Event::TurnEnd { .. }))
    };
    // Before the first message there is no conversation to resume.
    let list = core.mcp.save(server("two", "command", "two-server")).unwrap();
    ask("hello");
    until("the first turn", ended).await;
    assert_eq!(servers(dir.path()), json!(["one", "two"]));
    until("the chat to rest", || !core.agents.is_running(&chat)).await;
    let conversation = core.store.session(&chat).unwrap().acp_session_id;

    core.mcp.remove(&list[0].id).unwrap();
    ask("again");
    until("the second turn", ended).await;
    assert_eq!(servers(dir.path()), json!(["two"]));
    assert_eq!(core.store.session(&chat).unwrap().acp_session_id, conversation, "the same conversation goes on");
    core.shutdown();
}
