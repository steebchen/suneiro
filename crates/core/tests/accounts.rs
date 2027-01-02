//! Several logins of one provider, with a fake CLI and a fake agent that keep
//! logins and conversations per configuration directory like the real ones.
#![cfg(unix)]

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use suneiro_core::accounts::OWN;
use suneiro_core::{AgentDef, Core, Event, Repo, Session, Workspace};

struct Fixture {
    core: Arc<Core>,
    log: Arc<Mutex<Vec<Event>>>,
    dir: tempfile::TempDir,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.core.shutdown();
    }
}

fn open(dir: &Path, log: &Arc<Mutex<Vec<Event>>>) -> Arc<Core> {
    let events = log.clone();
    let core = Core::new(&dir.join("data"), Arc::new(move |e| events.lock().push(e))).unwrap();
    let own = dir.join("own");
    core.accounts.set_cli("claude", dir.join("claude").to_str().unwrap(), &own).unwrap();
    let agent = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/accounts_acp.mjs");
    let args = vec![agent.into(), own.display().to_string()];
    core.agents.register(AgentDef { id: "claude".into(), name: "Claude fixture".into(), command: "node".into(), args });
    core
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let cli = dir.path().join("claude");
        std::fs::copy(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/accounts_cli.mjs"), &cli).unwrap();
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::create_dir_all(dir.path().join("own/projects")).unwrap();
        std::fs::write(dir.path().join("own/CLAUDE.md"), "my rules").unwrap();
        sign_in(&dir.path().join("own"), "own@example.test");
        let log: Arc<Mutex<Vec<Event>>> = Arc::default();
        let core = open(dir.path(), &log);
        let path = dir.path().display().to_string();
        core.store.add_repo(&Repo { id: "r".into(), name: "fixture".into(), path: path.clone(), default_branch: "main".into() }).unwrap();
        core.store
            .add_workspace(&Workspace {
                id: "w".into(), repo_id: "r".into(), name: "fixture".into(), branch: "fixture".into(), base_branch: "main".into(),
                path, status: "ready".into(), created_at: 0, title: "Fixture".into(), archived_at: None, delete_at: None, unread: false,
            })
            .unwrap();
        core.store
            .add_session(&Session {
                id: "s".into(), workspace_id: "w".into(), agent_id: "claude".into(), acp_session_id: None, title: "Fixture".into(),
                created_at: 0, model: None, effort: None, parent_session_id: None,
            })
            .unwrap();
        Self { core, log, dir }
    }

    fn home(&self, id: &str) -> PathBuf {
        self.dir.path().join("data/accounts/claude").join(id)
    }

    /// What the user does in the sign-in terminal, minus the browser.
    async fn add(&self, email: &str) -> String {
        let id = self.core.begin_sign_in("claude", None).unwrap().id;
        sign_in(&self.home(&id), email);
        self.core.finish_sign_in("claude", &id).await.unwrap();
        id
    }

    fn emails(&self) -> Vec<String> {
        self.core.accounts.list("claude").unwrap().iter().map(|a| a.label()).collect()
    }

    /// Make the provider refuse this account, saying so in the answer.
    fn refuse(&self, id: &str, resets_at_ms: i64) {
        let info = serde_json::json!({"info": {"status": "rejected", "rateLimitType": "five_hour", "resetsAt": resets_at_ms / 1000}});
        std::fs::write(self.own_or(id).join("fake-limit.json"), info.to_string()).unwrap();
    }

    fn allow(&self, id: &str) {
        std::fs::remove_file(self.own_or(id).join("fake-limit.json")).unwrap();
    }

    fn own_or(&self, id: &str) -> PathBuf {
        if id == OWN { self.dir.path().join("own") } else { self.home(id) }
    }

    /// The model change named in the last switch line.
    fn model_change(&self) -> Option<(String, String)> {
        self.log.lock().iter().rev().find_map(|e| match e {
            Event::AccountSwitched { model_from, model_to, .. } => Some(model_from.clone().zip(model_to.clone())),
            _ => None,
        })?
    }

    fn write(&self, id: &str, file: &str, text: &str) {
        std::fs::write(self.own_or(id).join(file), text).unwrap();
    }

    fn switches(&self) -> Vec<(String, Option<String>)> {
        self.log
            .lock()
            .iter()
            .filter_map(|e| match e {
                Event::AccountSwitched { to, limit, .. } => Some((to.clone(), limit.clone())),
                _ => None,
            })
            .collect()
    }

    /// Send a message and return the error the turn ended with.
    async fn fails(&self, text: &str) -> String {
        self.fails_in("s", text).await
    }

    async fn fails_in(&self, session: &str, text: &str) -> String {
        self.log.lock().clear();
        self.core.agents.prompt(session, text.into()).unwrap();
        tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                let error = self.log.lock().iter().find_map(|e| match e {
                    Event::SessionState { error: Some(e), .. } => Some(e.clone()),
                    _ => None,
                });
                if let Some(error) = error {
                    return error;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the turn failed")
    }

    /// Send a message and return the agent's answer.
    async fn say(&self, text: &str) -> String {
        self.say_in("s", text).await
    }

    async fn say_in(&self, session: &str, text: &str) -> String {
        self.log.lock().clear();
        self.core.agents.prompt(session, text.into()).unwrap();
        tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                {
                    let log = self.log.lock();
                    if let Some(Event::SessionState { error: Some(e), .. }) = log.iter().find(|e| matches!(e, Event::SessionState { state, .. } if state == "error")) {
                        panic!("{e}");
                    }
                    if log.iter().any(|e| matches!(e, Event::TurnEnd { .. })) {
                        return log.iter().filter_map(|e| match e {
                            Event::SessionUpdate { update, .. } => update["content"]["text"].as_str().map(str::to_string),
                            _ => None,
                        }).collect::<String>();
                    }
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the turn ended")
    }
}

fn sign_in(home: &Path, email: &str) {
    std::fs::write(home.join("fake-login.json"), format!(r#"{{"email":"{email}"}}"#)).unwrap();
}

const HOUR: i64 = 3_600_000;
const CONTINUED: &str = "The account used until now reached its usage limit, so this conversation continues on another account. Nothing was lost. Continue exactly where you stopped.";

fn now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64
}

#[tokio::test(flavor = "multi_thread")]
async fn a_chat_at_its_limit_continues_on_the_next_account_and_returns_after_the_reset() {
    let f = Fixture::new();
    f.core.refresh_accounts("claude").await.unwrap();
    let second = f.add("second@example.test").await;
    assert_eq!(f.say("one").await, "own@example.test heard one");

    f.core.agents.set_config("s", "model", "opus".into()).await.unwrap();
    f.core.agents.set_config("s", "effort", "max".into()).await.unwrap();
    let reset = now() + 4_000;
    f.refuse(OWN, reset);
    let answer = f.say("two").await;
    assert_eq!(answer, format!("second@example.test heard one,two,{CONTINUED}"), "the message is not sent twice");
    assert_eq!(f.switches(), [("second@example.test".to_string(), Some("5h".to_string()))]);
    assert!(!f.log.lock().iter().any(|e| matches!(e, Event::SessionState { state, .. } if state == "error")));

    let prompted_with = |home: PathBuf| std::fs::read_to_string(home.join("prompted-with.json")).unwrap();
    let chosen = r#"{"model":"opus","effort":"max"}"#;
    assert_eq!(prompted_with(f.home(&second)), chosen, "the chat keeps its model and effort");

    assert!(f.say("three").await.starts_with("second@example.test"), "stays there until the reset");
    assert!(f.switches().is_empty());

    f.allow(OWN);
    tokio::time::sleep(Duration::from_millis((reset - now()).max(0) as u64 + 1_100)).await;
    assert!(f.say("four").await.starts_with("own@example.test"), "back to the first account");
    assert_eq!(f.switches(), [("own@example.test".to_string(), None)]);
    assert_eq!(prompted_with(f.own_or(OWN)), chosen);
}

#[tokio::test(flavor = "multi_thread")]
async fn with_every_account_at_its_limit_the_provider_error_is_shown() {
    let f = Fixture::new();
    f.core.refresh_accounts("claude").await.unwrap();
    let second = f.add("second@example.test").await;
    f.refuse(OWN, now() + HOUR);
    f.refuse(&second, now() + HOUR);
    assert!(f.fails("one").await.contains("You've hit your limit"));
    assert_eq!(f.core.session_accounts()["s"], second);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_limit_never_moves_a_chat_to_a_login_billed_per_use() {
    let f = Fixture::new();
    std::fs::write(f.dir.path().join("own/fake-login.json"), r#"{"email":"own@example.test","authMethod":"api_key"}"#).unwrap();
    f.core.refresh_accounts("claude").await.unwrap();
    let second = f.add("second@example.test").await;
    f.core.order_accounts("claude", &[second.clone(), OWN.into()]).unwrap();
    f.refuse(&second, now() + HOUR);
    assert!(f.fails("one").await.contains("You've hit your limit"));
    assert_eq!(f.core.session_accounts()["s"], second);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_short_rate_limit_without_a_used_up_plan_does_not_switch() {
    let f = Fixture::new();
    f.core.refresh_accounts("claude").await.unwrap();
    f.add("second@example.test").await;
    std::fs::write(f.dir.path().join("own/fake-limit.json"), "{}").unwrap();
    std::fs::write(f.dir.path().join("own/fake-usage.json"), r#"{"rate_limits_available":true,"rate_limits":{"five_hour":{"utilization":20,"resets_at":"2099-01-01T00:00:00Z"}}}"#).unwrap();
    assert!(f.fails("one").await.contains("You've hit your limit"));
    assert_eq!(f.core.session_accounts()["s"], OWN);

    // The same error with a used-up plan, which only the usage report shows.
    std::fs::write(f.dir.path().join("own/fake-usage.json"), r#"{"rate_limits_available":true,"rate_limits":{"seven_day":{"utilization":100,"resets_at":"2099-01-01T00:00:00Z"}}}"#).unwrap();
    assert!(f.say("two").await.starts_with("second@example.test"));
    assert_eq!(f.switches(), [("second@example.test".to_string(), Some("weekly".to_string()))]);
}

/// Real texts of Claude Code 2.1.356 behind the ACP adapter.
const OTHER_LIMITS: &[(&str, &str)] = &[
    ("rate_limit", "Internal error: API Error: Server is temporarily limiting requests (not your usage limit) · Rate limited. Please try again later."),
    ("invalid_request", "Internal error: Prompt is too long · the request is ~213000 tokens (limit 200000) but this conversation is only ~9704 tokens"),
    ("invalid_request", "Internal error: Request too large (max 32MB). Accumulated images and attachments in the conversation pushed the request over the limit."),
];

#[tokio::test(flavor = "multi_thread")]
async fn other_errors_never_move_a_chat_even_when_another_models_limit_is_used_up() {
    let f = Fixture::new();
    f.write(OWN, "fake-usage.json", r#"{"rate_limits_available":true,"rate_limits":{"five_hour":{"utilization":20,"resets_at":"2099-01-01T00:00:00Z"},"model_scoped":[{"display_name":"Fable","utilization":100,"resets_at":"2099-01-01T00:00:00Z"}]}}"#);
    f.core.refresh_accounts("claude").await.unwrap();
    let second = f.add("second@example.test").await;
    let other_errors = || async {
        for (kind, message) in OTHER_LIMITS {
            f.write(OWN, "fake-limit.json", &serde_json::json!({"kind": kind, "message": message}).to_string());
            assert!(f.fails("one").await.contains(message));
            assert_eq!(f.switches(), []);
        }
    };
    other_errors().await;
    // Even when the plan ran out a moment ago: this error isn't about that.
    let usage = std::fs::read_to_string(f.own_or(OWN).join("fake-usage.json")).unwrap();
    f.write(OWN, "fake-usage.json", &usage.replace("20", "100"));
    other_errors().await;
    f.write(OWN, "fake-usage.json", &usage);
    f.allow(OWN);
    assert!(f.say("two").await.starts_with("own@example.test"));

    // The same account does stop a chat whose "default" is that model.
    f.write(OWN, "fake-limit.json", r#"{"message":"Internal error: You've reached your Fable limit for this week."}"#);
    f.write(OWN, "fake-plan.json", r#"{"behind":"Fable"}"#);
    f.core.agents.close("s");
    assert!(f.say("three").await.starts_with("second@example.test"));
    assert_eq!(f.switches(), [("second@example.test".to_string(), Some("weekly · Fable".to_string()))]);
    assert_eq!(f.model_change(), Some(("Fable".into(), "Sonnet".into())), "default is another model there");
    assert_eq!(f.core.session_accounts()["s"], second);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_plan_without_the_chosen_model_is_named_and_the_choice_comes_back() {
    let f = Fixture::new();
    f.core.refresh_accounts("claude").await.unwrap();
    let second = f.add("second@example.test").await;
    f.write(&second, "fake-plan.json", r#"{"models":["default","sonnet"]}"#);
    f.say("one").await;
    f.core.agents.set_config("s", "model", "opus".into()).await.unwrap();
    f.core.agents.set_config("s", "effort", "max".into()).await.unwrap();

    let reset = now() + 4_000;
    f.refuse(OWN, reset);
    assert!(f.say("two").await.starts_with("second@example.test"));
    assert_eq!(f.model_change(), Some(("Opus".into(), "Sonnet".into())));
    f.allow(OWN);
    assert!(f.say("three").await.starts_with("second@example.test"), "the refusal holds although the model differs");
    tokio::time::sleep(Duration::from_millis((reset - now()).max(0) as u64 + 1_100)).await;
    assert!(f.say("four").await.starts_with("own@example.test"));
    assert_eq!(f.model_change(), Some(("Sonnet".into(), "Opus".into())));
    let ran = std::fs::read_to_string(f.own_or(OWN).join("prompted-with.json")).unwrap();
    assert_eq!(ran, r#"{"model":"opus","effort":"max"}"#);
}

#[tokio::test(flavor = "multi_thread")]
async fn stop_during_a_move_sends_nothing_to_the_next_account() {
    let f = Fixture::new();
    f.core.refresh_accounts("claude").await.unwrap();
    let second = f.add("second@example.test").await;
    f.say("one").await;
    f.core.agents.set_config("s", "model", "opus".into()).await.unwrap();
    f.write(&second, "fake-plan.json", r#"{"slow":1500}"#);
    f.refuse(OWN, now() + HOUR);
    f.log.lock().clear();
    f.core.agents.prompt("s", "two".into()).unwrap();
    tokio::time::timeout(Duration::from_secs(20), async {
        while !f.home(&second).join("resumed-with.json").exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the chat moves");
    tokio::time::sleep(Duration::from_millis(200)).await;
    f.core.agents.cancel("s").await.unwrap();
    tokio::time::timeout(Duration::from_secs(20), async {
        while f.core.agents.is_running("s") {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the turn ends");
    tokio::time::sleep(Duration::from_millis(1_800)).await;
    assert!(!f.home(&second).join("prompted-with.json").exists(), "the next account got a prompt after Stop");

    f.write(&second, "fake-plan.json", "{}");
    assert!(f.say("three").await.starts_with("second@example.test"), "the chat still works");
    assert_eq!(f.switches().len(), 1, "and says once that it moved");
}

#[tokio::test(flavor = "multi_thread")]
async fn root_keeps_only_its_own_tools_on_another_account() {
    let f = Fixture::new();
    f.core.refresh_accounts("claude").await.unwrap();
    let second = f.add("second@example.test").await;
    let mut session = f.core.store.session("s").unwrap();
    session.id = suneiro_core::root::ROOT_ID.into();
    f.core.store.add_session(&session).unwrap();
    f.say_in(&session.id, "one").await;
    f.refuse(OWN, now() + HOUR);
    assert!(f.say_in(&session.id, "two").await.starts_with("second@example.test"));
    let resumed: serde_json::Value = serde_json::from_slice(&std::fs::read(f.home(&second).join("resumed-with.json")).unwrap()).unwrap();
    let options = &resumed["_meta"]["claudeCode"]["options"];
    assert_eq!(options["tools"], serde_json::json!([]));
    assert_eq!(options["settingSources"], serde_json::json!([]));
    assert_eq!(options["strictMcpConfig"], true);
    assert_eq!(options["allowedTools"].as_array().unwrap().len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_chat_that_moves_without_its_conversation_gets_the_whole_chat() {
    let f = Fixture::new();
    f.core.refresh_accounts("claude").await.unwrap();
    let second = f.add("second@example.test").await;
    f.core.agents.register(AgentDef {
        id: "one".into(),
        name: "one".into(),
        command: "node".into(),
        args: vec![concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/switch_acp.mjs").into(), "one".into()],
    });
    f.core.switch_model("s", "one", "small", None).await.unwrap();
    f.say("my word is plum").await;
    // The next account doesn't find the conversation that Claude began on the first one.
    let projects = f.home(&second).join("projects");
    std::fs::remove_file(&projects).unwrap();
    std::fs::create_dir(&projects).unwrap();
    f.refuse(OWN, now() + HOUR);
    f.core.switch_model("s", "claude", "sonnet", None).await.unwrap();
    let answer = f.say("and what is it?").await;
    assert!(answer.contains("second@example.test heard"), "{answer}");
    assert!(answer.contains("my word is plum") && answer.contains("and what is it?"), "it knows nothing of the chat: {answer}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_chat_that_started_to_use_paid_credits_moves_on_with_the_next_message() {
    let f = Fixture::new();
    f.core.refresh_accounts("claude").await.unwrap();
    f.add("second@example.test").await;
    std::fs::write(f.dir.path().join("own/fake-paid.json"), "").unwrap();
    assert!(f.say("one").await.starts_with("own@example.test"));
    assert!(f.say("two").await.starts_with("second@example.test"));
}

#[tokio::test(flavor = "multi_thread")]
async fn accounts_are_added_ordered_and_kept_across_a_restart() {
    let f = Fixture::new();
    f.core.refresh_accounts("claude").await.unwrap();
    let second = f.add("second@example.test").await;
    let third = f.add("third@example.test").await;
    assert_eq!(f.emails(), ["own@example.test", "second@example.test", "third@example.test"]);
    let mode = std::fs::metadata(f.home(&second)).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o700, "only the user can open an account's directory");

    f.core.order_accounts("claude", &[third.clone(), OWN.into(), second.clone()]).unwrap();
    assert!(f.core.order_accounts("claude", &[third.clone(), third.clone(), second.clone()]).is_err());
    assert!(f.core.order_accounts("claude", &[third, second]).is_err());

    let again = open(f.dir.path(), &Arc::default());
    let emails: Vec<String> = again.accounts.list("claude").unwrap().iter().map(|a| a.label()).collect();
    assert_eq!(emails, ["third@example.test", "own@example.test", "second@example.test"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_chat_uses_the_first_account_and_continues_after_a_reorder() {
    let f = Fixture::new();
    f.core.refresh_accounts("claude").await.unwrap();
    let second = f.add("second@example.test").await;
    assert_eq!(f.say("one").await, "own@example.test heard one");
    f.core.agents.set_config("s", "model", "opus".into()).await.unwrap();
    f.core.agents.set_config("s", "effort", "max".into()).await.unwrap();
    f.core.order_accounts("claude", &[second.clone(), OWN.into()]).unwrap();
    assert_eq!(f.say("two").await, "second@example.test heard one,two", "same conversation, other account");
    let ran = std::fs::read_to_string(f.home(&second).join("prompted-with.json")).unwrap();
    assert_eq!(ran, r#"{"model":"opus","effort":"max"}"#, "the user's model and effort stay");
    assert_eq!(f.core.session_accounts()["s"], second);
    assert_eq!(f.switches(), [("second@example.test".to_string(), None)], "no limit is claimed for a reorder");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_reorder_is_not_blamed_on_a_limit_of_a_model_the_chat_left() {
    let f = Fixture::new();
    f.core.refresh_accounts("claude").await.unwrap();
    let second = f.add("second@example.test").await;
    f.say("one").await;
    f.core.agents.set_config("s", "model", "opus".into()).await.unwrap();
    // The account runs out after its last check, so the provider refuses the turn.
    f.write(OWN, "fake-usage.json", r#"{"rate_limits_available":true,"rate_limits":{"five_hour":{"utilization":20,"resets_at":"2099-01-01T00:00:00Z"},"model_scoped":[{"display_name":"Opus","utilization":100,"resets_at":"2099-01-01T00:00:00Z"}]}}"#);
    f.write(OWN, "fake-limit.json", r#"{"message":"Internal error: You've reached your Opus limit for this week."}"#);
    assert_eq!(f.say("two").await, format!("second@example.test heard one,two,{CONTINUED}"));
    assert_eq!(f.switches(), [("second@example.test".to_string(), Some("weekly · Opus".to_string()))]);

    f.allow(OWN);
    f.core.agents.set_config("s", "model", "sonnet".into()).await.unwrap();
    assert!(f.say("three").await.starts_with("own@example.test"), "Sonnet has quota left");
    f.core.order_accounts("claude", &[second, OWN.into()]).unwrap();
    assert!(f.say("four").await.starts_with("second@example.test"));
    assert_eq!(f.switches(), [("second@example.test".to_string(), None)], "the order moved the chat, not the Opus limit");
}

#[tokio::test(flavor = "multi_thread")]
async fn signing_out_removes_the_login_but_not_the_shared_conversations() {
    let f = Fixture::new();
    f.core.refresh_accounts("claude").await.unwrap();
    let second = f.add("second@example.test").await;
    f.core.order_accounts("claude", &[second.clone(), OWN.into()]).unwrap();
    assert_eq!(f.say("one").await, "second@example.test heard one");

    std::fs::write(f.home(&second).join("logout-fails"), "").unwrap();
    assert!(f.core.sign_out_account("claude", &second).await.is_err());
    assert!(f.home(&second).exists(), "a login that is still there keeps its entry");
    std::fs::remove_file(f.home(&second).join("logout-fails")).unwrap();

    f.core.sign_out_account("claude", &second).await.unwrap();
    assert!(!f.home(&second).exists());
    assert_eq!(f.emails(), ["own@example.test"]);
    assert_eq!(std::fs::read_to_string(f.dir.path().join("own/CLAUDE.md")).unwrap(), "my rules");
    assert_eq!(f.say("two").await, "own@example.test heard one,two");
}

#[tokio::test(flavor = "multi_thread")]
async fn unfinished_duplicate_and_api_key_sign_ins_leave_nothing_behind() {
    let f = Fixture::new();
    f.core.refresh_accounts("claude").await.unwrap();
    for login in [None, Some(r#"{"email":"own@example.test"}"#), Some(r#"{"email":"key@example.test","authMethod":"api_key"}"#)] {
        let id = f.core.begin_sign_in("claude", None).unwrap().id;
        if let Some(login) = login {
            std::fs::write(f.home(&id).join("fake-login.json"), login).unwrap();
        }
        assert!(f.core.finish_sign_in("claude", &id).await.is_err());
        assert!(!f.home(&id).exists());
    }
    assert_eq!(f.emails(), ["own@example.test"]);

    // The app quit in the middle of a sign-in: the next check cleans it up.
    let id = f.core.begin_sign_in("claude", None).unwrap().id;
    sign_in(&f.home(&id), "lost@example.test");
    let again = open(f.dir.path(), &Arc::default());
    again.refresh_accounts("claude").await.unwrap();
    assert!(!f.home(&id).exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn an_expired_first_account_is_skipped_but_an_api_key_is_never_a_replacement() {
    let f = Fixture::new();
    f.core.refresh_accounts("claude").await.unwrap();
    let second = f.add("second@example.test").await;
    f.core.order_accounts("claude", &[second.clone(), OWN.into()]).unwrap();
    std::fs::remove_file(f.home(&second).join("fake-login.json")).unwrap();
    f.core.refresh_accounts("claude").await.unwrap();
    assert_eq!(f.emails(), ["second@example.test", "own@example.test"], "an expired login keeps its label");
    assert_eq!(f.say("one").await, "own@example.test heard one");

    sign_in(&f.home(&second), "second@example.test");
    std::fs::write(f.dir.path().join("own/fake-login.json"), r#"{"email":"own@example.test","authMethod":"api_key"}"#).unwrap();
    f.core.refresh_accounts("claude").await.unwrap();
    std::fs::remove_file(f.home(&second).join("fake-login.json")).unwrap();
    f.core.refresh_accounts("claude").await.unwrap();
    f.core.agents.prompt("s", "two".into()).unwrap();
    tokio::time::timeout(Duration::from_secs(20), async {
        while f.core.session_accounts()["s"] != second {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("stays on the signed-out subscription instead of a billed key");
}
