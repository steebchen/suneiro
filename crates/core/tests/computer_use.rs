#![cfg(target_os = "macos")]
//! The real path without Chrome or a model: a chat's agent process starts the real
//! MCP server, and the real host process stands between a scripted extension and
//! the app.
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::Duration,
};
use suneiro_core::{
    computer_use::{bridge::Phase, native_host::socket_path, read_line, write_line, RUNTIME_ENV},
    AgentDef, Core, Event, Repo, Workspace,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout, Command},
};

const WAIT: Duration = Duration::from_secs(20);
const PAGE: &str = "http://localhost:3000";
const STORE_ORIGIN: &str = "chrome-extension://klejncpipagdmepgngpeklbmhmkjkbfg/";
const DEVELOPMENT_ORIGIN: &str = "chrome-extension://bajeknnlhpehkmpggbbmeekidgpechjd/";
const ACT: &str = r#"{"name":"suneiro_computer_act","arguments":{"action":"click","snapshot":"s","element":"1"}}"#;
const OBSERVE: &str = r#"{"name":"suneiro_computer_observe","arguments":{}}"#;

struct App {
    core: Arc<Core>,
    log: Arc<Mutex<Vec<Event>>>,
    /// Its own copy: the app's socket belongs to its executable, so tests don't meet.
    executable: PathBuf,
    runtime: PathBuf,
    dir: tempfile::TempDir,
}
/// What the extension in this repository says first.
fn hello() -> Value {
    let manifest: Value = serde_json::from_str(include_str!("../../../extensions/chrome/manifest.json")).unwrap();
    json!({"hello":{"origin":PAGE,"version":manifest["version"]}})
}
/// The extension's end of a real host process.
struct Tab {
    child: Child,
    input: ChildStdin,
    output: ChildStdout,
}
impl App {
    fn new() -> Self {
        std::env::set_var("SUNEIRO_NO_AI_TITLES", "1");
        static RUNTIME: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
        let runtime = RUNTIME.get_or_init(|| {
            let path = tempfile::Builder::new().prefix("scu").tempdir_in("/tmp").unwrap().keep().canonicalize().unwrap();
            std::env::set_var(RUNTIME_ENV, &path);
            path
        });
        let dir = tempfile::tempdir().unwrap();
        let executable = dir.path().canonicalize().unwrap().join("suneiro");
        std::fs::copy(env!("CARGO_BIN_EXE_suneiro-computer"), &executable).unwrap();
        let log: Arc<Mutex<Vec<Event>>> = Arc::default();
        let sink = log.clone();
        let core = Core::new(&dir.path().join("data"), Arc::new(move |event| sink.lock().push(event))).unwrap();
        core.set_chrome_executable(&executable, None).unwrap();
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
        Self { core, log, executable, runtime: runtime.clone(), dir }
    }
    /// A chat whose agent already runs, as when the user flips the switch.
    async fn chat(&self) -> String {
        let id = self.core.create_session("w", "fake", None, None).unwrap().id;
        self.wait("the agent", |e| matches!(e, Event::SessionState { session_id, state, .. } if *session_id == id && state == "idle")).await;
        id
    }
    async fn wait(&self, what: &str, found: impl Fn(&Event) -> bool) {
        until(what, || self.log.lock().iter().any(&found)).await
    }
    async fn phase(&self, phase: Phase) {
        until(&format!("{phase:?}"), || self.core.chrome.status().is_some_and(|s| s.phase == phase)).await
    }
    fn send(&self, chat: &str, text: &str) {
        self.log.lock().clear();
        self.core.agents.prompt(chat, text.into()).unwrap();
    }
    async fn reply(&self) -> String {
        self.wait("the turn", |e| matches!(e, Event::TurnEnd { .. } | Event::SessionState { error: Some(_), .. })).await;
        let log = self.log.lock();
        let texts = log.iter().filter_map(|e| match e {
            Event::SessionUpdate { update, .. } => update["content"]["text"].as_str().map(str::to_owned),
            Event::SessionState { error, .. } => error.clone(),
            _ => None,
        });
        texts.collect::<Vec<_>>().join("")
    }
    async fn ask(&self, chat: &str, text: &str) -> String {
        self.send(chat, text);
        self.reply().await
    }
    /// What the agent process saw at its last start.
    fn seen(&self) -> Value {
        serde_json::from_slice(&std::fs::read(self.dir.path().join("agent.json")).unwrap()).unwrap()
    }
    fn run(&self, args: &[&str], env: &[(&str, &str)]) -> Child {
        let mut command = Command::new(&self.executable);
        command.args(args).env(RUNTIME_ENV, &self.runtime).env("SUNEIRO_COMPUTER_PEER", std::env::current_exe().unwrap());
        command.envs(env.iter().copied()).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true).spawn().unwrap()
    }
    fn host(&self) -> Tab {
        self.host_for(STORE_ORIGIN)
    }
    fn host_for(&self, origin: &str) -> Tab {
        let mut child = self.run(&[origin], &[]);
        Tab { input: child.stdin.take().unwrap(), output: child.stdout.take().unwrap(), child }
    }
    async fn share(&self) -> Tab {
        self.share_from(STORE_ORIGIN).await
    }
    async fn share_from(&self, origin: &str) -> Tab {
        let mut tab = self.host_for(origin);
        tab.write(hello()).await;
        assert_eq!(tab.read().await.unwrap()["event"], "ready");
        self.phase(Phase::Shared).await;
        tab
    }
}
impl Tab {
    async fn read(&mut self) -> Option<Value> {
        let size = tokio::time::timeout(WAIT, self.output.read_u32_le()).await.expect("a message or the end").ok()?;
        let mut bytes = vec![0; size as usize];
        self.output.read_exact(&mut bytes).await.unwrap();
        Some(serde_json::from_slice(&bytes).unwrap())
    }
    async fn write(&mut self, value: Value) {
        let bytes = serde_json::to_vec(&value).unwrap();
        self.input.write_u32_le(bytes.len() as u32).await.unwrap();
        self.input.write_all(&bytes).await.unwrap();
        self.input.flush().await.unwrap();
    }
    /// Chrome sees its host exit, which is what withdraws the question there.
    async fn ended(mut self) {
        assert_eq!(self.read().await, None, "nothing more may reach Chrome");
        tokio::time::timeout(WAIT, self.child.wait()).await.expect("the host ends").unwrap();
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

#[tokio::test]
async fn only_the_chat_with_the_switch_gets_the_tools() {
    let app = App::new();
    let (chat, other) = (app.chat().await, app.chat().await);
    assert_eq!(app.ask(&chat, "hello").await, "hello");
    assert_eq!(app.seen()["servers"], json!([]), "off by default");
    // Sharing a tab without a switch reaches nobody.
    let mut early = app.host();
    let refused = early.read().await.unwrap();
    assert_eq!(refused["event"], "refused", "{refused}");
    early.ended().await;

    app.core.set_chrome(&chat, true).unwrap();
    assert!(app.ask(&chat, OBSERVE).await.contains("No Chrome tab is shared"));
    assert_eq!(app.seen()["servers"], json!(["suneiro-computer"]));
    assert_eq!(app.seen()["leaked"], json!([]), "nothing in the agent's own environment");
    assert!(app.core.chrome.status().unwrap().ready);
    app.ask(&other, "hello").await;
    app.core.agents.close(&other); // so that it starts again, while the switch is on elsewhere
    app.ask(&other, "hello").await;
    assert_eq!(app.seen()["servers"], json!([]), "the other chat still has none");

    // One chat at a time: the switch moves, and the first chat's tools stop working.
    app.core.set_chrome(&other, true).unwrap();
    let _tab = app.share().await;
    assert_eq!(app.core.chrome.status().unwrap().session_id, other);
    let lost = app.ask(&chat, OBSERVE).await;
    assert!(lost.contains("only the user can turn it on"), "{lost}");
}

#[tokio::test]
async fn a_message_looks_at_the_history_only_after_the_switch_and_a_failure_leaves_the_chat_usable() {
    let app = App::new();
    let chat = app.chat().await;
    assert_eq!(app.ask(&chat, "hello").await, "hello");
    app.core.store.events(&chat).unwrap();
    let db = rusqlite::Connection::open(app.dir.path().join("data/suneiro.sqlite")).unwrap();
    db.busy_timeout(WAIT).unwrap();
    // A row that can't be read as text: whoever goes through the whole chat fails.
    db.execute("INSERT INTO events (session_id, data) VALUES (?1, x'00')", [&chat]).unwrap();
    assert!(app.core.store.events(&chat).is_err());
    assert_eq!(app.ask(&chat, "off").await, "off");
    app.core.set_chrome(&chat, true).unwrap();
    assert!(app.ask(&chat, OBSERVE).await.contains("No Chrome tab is shared"), "the first message is enough");

    app.core.set_chrome(&chat, false).unwrap();
    app.core.set_chrome(&chat, true).unwrap();
    db.execute_batch("ALTER TABLE events RENAME TO away").unwrap();
    let failed = app.core.agents.prompt(&chat, "lost".into()).map_err(|e| e.to_string());
    db.execute_batch("ALTER TABLE away RENAME TO events").unwrap();
    assert!(failed.unwrap_err().contains("events"));
    assert_eq!(app.ask(&chat, "again").await, "again");
}

#[tokio::test]
async fn a_shared_tab_is_read_and_acted_on_and_the_app_shows_it() {
    let app = App::new();
    // The agent of an unused chat can't resume: it must start afresh, not fail.
    let chat = app.chat().await;
    app.core.set_chrome(&chat, true).unwrap();
    let mut tab = app.share().await;
    assert_eq!(app.core.chrome.status().unwrap().origin.as_deref(), Some(PAGE));
    app.send(&chat, OBSERVE);
    assert_eq!(tab.read().await.unwrap()["method"], "observe");
    tab.write(json!({"result":{"snapshot":"s","elements":[]}})).await;
    assert!(app.reply().await.contains(r#""snapshot":"s""#));

    app.send(&chat, ACT);
    let act = tab.read().await.unwrap();
    assert_eq!(act, json!({"method":"act","params":{"action":"click","snapshot":"s","element":"1"}}));
    app.phase(Phase::Approval).await;
    tab.write(json!({"error":"The user declined this action","recoverable":true})).await;
    assert!(app.reply().await.contains("declined"));
    app.phase(Phase::Shared).await;

    // The user stops in Chrome: the switch stays on and says what happened.
    drop(tab);
    app.phase(Phase::Waiting).await;
    assert!(app.core.chrome.status().unwrap().notice.is_some());
    assert!(app.ask(&chat, OBSERVE).await.contains("No Chrome tab is shared"));
    let _again = app.share().await;
}

#[tokio::test]
async fn turning_the_switch_off_during_an_approval_ends_everything_at_once() {
    let app = App::new();
    let chat = app.chat().await;
    app.core.set_chrome(&chat, true).unwrap();
    let mut tab = app.share().await;
    app.send(&chat, ACT);
    assert_eq!(tab.read().await.unwrap()["method"], "act");
    app.phase(Phase::Approval).await;
    app.core.set_chrome(&chat, false).unwrap();
    assert_eq!(app.core.chrome.status(), None);
    tab.ended().await;
    let reply = app.reply().await;
    assert!(reply.contains("error:"), "{reply}");
    assert!(!socket_path(Some(&app.runtime), &app.executable).unwrap().exists());
    // Off means off: the old tools are dead, and the next start has none.
    assert!(app.ask(&chat, OBSERVE).await.contains("only the user can turn it on"));
    app.core.agents.close(&chat);
    app.ask(&chat, "hello").await;
    assert_eq!(app.seen()["servers"], json!([]));
}

#[tokio::test]
async fn stopping_the_turn_withdraws_the_waiting_action() {
    let app = App::new();
    let chat = app.chat().await;
    app.core.set_chrome(&chat, true).unwrap();
    let mut tab = app.share().await;
    app.send(&chat, ACT);
    assert_eq!(tab.read().await.unwrap()["method"], "act");
    app.phase(Phase::Approval).await;
    app.core.agents.cancel(&chat).await.unwrap();
    tab.ended().await;
    app.phase(Phase::Waiting).await;
}

#[tokio::test]
async fn closing_the_chat_ends_its_share() {
    let app = App::new();
    let (chat, _keep) = (app.chat().await, app.chat().await);
    app.core.set_chrome(&chat, true).unwrap();
    let tab = app.share().await;
    app.core.delete_session(&chat).unwrap();
    tab.ended().await;
    assert_eq!(app.core.chrome.status(), None);
}

#[tokio::test]
async fn an_agents_shell_cannot_use_what_the_agent_was_given() {
    let app = App::new();
    let chat = app.chat().await;
    app.core.set_chrome(&chat, true).unwrap();
    app.ask(&chat, "hello").await;
    let _tab = app.share().await;
    // Everything the agent process was told, as if its shell had found it.
    let env: Vec<(String, String)> = serde_json::from_value(app.seen()["env"].clone()).unwrap();
    let env: Vec<(&str, &str)> = env.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    let socket = env.iter().find(|(k, _)| *k == "SUNEIRO_COMPUTER_SOCKET").unwrap().1;
    let token = env.iter().find(|(k, _)| *k == "SUNEIRO_COMPUTER_TOKEN").unwrap().1;

    // Another program is turned away before it is heard.
    let stream = tokio::net::UnixStream::connect(socket).await.unwrap();
    let mut stream = BufReader::new(stream);
    let _ = write_line(stream.get_mut(), &json!({"role":"agent","token":token})).await;
    let answer = tokio::time::timeout(WAIT, read_line(&mut stream)).await.unwrap();
    assert!(matches!(answer, Ok(None) | Err(_)), "{answer:?}");

    // Suneiro's own MCP server gets no second use out of the token.
    let mut copy = app.run(&["--suneiro-computer-mcp"], &env);
    let mut input = copy.stdin.take().unwrap();
    let mut output = BufReader::new(copy.stdout.take().unwrap());
    write_line(&mut input, &json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"suneiro_computer_observe","arguments":{}}})).await.unwrap();
    let row = tokio::time::timeout(WAIT, read_line(&mut output)).await.unwrap().unwrap().unwrap();
    assert_eq!(row["result"]["isError"], true, "{row}");
}

#[tokio::test]
async fn a_program_posing_as_the_app_gets_no_page() {
    let app = App::new();
    // Right place, right permissions, wrong program: the host expects the test's executable.
    let socket = socket_path(Some(&app.runtime), &app.executable).unwrap();
    std::fs::create_dir_all(socket.parent().unwrap()).unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(socket.parent().unwrap(), std::fs::Permissions::from_mode(0o700)).unwrap();
    let listener = tokio::net::UnixListener::bind(&socket).unwrap();
    std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600)).unwrap();
    let mut child = app.run(&[STORE_ORIGIN], &[("SUNEIRO_COMPUTER_PEER", "/bin/sh")]);
    let mut tab = Tab { input: child.stdin.take().unwrap(), output: child.stdout.take().unwrap(), child };
    tab.write(hello()).await;
    let (stream, _) = tokio::time::timeout(WAIT, listener.accept()).await.unwrap().unwrap();
    assert_eq!(tab.read().await.unwrap()["event"], "refused");
    assert_eq!(read_line(&mut BufReader::new(stream)).await.unwrap(), None);
}

