//! Root through the real paths: ACP agent process, stdio MCP server, private
//! socket, SQLite and local worktrees. The scripted Root agent (root_agent.mjs)
//! does whatever it is told, so everything refused here is refused by the host.
#![allow(dead_code)]
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use parking_lot::Mutex;
use serde_json::{json, Value};
use suneiro_core::{
    git,
    root::{FROM_CHATS, FROM_ROOT, ROOT_ID},
    AgentDef, Core, Event, Repo,
};

pub type Log = Arc<Mutex<Vec<Event>>>;
/// Runs once, the moment the next workspace appears.
pub type Hook = Arc<Mutex<Option<Box<dyn FnOnce() + Send>>>>;

pub struct Fixture {
    _tmp: tempfile::TempDir,
    pub core: Arc<Core>,
    pub log: Log,
    pub hook: Hook,
    pub root: PathBuf,
    pub web: Repo,
    pub infra: Repo,
}

pub async fn repo(core: &Core, dir: &Path) -> Repo {
    std::fs::create_dir(dir).unwrap();
    for args in [
        &["init", "-q", "-b", "main"][..],
        &["config", "commit.gpgsign", "false"],
        &["config", "user.email", "test@example.com"],
        &["config", "user.name", "Test"],
        &["commit", "--allow-empty", "-qm", "init"],
    ] {
        git::git(dir, args).await.unwrap();
    }
    core.add_repo(dir.to_str().unwrap()).await.unwrap()
}

/// The app on this data folder, with the scripted agent.
pub fn open(data: &Path, log: &Log) -> Arc<Core> {
    open_with(data, log, &Hook::default())
}

fn open_with(data: &Path, log: &Log, hook: &Hook) -> Arc<Core> {
    std::env::set_var("SUNEIRO_NO_AI_TITLES", "1");
    let (sink, hook) = (log.clone(), hook.clone());
    let sink = move |e: Event| {
        let run = matches!(e, Event::WorkspaceAdded { .. }).then(|| hook.lock().take()).flatten();
        sink.lock().push(e);
        if let Some(run) = run {
            run();
        }
    };
    let core = Core::new(data, Arc::new(sink)).unwrap();
    core.set_delegation_executable(Path::new(env!("CARGO_BIN_EXE_suneiro-delegation-mcp"))).unwrap();
    core.agents.register(AgentDef {
        id: "claude".into(),
        name: "Scripted".into(),
        command: "node".into(),
        args: vec![concat!(env!("CARGO_MANIFEST_DIR"), "/tests/root_agent.mjs").into()],
    });
    core
}

pub async fn fixture() -> Fixture {
    let tmp = tempfile::tempdir().unwrap();
    let (log, hook) = (Log::default(), Hook::default());
    let core = open_with(&tmp.path().join("data"), &log, &hook);
    let mut settings = core.settings();
    settings.workspaces_root = tmp.path().join("ws").to_string_lossy().into();
    settings.rename_branches = false;
    core.save_settings(&settings).unwrap();
    let web = repo(&core, &tmp.path().join("web-shop")).await;
    let infra = repo(&core, &tmp.path().join("infra")).await;
    core.root_chat().unwrap();
    core.start_root();
    Fixture { root: tmp.path().join("data/root"), _tmp: tmp, core, log, hook, web, infra }
}

