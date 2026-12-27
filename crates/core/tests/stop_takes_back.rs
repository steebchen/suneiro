//! Agents without live steering: a message sent "now" stops the turn and goes out in its place. The user's Stop takes it back, as long as the
//! agent doesn't have it.
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use suneiro_core::{AgentDef, Core, Event, Repo, Workspace};

const STOPPED: &str = "Not sent: the task was stopped.";

struct Chat {
    core: Arc<Core>,
    log: Arc<Mutex<Vec<Event>>>,
    sid: String,
    dir: tempfile::TempDir,
    /// Saving the checkpoint's event takes a while: between the decision for the message and its prompt.
    slow_saving: Arc<AtomicBool>,
}

impl Chat {
    async fn new(steering: bool) -> Self {
        std::env::set_var("SUNEIRO_NO_AI_TITLES", "1");
        let dir = tempfile::tempdir().unwrap();
        let log: Arc<Mutex<Vec<Event>>> = Arc::default();
        let slow_saving: Arc<AtomicBool> = Arc::default();
        let (sink, slow) = (log.clone(), slow_saving.clone());
        let sink = move |e| {
            if matches!(e, Event::Checkpoint { .. }) && slow.load(Ordering::SeqCst) {
                // Everything else runs on meanwhile.
                tokio::task::block_in_place(|| std::thread::sleep(Duration::from_millis(300)));
            }
            sink.lock().push(e);
        };
        let core = Core::new(&dir.path().join("data"), Arc::new(sink)).unwrap();
        let repo = dir.path().join("repo");
        std::fs::create_dir(&repo).unwrap();
        let script = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fake_agent.mjs").to_string();
        let args = if steering { vec!["node".into(), script] } else { vec!["FAKE_NO_STEER=1".into(), "node".into(), script] };
        core.agents.register(AgentDef { id: "fake".into(), name: "Fake".into(), command: "env".into(), args });
        let path = repo.display().to_string();
        core.store.add_repo(&Repo { id: "r".into(), name: "r".into(), path: path.clone(), default_branch: "main".into() }).unwrap();
        let ws = Workspace {
            id: "w".into(), repo_id: "r".into(), name: "w".into(), branch: "b".into(), base_branch: "main".into(), path,
            status: "ready".into(), created_at: 0, title: String::new(), archived_at: None, delete_at: None, unread: false,
        };
        core.store.add_workspace(&ws).unwrap();
        let sid = core.create_session("w", "fake", None, None).unwrap().id;
        let chat = Self { core, log, sid, dir, slow_saving };
        chat.until("connected", |c| c.has(|e| matches!(e, Event::SessionConfig { .. }))).await;
        chat
    }
    fn has(&self, pred: impl Fn(&Event) -> bool) -> bool {
        self.log.lock().iter().any(pred)
    }
    async fn until(&self, what: &str, done: impl Fn(&Self) -> bool) {
        for _ in 0..800 {
            if done(self) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("timed out waiting for {what}; got {:#?}", self.log.lock());
    }
    /// The messages of the user that the chat shows.
    fn shown(&self) -> Vec<String> {
        self.log.lock().iter().filter_map(|e| match e { Event::UserMessage { text, .. } => Some(text.clone()), _ => None }).collect()
    }
    /// What reached the agent.
    fn received(&self) -> Vec<String> {
        let log = self.log.lock();
        log.iter().filter_map(|e| match e { Event::SessionUpdate { update, .. } => update["content"]["text"].as_str()?.strip_prefix("working on ").map(str::to_owned), _ => None }).collect()
    }
    /// How each turn ended, and whether only for a message that goes out in its place.
    fn ends(&self) -> Vec<(String, bool)> {
        let log = self.log.lock();
        log.iter().filter(|e| matches!(e, Event::TurnEnd { .. })).map(|e| serde_json::to_value(e).unwrap()).map(|e| (e["stopReason"].as_str().unwrap().into(), e["forMessage"] == true)).collect()
    }
    fn state(&self) -> String {
        self.log.lock().iter().rev().find_map(|e| match e { Event::SessionState { state, .. } => Some(state.clone()), _ => None }).unwrap()
    }
    fn errors(&self) -> Vec<String> {
        self.log.lock().iter().filter_map(|e| match e { Event::SessionState { error, .. } => error.clone(), _ => None }).collect()
    }
    async fn start(&self, text: &str) {
        self.core.agents.prompt(&self.sid, text.into()).unwrap();
        self.reached(text).await;
    }
    async fn reached(&self, text: &str) {
        self.until(&format!("{text:?} at the agent"), |c| c.received().iter().any(|t| t == text)).await;
    }
    async fn at_rest(&self) {
        self.until("the turn's end", |c| !c.core.agents.is_running(&c.sid) && c.state() != "running").await;
    }
    fn now(&self, text: &str) -> tokio::task::JoinHandle<anyhow::Result<String>> {
        let (core, sid, text) = (self.core.clone(), self.sid.clone(), text.to_string());
        tokio::spawn(async move { core.steer(&sid, text, vec![]).await })
    }
    async fn stop(&self) {
        self.core.cancel_prompt(&self.sid).await.unwrap();
    }
    fn git(&self, args: &[&str]) {
        assert!(suneiro_core::env::std_command("git").args(args).current_dir(self.dir.path().join("repo")).status().unwrap().success());
    }
    /// From now on there are checkpoints.
    fn checkpoints(&self) {
        for args in [&["init", "-q"][..], &["config", "user.name", "Test"], &["config", "user.email", "test@example.invalid"], &["commit", "-q", "--allow-empty", "-m", "start"]] {
            self.git(args);
        }
    }
    /// From now on a checkpoint takes a second.
    async fn slow_checkpoints(&self) {
        self.checkpoints();
        self.git(&["config", "filter.slow.clean", "sleep 1; cat"]);
        let repo = self.dir.path().join("repo");
        std::fs::write(repo.join(".gitattributes"), "*.txt filter=slow\n").unwrap();
        std::fs::write(repo.join("a.txt"), "a\n").unwrap();
    }
}
async fn pause(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}
fn taken_back(result: Result<anyhow::Result<String>, tokio::task::JoinError>) {
    match result.unwrap() {
        Err(e) => assert_eq!(e.to_string(), STOPPED),
        Ok(how) => panic!("the message went out ({how}) after the Stop"),
    }
}
fn cancelled(for_message: bool) -> (String, bool) {
    ("cancelled".into(), for_message)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stop_while_the_turn_is_being_stopped_takes_the_message_back() {
    let c = Chat::new(false).await;
    c.start("slow to stop one").await;
    let now = c.now("slow two");
    pause(100).await;
    c.stop().await;
    taken_back(now.await);
    c.at_rest().await;
    pause(300).await;
    assert_eq!((c.shown(), c.received()), (vec!["slow to stop one".to_string()], vec!["slow to stop one".to_string()]));
    assert_eq!((c.ends(), c.state(), c.errors()), (vec![cancelled(false)], "idle".into(), vec![]));
    // The user's Send: once.
    c.start("slow two").await;
    c.at_rest().await;
    assert_eq!((c.shown().len(), c.received().len()), (2, 2));
    c.core.shutdown();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stop_after_the_turns_end_but_before_the_agent_has_the_message_takes_it_back() {
    let c = Chat::new(false).await;
    c.start("slow one").await;
    c.slow_checkpoints().await;
    let now = c.now("slow two");
    c.until("the turn's end", |c| c.ends().len() == 1).await;
    // The files are being saved for the next turn.
    pause(300).await;
    assert_eq!(c.received(), ["slow one"]);
    c.stop().await;
    taken_back(now.await);
    c.at_rest().await;
    assert_eq!((c.shown(), c.received()), (vec!["slow one".to_string()], vec!["slow one".to_string()]));
    // That end was for the message. The Stop came later, and is said by the answer.
    assert_eq!((c.ends(), c.state(), c.errors()), (vec![cancelled(true)], "idle".into(), vec![]));
    c.core.shutdown();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stop_after_the_handover_stops_the_messages_own_turn() {
    let c = Chat::new(false).await;
    c.start("slow one").await;
    let now = c.now("slow two");
    c.reached("slow two").await;
    c.stop().await;
    assert_eq!(now.await.unwrap().unwrap(), "interrupted");
    c.at_rest().await;
    assert_eq!((c.shown(), c.received()), (vec!["slow one".to_string(), "slow two".into()], vec!["slow one".to_string(), "slow two".into()]));
    assert_eq!((c.ends(), c.errors()), (vec![cancelled(true), cancelled(false)], vec![]));
    c.core.shutdown();
}

#[tokio::test(flavor = "multi_thread")]
async fn whenever_the_stop_comes_the_message_is_either_back_or_with_the_agent() {
    let c = Chat::new(false).await;
    for i in 0..24u64 {
        let (one, two) = (format!("slow {i} one"), format!("slow {i} two"));
        c.start(&one).await;
        let now = c.now(&two);
        pause(i * 4).await;
        c.stop().await;
        let back = now.await.unwrap();
        c.at_rest().await;
        let there = (c.shown().contains(&two), c.received().contains(&two));
        match back {
            Err(e) => assert_eq!((e.to_string().as_str(), there), (STOPPED, (false, false)), "{i}"),
            // It was with the agent, or the Stop came even before it.
            Ok(_) => assert_eq!(there, (true, true), "{i}"),
        }
        assert_eq!(c.errors(), Vec::<String>::new(), "{i}");
    }
    c.core.shutdown();
}

#[tokio::test(flavor = "multi_thread")]
async fn two_messages_sent_now_both_reach_the_agent_in_order_and_no_end_is_a_stop() {
    let c = Chat::new(false).await;
    c.start("slow to stop one").await;
    c.slow_checkpoints().await;
    let two = c.now("slow two");
    pause(50).await;
    let three = c.now("slow three");
    assert_eq!(two.await.unwrap().unwrap(), "interrupted");
    assert_eq!(three.await.unwrap().unwrap(), "interrupted");
    c.reached("slow three").await;
    assert_eq!(c.received(), ["slow to stop one", "slow two", "slow three"]);
    assert_eq!(c.shown(), c.received());
    assert_eq!((c.ends(), c.errors()), (vec![cancelled(true), cancelled(true)], vec![]));
    c.at_rest().await;
    assert_eq!(c.ends().last().unwrap(), &("end_turn".to_string(), false));
    c.core.shutdown();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stop_takes_back_every_message_on_its_way() {
    let c = Chat::new(false).await;
    c.start("slow to stop one").await;
    let two = c.now("slow two");
    pause(50).await;
    let three = c.now("slow three");
    pause(50).await;
    c.stop().await;
    taken_back(two.await);
    taken_back(three.await);
    c.at_rest().await;
    pause(200).await;
    assert_eq!((c.shown().len(), c.received().len(), c.ends()), (1, 1, vec![cancelled(false)]));
    c.core.shutdown();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_sent_now_lets_the_one_before_it_reach_the_agent_first() {
    let c = Chat::new(false).await;
    c.slow_checkpoints().await;
    // An ordinary message, still on its way.
    c.core.agents.prompt(&c.sid, "slow one".into()).unwrap();
    let two = c.now("slow two");
    assert_eq!(two.await.unwrap().unwrap(), "interrupted");
    c.reached("slow two").await;
    assert_eq!((c.received(), c.errors()), (vec!["slow one".to_string(), "slow two".into()], vec![]));
    assert_eq!(c.ends(), [cancelled(true)]);
    c.core.shutdown();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_sent_now_after_the_users_stop_doesnt_undo_the_stop() {
    let c = Chat::new(false).await;
    c.start("slow to stop one").await;
    let (core, sid) = (c.core.clone(), c.sid.clone());
    let stop = tokio::spawn(async move { core.cancel_prompt(&sid).await });
    pause(100).await;
    // The agent is still stopping.
    assert!(c.ends().is_empty());
    assert_eq!(c.now("slow two").await.unwrap().unwrap(), "interrupted");
    stop.await.unwrap().unwrap();
    c.reached("slow two").await;
    // By this end the app holds the other waiting messages.
    assert_eq!((c.ends(), c.errors()), (vec![cancelled(false)], vec![]));
    c.core.shutdown();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_sent_now_after_a_stop_the_agent_ignores_still_reaches_it() {
    let c = Chat::new(false).await;
    c.start("slow and deaf").await;
    let (core, sid) = (c.core.clone(), c.sid.clone());
    let stop = tokio::spawn(async move { core.cancel_prompt(&sid).await });
    pause(100).await;
    assert_eq!(c.now("slow two").await.unwrap().unwrap(), "interrupted");
    stop.await.unwrap().unwrap();
    c.reached("slow two").await;
    assert_eq!(c.received(), ["slow and deaf", "slow two"]);
    // Whatever the stopped turn ends as, it holds the other waiting messages.
    assert!(!c.ends().contains(&cancelled(true)), "{:?}", c.ends());
    c.core.shutdown();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stop_is_over_with_its_own_turn_and_never_ends_the_next_one() {
    let c = Chat::new(false).await;
    c.start("slow to stop one").await;
    let (core, sid) = (c.core.clone(), c.sid.clone());
    let stop = tokio::spawn(async move { core.cancel_prompt(&sid).await });
    pause(100).await;
    // Its turn goes on for longer than a stop waits for the agent.
    assert_eq!(c.now("slow and deaf").await.unwrap().unwrap(), "interrupted");
    c.reached("slow and deaf").await;
    tokio::time::timeout(Duration::from_secs(2), stop).await.expect("the Stop still waits, now for the next turn").unwrap().unwrap();
    assert!(c.core.agents.is_running(&c.sid));
    assert_eq!((c.ends(), c.errors()), (vec![cancelled(false)], vec![]));
    c.core.shutdown();
}

#[tokio::test(flavor = "multi_thread")]
async fn the_next_messages_stop_never_overtakes_the_prompt_before_it() {
    let c = Chat::new(false).await;
    c.start("slow one").await;
    c.checkpoints();
    c.slow_saving.store(true, Ordering::SeqCst);
    let two = c.now("slow two");
    pause(50).await;
    let three = c.now("slow three");
    assert_eq!(two.await.unwrap().unwrap(), "interrupted");
    assert_eq!(three.await.unwrap().unwrap(), "interrupted");
    c.reached("slow three").await;
    assert_eq!(c.received(), ["slow one", "slow two", "slow three"]);
    // An agent that gets the stop before the prompt works on to the end.
    assert_eq!((c.ends(), c.errors()), (vec![cancelled(true), cancelled(true)], vec![]));
    c.core.shutdown();
}

#[tokio::test(flavor = "multi_thread")]
async fn the_users_stop_never_overtakes_the_prompt() {
    let c = Chat::new(false).await;
    c.start("slow one").await;
    c.checkpoints();
    c.slow_saving.store(true, Ordering::SeqCst);
    let two = c.now("slow two");
    // Decided for the message, but its prompt isn't written yet.
    c.until("the message in the chat", |c| c.shown().len() == 2).await;
    assert_eq!(c.received(), ["slow one"]);
    c.stop().await;
    assert_eq!(two.await.unwrap().unwrap(), "interrupted");
    c.at_rest().await;
    assert_eq!(c.received(), ["slow one", "slow two"]);
    assert_eq!((c.ends(), c.errors()), (vec![cancelled(true), cancelled(false)], vec![]));
    c.core.shutdown();
}

#[tokio::test(flavor = "multi_thread")]
async fn an_agent_that_doesnt_stop_is_ended_for_the_message_and_that_is_no_failure() {
    let c = Chat::new(false).await;
    c.start("slow and deaf").await;
    assert_eq!(c.now("slow two").await.unwrap().unwrap(), "interrupted");
    c.reached("slow two").await;
    assert_eq!((c.ends(), c.errors()), (vec![cancelled(true)], vec![]));
    c.core.shutdown();
}

#[tokio::test(flavor = "multi_thread")]
async fn an_agent_with_live_steering_stays_as_it_is() {
    let c = Chat::new(true).await;
    c.start("slow to stop one").await;
    assert_eq!(c.now("also this").await.unwrap().unwrap(), "injected");
    assert_eq!(c.now("and this").await.unwrap().unwrap(), "injected");
    assert!(c.core.agents.is_running(&c.sid));
    assert!(c.ends().is_empty());
    c.stop().await;
    c.at_rest().await;
    assert_eq!((c.shown(), c.ends()), (vec!["slow to stop one".to_string(), "also this".into(), "and this".into()], vec![cancelled(false)]));
    // Nothing runs: an ordinary message.
    assert_eq!(c.now("slow two").await.unwrap().unwrap(), "sent");
    c.reached("slow two").await;
    c.core.shutdown();
}