#[tokio::test]
async fn restricted_root_and_cloud_chats_are_refused() {
    let app = App::new();
    let chat = app.chat().await;
    let refused = |chat: &str| app.core.set_chrome(chat, true).unwrap_err().to_string();
    app.core.store.set_setting(&format!("review_session:{chat}"), "1").unwrap();
    assert!(refused(&chat).contains("restricted"));
    let root = app.core.root_chat().unwrap().id;
    assert!(refused(&root).contains("Root"));
    let mut cloud = app.core.store.workspace("w").unwrap();
    (cloud.id, cloud.path) = ("c".into(), "phantom://task".into());
    app.core.store.add_workspace(&cloud).unwrap();
    let mut session = app.core.store.session(&chat).unwrap();
    (session.id, session.workspace_id) = ("cloud-chat".into(), "c".into());
    app.core.store.add_session(&session).unwrap();
    assert!(refused("cloud-chat").contains("Cloud"));
    assert_eq!(app.core.chrome.status(), None);
}

#[tokio::test]
async fn turning_on_registers_our_extension_with_chrome_and_nothing_else() {
    let app = App::new();
    let chat = app.chat().await;
    let chrome = app.dir.path().join("Chrome");
    let hosts = chrome.join("NativeMessagingHosts");
    app.core.set_chrome_executable(&app.executable, Some(hosts.clone())).unwrap();
    let missing = app.core.set_chrome(&chat, true).unwrap_err().to_string();
    assert!(missing.contains("Google Chrome isn't set up"), "{missing}");
    assert_eq!(app.core.chrome.status(), None);
    std::fs::create_dir(&chrome).unwrap();
    app.core.set_chrome(&chat, true).unwrap();
    let files: Vec<_> = std::fs::read_dir(&hosts).unwrap().map(|f| f.unwrap().file_name()).collect();
    assert_eq!(files, ["com.suneiro.computer_use.json"]);
    let manifest: Value = serde_json::from_slice(&std::fs::read(hosts.join(&files[0])).unwrap()).unwrap();
    assert_eq!(manifest["path"], app.executable.to_str().unwrap());
    let key = std::fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../extensions/chrome/manifest.json")).unwrap();
    let key = serde_json::from_str::<Value>(&key).unwrap()["key"].as_str().unwrap().to_owned();
    assert_eq!(DEVELOPMENT_ORIGIN, format!("chrome-extension://{}/", extension_id(&key)));
    let mut origins = vec![STORE_ORIGIN];
    // The development id is for debug builds only.
    if cfg!(debug_assertions) {
        origins.push(DEVELOPMENT_ORIGIN);
    }
    assert_eq!(manifest["allowed_origins"], json!(origins));
}