pub async fn wait(what: &str, mut ready: impl FnMut() -> bool) {
    tokio::time::timeout(Duration::from_secs(90), async {
        while !ready() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("timed out: {what}"));
}

pub fn lines(path: &Path) -> Vec<Value> {
    std::fs::read_to_string(path).unwrap_or_default().lines().map(|l| serde_json::from_str(l).unwrap()).collect()
}

impl Fixture {
    pub async fn chat(&self, repo: &Repo, prompt: &str) -> String {
        let ws = self.core.create_workspace(&repo.id).await.unwrap();
        wait("worktree", || self.core.store.workspace(&ws.id).unwrap().status == "ready").await;
        let id = self.core.create_session(&ws.id, "claude", None, None).unwrap().id;
        self.say(&id, prompt).await;
        id
    }
    pub async fn say(&self, chat: &str, text: &str) {
        self.core.send_prompt(chat, text.into(), vec![], None).await.unwrap();
        if !text.starts_with("ask") && !text.starts_with("slow") {
            wait("chat turn", || !self.core.agents.is_running(chat)).await;
        }
    }
    /// The user writes to Root, which then makes these tool calls; returns their results.
    /// The calls stay out of the message, or they would count as the user's words.
    pub async fn root(&self, text: &str, calls: Value) -> Vec<Value> {
        std::fs::write(self.root.join("on-user.json"), calls.to_string()).unwrap();
        let before = lines(&self.root.join("results.jsonl")).len();
        // A note may wake Root at the same moment; the app queues the message then.
        while let Err(e) = self.core.send_prompt(ROOT_ID, text.into(), vec![], None).await {
            assert!(e.to_string().contains("still working"), "{e:#}");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        wait("Root turn", || lines(&self.root.join("results.jsonl")).len() > before && !self.core.agents.is_running(ROOT_ID)).await;
        lines(&self.root.join("results.jsonl"))[before].as_array().unwrap().clone()
    }
    pub fn note_turns(&self) -> Vec<Vec<Value>> {
        lines(&self.root.join("turns.jsonl"))
            .iter()
            .filter_map(|t| t[0].as_str()?.strip_prefix(FROM_CHATS).map(|t| serde_json::from_str(t.trim_start().lines().next().unwrap()).unwrap()))
            .collect()
    }
    pub fn on_note(&self, calls: Value) {
        std::fs::write(self.root.join("on-note.json"), calls.to_string()).unwrap();
    }
    pub fn note_results(&self) -> Vec<Value> {
        lines(&self.root.join("note-results.jsonl"))
    }
    /// How often this chat woke Root since the user last wrote.
    pub fn wakes(&self, chat: &str) -> i64 {
        let db = rusqlite::Connection::open(self.root.with_file_name("suneiro.sqlite")).unwrap();
        db.query_row("SELECT wakes FROM root_counters WHERE session_id=?1", [chat], |r| r.get(0)).unwrap_or_default()
    }
    /// A chat that asked "Which database?", with the id of its question.
    pub async fn asking(&self, repo: &Repo) -> (String, String) {
        let chat = self.chat(repo, "ask").await;
        let id = || {
            self.log.lock().iter().find_map(|e| match e {
                Event::Question { session_id, request_id, .. } if *session_id == chat => Some(request_id.clone()),
                _ => None,
            })
        };
        wait("question", || id().is_some()).await;
        let request = id().unwrap();
        (chat, request)
    }
    pub fn answered(&self, chat: &str) -> bool {
        self.log.lock().iter().any(|e| matches!(e, Event::QuestionResolved { session_id, .. } if session_id == chat))
    }
    pub fn chats(&self) -> usize {
        self.core.store.workspaces().unwrap().len()
    }
    pub fn prompts(&self, chat: &str) -> Vec<String> {
        self.core.store.events(chat).unwrap().iter().filter(|e| e["type"] == "userMessage").map(|e| e["text"].as_str().unwrap().into()).collect()
    }
    /// Messages sent to this chat, as the app announced them. `prompts` reads the stored
    /// transcript, which follows a moment later.
    pub fn sent(&self, chat: &str) -> Vec<String> {
        let of = |e: &Event| match e {
            Event::UserMessage { session_id, text, .. } if session_id == chat => Some(text.clone()),
            _ => None,
        };
        self.log.lock().iter().filter_map(of).collect()
    }
    /// The chat's title in quotes, as the user would name it in a command.
    pub fn name(&self, chat: &str) -> String {
        format!("\"{}\"", self.core.store.session(chat).unwrap().title)
    }
    /// Messages from Root in this chat.
    pub fn root_messages(&self, chat: &str) -> usize {
        self.prompts(chat).iter().filter(|p| p.starts_with(FROM_ROOT)).count()
    }
    /// Answer every open card with "Don't allow".
    pub async fn deny_all(&self) {
        for (card, _) in self.cards() {
            self.click(&card, "deny").await;
        }
    }
    /// What the chat's agent wrote.
    pub fn said(&self, chat: &str) -> String {
        self.core.store.events(chat).unwrap().iter().filter_map(|e| e["update"]["content"]["text"].as_str().map(String::from)).collect()
    }
    /// Tool calls in Root's transcript.
    pub fn rows(&self) -> Vec<Value> {
        self.core.store.events(ROOT_ID).unwrap().iter().map(|e| e["update"].clone()).filter(|u| u["sessionUpdate"] == "tool_call").collect()
    }
    /// What Suneiro told Root about its held actions, in turns of their own.
    pub fn told(&self) -> Vec<Value> {
        self.note_turns().into_iter().flatten().filter(|n| n["from"] == "Suneiro").collect()
    }
    pub async fn click(&self, card: &str, decision: &str) {
        self.core.answer_question(ROOT_ID, card, json!({"action": "accept", "content": {"decision": decision}})).await.unwrap();
    }
    pub fn cards(&self) -> Vec<(String, Value)> {
        let log = self.log.lock();
        let open = |id: &str| !log.iter().any(|e| matches!(e, Event::QuestionResolved { request_id, .. } if request_id == id));
        log.iter()
            .filter_map(|e| match e {
                Event::Question { session_id, request_id, schema, .. } if session_id == ROOT_ID && open(request_id) => Some((request_id.clone(), schema["x-suneiro-root"].clone())),
                _ => None,
            })
            .collect()
    }
}

pub fn answer(chat: &str, request: &str, quote: &str) -> Value {
    json!(["answer_question", {"chatId": chat, "requestId": request, "answers": {"db": "Postgres"}, "userQuote": quote}])
}

pub fn result(value: &Value) -> Value {
    assert_eq!(value["error"], false, "{value}");
    serde_json::from_str(value["text"].as_str().unwrap()).unwrap()
}
