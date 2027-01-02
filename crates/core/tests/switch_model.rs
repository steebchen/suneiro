//! A chat goes on with another model, of its own agent or of another one, and nothing of it is lost.
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use serde_json::json;
use suneiro_core::{AgentDef, Core, Event, Repo, Workspace};

struct Chat {
    dir: tempfile::TempDir,
    core: Arc<Core>,
    log: Arc<Mutex<Vec<Event>>>,
    id: String,
}

fn open(dir: &std::path::Path) -> (Arc<Core>, Arc<Mutex<Vec<Event>>>) {
    std::env::set_var("SUNEIRO_NO_AI_TITLES", "1");
    let log: Arc<Mutex<Vec<Event>>> = Arc::default();
    let events = log.clone();
    let sink = move |event| {
        if matches!(&event, Event::SessionUpdate { update, .. } if update["used"] == 7) {
            tokio::task::block_in_place(|| std::thread::sleep(Duration::from_millis(500)));
        }
        events.lock().push(event);
    };
    let core = Core::new(dir, Arc::new(sink)).unwrap();
    for name in ["one", "two"] {
        core.agents.register(AgentDef {
            id: name.into(),
            name: name.into(),
            command: "node".into(),
            args: vec![concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/switch_acp.mjs").into(), name.into()],
        });
    }
    (core, log)
}

impl Chat {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let (core, log) = open(dir.path());
        let path = dir.path().display().to_string();
        core.store.add_repo(&Repo { id: "r".into(), name: "r".into(), path: path.clone(), default_branch: "main".into() }).unwrap();
        let workspace = Workspace {
            id: "w".into(), repo_id: "r".into(), name: "w".into(), branch: "b".into(), base_branch: "main".into(), path, status: "ready".into(),
            created_at: 0, title: "w".into(), archived_at: None, delete_at: None, unread: false,
        };
        core.store.add_workspace(&workspace).unwrap();
        let id = core.create_session("w", "one", Some("big".into()), Some("high".into())).unwrap().id;
        Self { dir, core, log, id }
    }

    fn restart(&mut self) {
        self.core.shutdown();
        (self.core, self.log) = open(self.dir.path());
    }

    async fn until(&self, what: &str, done: impl Fn() -> bool) {
        for _ in 0..800 {
            if done() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("timed out: {what}; {:#?}", self.log.lock());
    }

    fn answers(&self) -> Vec<String> {
        let text = |e: &Event| match e {
            Event::SessionUpdate { update, .. } if update["sessionUpdate"] == "agent_message_chunk" => update["content"]["text"].as_str().map(String::from),
            _ => None,
        };
        self.log.lock().iter().filter_map(text).filter(|t| t.contains(':')).collect()
    }

    /// The answer to a message.
    async fn say(&self, text: &str) -> String {
        let before = self.answers().len();
        self.until("the turn before is over", || self.core.agents.prompt(&self.id, text.into()).is_ok()).await;
        self.until("turn", || !self.core.agents.is_running(&self.id) && self.answers().len() > before).await;
        self.answers().pop().unwrap()
    }

    /// A turn that the agent works on for a while.
    async fn work(&self) {
        let words = || self.log.lock().iter().filter(|e| matches!(e, Event::SessionUpdate { update, .. } if update["content"]["text"] == "working ")).count();
        let before = words();
        self.core.agents.prompt(&self.id, "slow".into()).unwrap();
        self.until("output", || words() > before).await;
    }

    /// A message for which the agent can't be started.
    async fn lose(&self, text: &str) {
        std::fs::write(self.dir.path().join("one-broken"), "").unwrap();
        self.core.agents.prompt(&self.id, text.into()).unwrap();
        self.until("error", || self.log.lock().iter().any(|e| matches!(e, Event::SessionState { state, .. } if state == "error"))).await;
        self.until("end", || !self.core.agents.is_running(&self.id)).await;
        std::fs::remove_file(self.dir.path().join("one-broken")).unwrap();
    }

    async fn switch(&self, agent: &str, model: &str) {
        self.core.switch_model(&self.id, agent, model, None).await.unwrap();
    }

    /// The prompts an agent got in its latest conversation, as their blocks of text.
    fn heard(&self, agent: &str) -> Vec<Vec<String>> {
        let mut files: Vec<_> = std::fs::read_dir(self.dir.path()).unwrap().flatten().map(|f| f.path())
            .filter(|p| p.file_name().unwrap().to_str().unwrap().starts_with(&format!("{agent}-")))
            .collect();
        files.sort();
        serde_json::from_slice(&std::fs::read(files.last().unwrap()).unwrap()).unwrap()
    }

    fn markers(&self) -> Vec<(String, String)> {
        let names = |e: &Event| match e {
            Event::ModelSwitched { from, to, .. } => Some((from.model.clone(), to.model.clone())),
            _ => None,
        };
        self.log.lock().iter().filter_map(names).collect()
    }

    fn shown(&self) -> (String, Option<String>, Option<String>) {
        let session = self.core.store.session(&self.id).unwrap();
        (session.agent_id, session.model, session.effort)
    }
}

impl Drop for Chat {
    fn drop(&mut self) {
        self.core.shutdown();
    }
}

fn shown(agent: &str, model: &str, effort: Option<&str>) -> (String, Option<String>, Option<String>) {
    (agent.into(), Some(model.into()), effort.map(String::from))
}

#[tokio::test(flavor = "multi_thread")]
async fn another_agent_goes_on_with_the_whole_conversation_and_the_first_one_learns_what_it_missed() {
    let mut chat = Chat::new();
    assert_eq!(chat.say("my word is plum").await, "one:big:high:build:1");
    chat.core.agents.set_plan_mode(&chat.id, true).await.unwrap();

    chat.switch("two", "other").await;
    assert_eq!(chat.say("what is my word?").await, "two:other:high:plan:1", "plan mode and effort stay");
    let heard = &chat.heard("two")[0];
    assert!(heard[0].contains("my word is plum") && heard[0].contains("one:big:high:build:1"), "{heard:?}");
    assert!(!heard[0].contains("what is my word?"), "the new message is no history");
    assert_eq!(heard[1], "what is my word?");
    assert_eq!(chat.say("and now?").await, "two:other:high:plan:2");
    assert_eq!(chat.heard("two")[1], ["and now?"], "it is told only once");

    chat.switch("one", "small").await;
    assert_eq!(chat.say("back again").await, "one:small:medium:plan:2", "its own conversation, with the nearest effort");
    let heard = &chat.heard("one")[1];
    assert!(heard[0].contains("what is my word?") && heard[0].contains("two:other:high:plan:2") && !heard[0].contains("plum"), "{heard:?}");
    assert_eq!(chat.say("once more").await, "one:small:medium:plan:3");
    assert_eq!(chat.heard("one")[2], ["once more"]);
    assert_eq!(chat.markers(), [("big".into(), "other".into()), ("other".into(), "small".into())]);

    // One chat with everything in it, also after a restart.
    chat.switch("two", "plain").await;
    chat.restart();
    assert_eq!((chat.shown().0.as_str(), chat.shown().1.as_deref()), ("two", Some("plain")));
    assert_eq!(chat.core.store.sessions("w").unwrap().len(), 1);
    let events = chat.core.session_events(&chat.id).unwrap();
    let kinds = |kind: &str| events.iter().filter(|e| e["type"] == kind).count();
    assert_eq!((kinds("userMessage"), kinds("turnEnd"), kinds("modelSwitched")), (5, 5, 3));
    assert!(chat.say("after a restart").await.starts_with("two:plain:"));
    assert_eq!(chat.shown(), shown("two", "plain", None), "this model has no effort");
    let costs: Vec<f64> = chat.core.store.usage_for_session(&chat.id).unwrap().iter().filter_map(|u| u.cost_usd).collect();
    assert_eq!(costs, [1.0; 6], "what one agent cost is not taken off another one's");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_running_turn_ends_as_it_began() {
    let mut chat = Chat::new();
    chat.say("hello").await;
    for (agent, model, next) in [("one", "small", "one:small:medium:build:3"), ("two", "other", "two:other:low:build:1")] {
        let ran = chat.shown();
        let before = chat.answers().len();
        chat.work().await;
        chat.switch(agent, model).await;
        assert_eq!(chat.shown().1.as_deref(), Some(model), "the picker shows it at once");
        assert!(chat.core.agents.is_running(&chat.id));
        chat.until("end", || !chat.core.agents.is_running(&chat.id)).await;
        let answer = chat.answers()[before].clone();
        assert!(answer.starts_with(&format!("one:{}:{}", ran.1.clone().unwrap(), ran.2.unwrap())), "{answer}");
        let usage = chat.core.store.usage_for_session(&chat.id).unwrap();
        let last = usage.iter().rfind(|u| u.input_tokens == 5).unwrap();
        assert_eq!((last.agent.as_str(), Some(&last.model)), ("one", ran.1.as_ref()), "it is booked to the model that answered");
        assert_eq!(chat.say("next").await, next);
        chat.log.lock().clear();
    }
    assert!(chat.heard("two")[0][0].contains("slow"));

    // Closed in the middle of a turn: the choice is not forgotten.
    chat.work().await;
    chat.switch("one", "big").await;
    chat.restart();
    assert!(chat.say("again").await.starts_with("one:big:"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_model_the_agent_refuses_changes_nothing() {
    let chat = Chat::new();
    chat.say("hello").await;
    let error = chat.core.switch_model(&chat.id, "one", "gone", None).await.unwrap_err();
    assert!(format!("{error:#}").contains("no such model"), "{error:#}");
    assert_eq!(chat.shown(), shown("one", "big", Some("high")));
    assert!(chat.markers().is_empty());
    assert_eq!(chat.say("still there?").await, "one:big:high:build:2");
    chat.core.set_config(&chat.id, "model", json!("small")).await.unwrap();
    assert_eq!(chat.say("and now?").await, "one:small:medium:build:3");
    assert_eq!(chat.markers(), [("big".into(), "small".into())]);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_conversation_is_told_until_an_agent_has_answered_it() {
    let chat = Chat::new();
    chat.say("my word is plum").await;
    chat.switch("two", "other").await;
    chat.core.agents.prompt(&chat.id, "fail".into()).unwrap();
    chat.until("error", || chat.log.lock().iter().any(|e| matches!(e, Event::SessionState { state, .. } if state == "error"))).await;
    chat.until("end", || !chat.core.agents.is_running(&chat.id)).await;
    chat.say("try again").await;
    assert!(chat.heard("two")[0][0].contains("plum"));

    // An agent that can't start doesn't take the chat along, and one that lost its conversation gets all of it.
    std::fs::write(chat.dir.path().join("one-broken"), "").unwrap();
    chat.log.lock().clear();
    chat.switch("one", "big").await;
    chat.until("error", || chat.log.lock().iter().any(|e| matches!(e, Event::SessionState { state, .. } if state == "error"))).await;
    std::fs::remove_file(chat.dir.path().join("one-broken")).unwrap();
    for file in std::fs::read_dir(chat.dir.path()).unwrap().flatten().filter(|f| f.file_name().to_str().unwrap().starts_with("one-")) {
        std::fs::remove_file(file.path()).unwrap();
    }
    assert!(chat.say("do you remember?").await.starts_with("one:big:"));
    let heard: Vec<Vec<String>> = chat.heard("one");
    assert!(heard[0][0].contains("plum") && heard[0][0].contains("try again"), "{heard:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_chat_without_messages_just_changes_its_agent() {
    let chat = Chat::new();
    chat.switch("two", "other").await;
    chat.switch("one", "small").await;
    chat.switch("two", "other").await;
    assert!(chat.say("hello").await.starts_with("two:other:"));
    assert_eq!(chat.heard("two")[0], ["hello"]);
    assert!(chat.markers().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_model_that_is_refused_after_the_running_turn_is_taken_back_and_said() {
    let chat = Chat::new();
    chat.say("hello").await;
    chat.work().await;
    chat.switch("one", "gone").await;
    assert_eq!(chat.shown().1.as_deref(), Some("gone"));
    chat.until("end", || !chat.core.agents.is_running(&chat.id)).await;
    let refused = |e: &Event| matches!(e, Event::SessionState { state, error: Some(error), .. } if state == "error" && error.contains("no such model"));
    chat.until("the refusal", || chat.log.lock().iter().any(refused)).await;
    assert_eq!(chat.shown(), shown("one", "big", Some("high")), "the picker shows what answers");
    assert_eq!(chat.say("and now?").await, "one:big:high:build:3");
    assert_eq!(chat.markers(), [("big".into(), "gone".into()), ("gone".into(), "big".into())], "one line less in the chat");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_that_waited_for_a_refused_model_does_not_run_on_the_old_one() {
    let chat = Chat::new();
    chat.say("hello").await;
    chat.work().await;
    chat.switch("one", "gone").await;
    // As the app sends it: at the turn's end, before it knows more.
    let ends = || chat.log.lock().iter().enumerate().filter(|(_, e)| matches!(e, Event::TurnEnd { .. })).map(|(i, _)| i).collect::<Vec<_>>();
    chat.until("turn end", || ends().len() == 2).await;
    let back = chat.log.lock().iter().position(|e| matches!(e, Event::ModelSwitched { to, .. } if to.model == "big"));
    assert!(back.is_some_and(|back| back < ends()[1]), "at the turn's end it is decided already");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_effort_nobody_knows_yet_is_not_shown() {
    let chat = Chat::new();
    chat.say("hello").await;
    chat.work().await;
    chat.switch("two", "other").await;
    chat.switch("one", "small").await;
    assert_eq!(chat.shown(), shown("one", "small", None), "it lacks the effort that the chat had");
    chat.log.lock().clear();
    chat.until("end", || !chat.core.agents.is_running(&chat.id)).await;
    let old = |e: &Event| matches!(e, Event::SessionConfig { config_options, .. } if config_options[0]["currentValue"] == "big");
    assert!(!chat.log.lock().iter().any(old), "what the running agent says of its model is not the picker's");
    assert_eq!(chat.say("next").await, "one:small:medium:build:3", "the wish counts");
    assert_eq!(chat.shown(), shown("one", "small", Some("medium")));
}

#[tokio::test(flavor = "multi_thread")]
async fn what_the_user_answered_goes_along_but_never_a_secret() {
    let chat = Chat::new();
    let asked = |log: &[Event]| log.iter().find_map(|e| match e {
        Event::Question { request_id, .. } | Event::PermissionRequest { request_id, .. } => Some(request_id.clone()),
        _ => None,
    });
    chat.core.agents.prompt(&chat.id, "ask".into()).unwrap();
    chat.until("question", || asked(&chat.log.lock()).is_some()).await;
    let id = asked(&chat.log.lock()).unwrap();
    let answer = json!({"action": "accept", "content": {"colour": "b", "colour_note": "a dark one", "key": "hunter2"}});
    chat.core.agents.answer_question(&chat.id, &id, answer).await.unwrap();
    chat.until("end", || !chat.core.agents.is_running(&chat.id)).await;
    chat.log.lock().clear();
    chat.core.agents.set_plan_mode(&chat.id, true).await.unwrap();
    chat.until("permission prompt", || chat.core.agents.prompt(&chat.id, "permit".into()).is_ok()).await;
    chat.until("permission", || asked(&chat.log.lock()).is_some()).await;
    let id = asked(&chat.log.lock()).unwrap();
    chat.core.agents.respond_permission(&chat.id, &id, Some("n".into())).await.unwrap();
    chat.until("end", || !chat.core.agents.is_running(&chat.id)).await;

    chat.switch("two", "other").await;
    chat.say("go on").await;
    let told = &chat.heard("two")[0][0];
    for part in ["Which colour?", "Blue", "a dark one", "Which key?", "Delete the cache", "No, keep it"] {
        assert!(told.contains(part), "{part} is missing in {told}");
    }
    let stored = serde_json::to_string(&chat.core.session_events(&chat.id).unwrap()).unwrap();
    assert!(!told.contains("hunter2") && !stored.contains("hunter2"), "a secret is neither kept nor passed on");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_choice_while_an_agent_starts_is_for_the_message_after() {
    // A chat that had one agent so far, and then one whose agent has just joined.
    for joined in [false, true] {
        let mut chat = Chat::new();
        chat.say("my word is plum").await;
        chat.restart();
        std::fs::write(chat.dir.path().join(if joined { "slow-two" } else { "slow-one" }), "").unwrap();
        if joined {
            chat.switch("two", "other").await;
        }
        let (now, next) = if joined { (("two", "other"), ("one", "small")) } else { (("one", "big"), ("two", "other")) };
        chat.core.agents.prompt(&chat.id, "second".into()).unwrap();
        chat.switch(next.0, next.1).await;
        assert!(chat.core.agents.is_running(&chat.id) && chat.answers().is_empty(), "the agent still starts");
        chat.until("end", || !chat.core.agents.is_running(&chat.id)).await;
        let answers = chat.answers();
        assert!(answers.len() == 1 && answers[0].starts_with(&format!("{}:{}:high:", now.0, now.1)), "{answers:?}");
        assert!(!joined || chat.heard("two")[0][0].contains("plum"), "it has the history");
        assert!(chat.say("third").await.starts_with(&format!("{}:{}:", next.0, next.1)));
        let told = chat.heard(next.0).pop().unwrap().remove(0);
        assert!(told.contains("second") && told.contains("plum") != joined, "{told}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn messages_that_did_not_reach_the_only_agent_are_told_as_that() {
    for first in [true, false] {
        let mut chat = Chat::new();
        if !first {
            chat.say("hello").await;
        }
        chat.restart();
        chat.lose("the lost word is fig").await;
        chat.say("and now?").await;
        let told = chat.heard("one").pop().unwrap().remove(0);
        assert!(told.contains("the lost word is fig") && told.contains("These messages did not reach you"), "{told}");
        for untrue in ["another model", "without you", "what was done"] {
            assert!(!told.contains(untrue), "{untrue}: {told}");
        }
        chat.say("once more").await;
        assert_eq!(chat.heard("one").last().unwrap(), &["once more"], "it is told only once");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_an_agent_never_got_is_told_when_it_is_back() {
    let mut chat = Chat::new();
    chat.say("hello").await;
    chat.restart();
    chat.lose("the lost word is fig").await;
    chat.switch("two", "other").await;
    chat.say("and you?").await;
    chat.switch("one", "big").await;
    chat.say("back").await;
    let told = &chat.heard("one")[1][0];
    assert!(told.contains("the lost word is fig") && told.contains("and you?") && !told.contains("hello"), "{told}");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_agent_that_failed_in_the_middle_is_not_told_again_what_it_worked_on() {
    let chat = Chat::new();
    chat.say("my word is plum").await;
    chat.switch("two", "other").await;
    chat.core.agents.prompt(&chat.id, "half".into()).unwrap();
    chat.until("error", || chat.log.lock().iter().any(|e| matches!(e, Event::SessionState { state, .. } if state == "error"))).await;
    chat.until("end", || !chat.core.agents.is_running(&chat.id)).await;
    chat.say("go on").await;
    assert!(chat.heard("two")[0][0].contains("plum"));
    assert_eq!(chat.heard("two")[1], ["go on"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_error_that_is_there_before_the_agents_last_words_does_not_hide_them() {
    let chat = Chat::new();
    chat.say("my word is plum").await;
    chat.switch("two", "other").await;
    chat.core.agents.prompt(&chat.id, "half, and its error first".into()).unwrap();
    let at = |what: fn(&Event) -> bool| chat.log.lock().iter().position(what);
    let error = || at(|e| matches!(e, Event::SessionState { state, .. } if state == "error"));
    let words = || at(|e| matches!(e, Event::SessionUpdate { update, .. } if update["content"]["text"] == "half of it "));
    chat.until("both", || error().is_some() && words().is_some() && !chat.core.agents.is_running(&chat.id)).await;
    assert!(words() < error(), "the turn ends with everything that it did");
    chat.say("go on").await;
    assert_eq!(chat.heard("two")[1], ["go on"], "it knows what it worked on");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn the_agent_before_has_ended_with_its_commands_when_the_next_one_starts() {
    let chat = Chat::new();
    chat.say("serve").await;
    let served = || std::fs::metadata(chat.dir.path().join("served")).map_or(0, |m| m.len());
    chat.until("it runs", || served() > 0).await;
    chat.switch("two", "other").await;
    chat.say("hello").await;
    assert!(!chat.dir.path().join("overlap").exists(), "both ran at the same time");
    let after = served();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(served(), after, "a command of the agent before still runs");
}