#[tokio::test]
async fn the_host_refuses_other_extensions_before_it_does_anything() {
    let app = App::new();
    let refused = [
        "chrome-extension://test/".to_owned(),
        "chrome-extension://".to_owned(),
        STORE_ORIGIN.trim_end_matches('/').to_owned(),
        format!("{STORE_ORIGIN}popup.html"),
        STORE_ORIGIN.replace("fg/", "fh/"),
        STORE_ORIGIN.to_uppercase().replace("CHROME-EXTENSION", "chrome-extension"),
    ];
    let development = (!cfg!(debug_assertions)).then(|| DEVELOPMENT_ORIGIN.to_owned());
    for origin in refused.into_iter().chain(development) {
        // A host that got as far as looking for the app would answer "refused" here.
        let mut tab = app.host_for(&origin);
        assert_eq!(tab.read().await, None, "{origin}");
        let status = tokio::time::timeout(WAIT, tab.child.wait()).await.expect("the host ends").unwrap();
        assert_eq!(status.code(), Some(1), "{origin}");
    }
    let accepted = cfg!(debug_assertions).then_some(DEVELOPMENT_ORIGIN);
    for origin in [STORE_ORIGIN].into_iter().chain(accepted) {
        assert_eq!(app.host_for(origin).read().await.unwrap()["event"], "refused", "{origin} looks for the app");
    }
}

