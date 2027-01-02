//! cargo run -p suneiro-core --example mcp -- <repo> <agent> [model]
//! Saves a local and a remote MCP server, asks a real agent for the word of each,
//! then removes both and asks again in the same chat.
use std::collections::HashMap;
use std::io::BufRead;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use serde_json::json;
use suneiro_core::{cloud::TokenVault, Core, Event};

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

async fn ask(core: &Arc<Core>, events: &Mutex<Vec<Event>>, chat: &str, text: &str) -> anyhow::Result<String> {
    while core.agents.is_running(chat) {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    events.lock().clear();
    core.agents.prompt(chat, text.into())?;
    let mut reply = String::new();
    for _ in 0..1800 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        for event in std::mem::take(&mut *events.lock()) {
            match event {
                Event::SessionUpdate { update, .. } if update["sessionUpdate"] == "agent_message_chunk" => reply.push_str(update["content"]["text"].as_str().unwrap_or("")),
                Event::SessionUpdate { update, .. } if update["sessionUpdate"] == "tool_call" => println!("  tool call: {}", update["title"]),
                Event::SessionUpdate { update, .. } if update["sessionUpdate"] == "tool_call_update" && update["status"] == "completed" => reply.push_str(&format!("[{}]", update["content"])),
                Event::SessionState { error: Some(error), .. } => anyhow::bail!("agent error: {error}"),
                Event::TurnEnd { .. } => return Ok(reply),
                _ => {}
            }
        }
    }
    anyhow::bail!("timed out")
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    std::env::set_var("SUNEIRO_NO_AI_TITLES", "1");
    let a: Vec<String> = std::env::args().skip(1).collect();
    let script = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/mcp_word.mjs");
    let mut remote = Command::new("node").args([script, "--http"]).stdout(Stdio::piped()).spawn()?;
    let mut url = String::new();
    std::io::BufReader::new(remote.stdout.take().expect("piped")).read_line(&mut url)?;

    let data = tempfile::tempdir()?;
    let events: Arc<Mutex<Vec<Event>>> = Arc::default();
    let sink = events.clone();
    let core = Core::new(data.path(), Arc::new(move |e| sink.lock().push(e)))?;
    core.mcp.set_vault(Arc::new(Memory::default()));
    let mut settings = core.settings();
    settings.workspaces_root = data.path().join("ws").to_string_lossy().into();
    core.save_settings(&settings)?;
    core.mcp.save(serde_json::from_value(json!({"id": null, "name": "local-word", "kind": "command", "address": format!("node '{script}'"), "values": {"WORD": "tangerine"}}))?)?;
    let servers = core.mcp.save(serde_json::from_value(json!({"id": null, "name": "remote-word", "kind": "http", "address": url.trim(), "values": {"X-Word": "marmalade"}}))?)?;

    let repo = core.add_repo(&a[0]).await?;
    let ws = core.create_workspace(&repo.id).await?;
    let chat = core.create_session(&ws.id, &a[1], a.get(2).cloned(), None)?.id;
    let result = async {
        let with = ask(&core, &events, &chat, "Call the tool `word` of the MCP server local-word and the tool `word` of the MCP server remote-word. Reply with only the two words.").await?;
        println!("WITH: {}", with.trim());
        for server in &servers {
            core.mcp.remove(&server.id)?;
        }
        let without = ask(&core, &events, &chat, "Call both tools again now. If they are gone, don't look for the words anywhere else and reply with only: gone").await?;
        println!("AFTER REMOVAL: {}", without.trim());
        anyhow::ensure!(with.contains("tangerine") && with.contains("marmalade"), "a tool was not called");
        anyhow::ensure!(!without.contains("tangerine") && !without.contains("marmalade"), "the tools are still there");
        Ok(())
    }
    .await;
    core.archive_workspace(&ws.id).await?;
    core.shutdown();
    let _ = remote.kill();
    result
}