#[tokio::test]
async fn an_extension_without_the_stop_fix_shares_nothing_and_says_how_to_update() {
    let app = App::new();
    let chat = app.chat().await;
    app.core.set_chrome(&chat, true).unwrap();
    // Version 1.0.0 names only the page.
    let old = [json!({"origin":PAGE}), json!({"origin":PAGE,"version":"1.0.0"}), json!({"origin":PAGE,"version":"newest"}), json!({"origin":PAGE,"version":2})];
    let refuse = |hello: Value| {
        let mut tab = app.host();
        async move {
            tab.write(json!({"hello":hello})).await;
            let answer = tab.read().await.unwrap();
            assert_eq!(answer["event"], "refused", "{hello}");
            let reason = answer["reason"].as_str().unwrap();
            assert!(reason.contains("Update the Suneiro extension to 1.0.1") && reason.contains("chrome://extensions"), "{reason}");
            assert!(reason.chars().count() <= 200, "the extension cuts the rest");
            tab.ended().await;
        }
    };
    for hello in &old {
        refuse(hello.clone()).await;
        let status = app.core.chrome.status().unwrap();
        assert_eq!((status.phase, status.origin), (Phase::Waiting, None), "{hello}");
    }
    assert!(!app.log.lock().iter().any(|e| matches!(e, Event::Chrome { status: Some(s) } if s.origin.is_some())), "never shown as shared");
    assert!(app.ask(&chat, OBSERVE).await.contains("No Chrome tab is shared"));

    // A share that works survives an old extension's attempt.
    let mut tab = app.share().await;
    refuse(old[0].clone()).await;
    app.send(&chat, OBSERVE);
    assert_eq!(tab.read().await.unwrap()["method"], "observe");
    tab.write(json!({"result":{"snapshot":"s","elements":[]}})).await;
    assert!(app.reply().await.contains(r#""snapshot":"s""#));

    // A later version is welcome too.
    let mut later = app.host();
    later.write(json!({"hello":{"origin":PAGE,"version":"1.2"}})).await;
    assert_eq!(later.read().await.unwrap()["event"], "ready");
}

/// What `pnpm dev` and `scripts/computer-smoke` load: this repository's folder, by its own id.
#[cfg(debug_assertions)]
#[tokio::test]
async fn the_development_extension_can_share_with_a_debug_build() {
    let app = App::new();
    let chat = app.chat().await;
    app.core.set_chrome(&chat, true).unwrap();
    let _tab = app.share_from(DEVELOPMENT_ORIGIN).await;
}

#[tokio::test]
async fn the_scripted_agent_and_its_child_end_with_the_app() {
    let dir = tempfile::tempdir().unwrap();
    let mut agent = Command::new("node")
        .arg(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/chrome_agent.mjs"))
        .current_dir(dir.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut input = agent.stdin.take().unwrap();
    let mut output = BufReader::new(agent.stdout.take().unwrap());
    // Answers `initialize` with its own request, then runs on without reading its stdin,
    // so only being stopped ends it in time.
    let script = r#"echo $$ > child.pid; read -r line; printf '%s\n' "$line"; exec sleep 60"#;
    let server = json!({"name":"suneiro-computer","command":"/bin/sh","args":["-c", script],"env":[]});
    write_line(&mut input, &json!({"jsonrpc":"2.0","id":1,"method":"session/new","params":{"mcpServers":[server]}})).await.unwrap();
    let started = tokio::time::timeout(WAIT, read_line(&mut output)).await.unwrap().unwrap().unwrap();
    assert!(started["result"]["sessionId"].is_string(), "{started}");
    let child: i32 = std::fs::read_to_string(dir.path().join("child.pid")).unwrap().trim().parse().unwrap();
    let runs = || unsafe { libc::kill(child, 0) == 0 };
    assert!(runs());

    drop(input);
    let ended = tokio::time::timeout(Duration::from_secs(5), async {
        agent.wait().await.unwrap();
        while runs() {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await;
    if ended.is_err() && runs() {
        unsafe { libc::kill(child, libc::SIGKILL) };
    }
    assert!(ended.is_ok(), "the agent or its child still runs 5 seconds after its stdin closed");
}
/// Chrome's rule: the first 16 bytes of the key's SHA-256, written with a–p.
fn extension_id(key: &str) -> String {
    use base64::Engine;
    use sha2::Digest;
    let key = base64::engine::general_purpose::STANDARD.decode(key).unwrap();
    let hash = sha2::Sha256::digest(key);
    hash[..16].iter().flat_map(|b| [b >> 4, b & 15]).map(|n| (b'a' + n) as char).collect()
}
