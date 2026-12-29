//! Messages that wait in Suneiro Cloud. Each is a paid turn: it never goes out twice, nor after the user's Stop.
use super::*;
#[path = "pause_tests.rs"]
mod pause_tests;

/// What becomes of the next write to the queue.
#[derive(Clone, Copy, PartialEq)]
enum Way {
    Take,
    /// Taken, but the answer is lost.
    TakeSilently,
    /// Lost on the way there.
    Lose,
    Refuse(u16, &'static str),
}
type Hook = Box<dyn Fn() + Send>;
type ReadHook = Box<dyn FnOnce(&mut Fake) + Send>;
/// The cloud's queue as its documentation describes it, as far as these tests need it.
struct Fake {
    id: String,
    on: bool,
    task: Value,
    queue: Vec<Value>,
    events: Vec<Value>,
    taken: HashMap<String, Value>,
    way: Way,
    /// Whether the cloud can say what it did with a key.
    lookup: bool,
    /// The turns that started, by their text.
    turns: Vec<String>,
    /// Runs once, while a write waits for its answer.
    meanwhile: Option<Hook>,
    /// Runs once, before the task is read.
    before_read: Option<ReadHook>,
}
impl Fake {
    fn emit(&mut self, kind: &str, payload: Value) {
        let seq = self.events.len() + 1;
        self.events.push(json!({"schemaVersion":1,"id":format!("e{seq}"),"taskId":self.id,"seq":seq,"turnId":null,"ts":"2026-10-30T12:00:00.123Z","type":kind,"payload":payload}));
        self.task["lastSeq"] = json!(seq);
    }
    fn status(&mut self, status: &str) {
        self.task["status"] = json!(status);
        self.emit("status", json!({"status":status}));
    }
    fn begin(&mut self, text: &str, queued: Option<&str>) {
        self.turns.push(text.into());
        self.task.as_object_mut().unwrap().remove("pauseState");
        let mut payload = json!({"text":text});
        if let Some(id) = queued {
            payload["queuedId"] = json!(id);
        }
        self.emit("user_message", payload);
        self.status("running");
    }
    fn changed(&mut self) {
        let held = self.queue.iter().filter(|i| i["state"] == "held").count();
        let waiting = self.queue.len() - held;
        self.emit("queue_changed", json!({"waiting":waiting,"held":held}));
    }
    fn add(&mut self, text: &str) -> String {
        let id = uuid::Uuid::new_v4().to_string();
        self.queue
            .push(json!({"id":id,"text":text,"version":1,"state":"waiting"}));
        self.changed();
        id
    }
    /// The task as only its own read and an answer with a `queuedId` show it.
    fn with_queue(&self) -> Value {
        let mut task = self.task.clone();
        if !self.queue.is_empty() {
            task["queue"] = json!(self.queue);
        }
        task
    }
    /// The turn has ended well, and the next message goes out.
    fn end_turn(&mut self) {
        self.emit("turn_completed", json!({"stopReason":"end_turn"}));
        self.status("idle");
        if self.queue.first().is_some_and(|i| i["state"] == "waiting") {
            let item = self.queue.remove(0);
            self.begin(item["text"].as_str().unwrap(), item["id"].as_str());
            self.changed();
        }
    }
    fn stop(&mut self) {
        for item in &mut self.queue {
            item["state"] = json!("held");
            item["code"] = json!("task_stopped");
        }
        self.emit("cancelled", json!({}));
        self.status("cancelled");
        self.changed();
    }
    fn write(&mut self, r: &Request) -> std::result::Result<Value, (u16, &'static str)> {
        let running = self.task["status"] == "running";
        let path = r.path.rsplit_once(&self.id).unwrap().1.to_owned();
        if path == "/cancel" {
            self.stop();
            return Ok(json!({"task":self.task,"commandId":"cancel"}));
        }
        if path == "/messages" {
            let text = r.body["prompt"].as_str().unwrap();
            let when = r.body["whenBusy"].as_str();
            if when.is_some() && !self.on {
                return Err((409, "queue_unavailable"));
            }
            if !running && (when.is_none() || self.queue.is_empty()) {
                self.begin(text, None);
                return Ok(json!({"task":self.task,"commandId":"turn"}));
            }
            if when.is_none() {
                return Err((409, "turn_active"));
            }
            let id = self.add(text);
            return Ok(json!({"task":self.with_queue(),"queuedId":id}));
        }
        let mut parts = path.strip_prefix("/queue/").unwrap().split('/');
        let (id, step) = (parts.next().unwrap(), parts.next());
        let at = self.queue.iter().position(|i| i["id"] == id);
        if r.method == "DELETE" {
            if let Some(at) = at {
                self.queue.remove(at);
                self.changed();
            }
            return Ok(json!({"task":self.with_queue(),"queuedId":id}));
        }
        if !self.on {
            return Err((409, "queue_unavailable"));
        }
        let Some(at) = at else {
            return Err((404, "queue_item_not_found"));
        };
        match step {
            Some("editing") => {
                self.queue[at]["editingUntil"] = if r.body["done"] == true {
                    Value::Null
                } else {
                    json!("2026-10-30T12:02:00.000Z")
                };
            }
            Some("send") if running => {
                self.queue[at]["state"] = json!("waiting");
                self.queue[at].as_object_mut().unwrap().remove("code");
            }
            Some("send") => {
                let item = self.queue.remove(at);
                self.begin(item["text"].as_str().unwrap(), Some(id));
            }
            _ => {
                self.queue[at]["text"] = r.body["prompt"].clone();
                self.queue[at]["version"] = json!(2);
            }
        }
        self.changed();
        Ok(json!({"task":self.with_queue(),"queuedId":id}))
    }
}
type Shared = Arc<Mutex<Fake>>;
async fn fake(on: bool, status: &str) -> (Server, Shared) {
    let id = uuid::Uuid::new_v4().to_string();
    let mut task = fixture_task(&id, status, 0);
    task["turns"] = json!([]);
    let fake = Arc::new(Mutex::new(Fake {
        id,
        on,
        task,
        queue: vec![],
        events: vec![],
        taken: HashMap::new(),
        way: Way::Take,
        lookup: true,
        turns: vec![],
        meanwhile: None,
        before_read: None,
    }));
    let shared = fake.clone();
    let server = server(move |r| {
        let mut s = shared.lock();
        let coded = |status, code: &str| Reply {
            status,
            body: json!({"error":{"code":code,"message":"the server's own words","details":{"allowed":5,"said":"the server's own words"}}}),
            drop: false,
        };
        let lost = || Reply {
            status: 200,
            body: Value::Null,
            drop: true,
        };
        if r.path == "/v1/capabilities" {
            let mut caps = draft_capabilities();
            caps["features"]["messageQueue"] = json!(s.on);
            caps["limits"] = json!({"maxQueuedMessages":5});
            return Reply::ok(caps);
        }
        if r.path.starts_with("/v1/tasks?") {
            return Reply::ok(json!({"tasks":[]}));
        }
        if let Some(key) = r.path.strip_prefix("/v1/operations/") {
            if !s.lookup {
                return coded(503, "fixture_error");
            }
            return match s.taken.get(key) {
                Some(result) => Reply::ok(json!({"result":result})),
                None => coded(404, "not_found"),
            };
        }
        let task_path = format!("/v1/tasks/{}", s.id);
        if let Some(after) = r.path.strip_prefix(&format!("{task_path}/events?after=")) {
            let after: usize = after.parse().unwrap();
            return Reply::ok(
                json!({"events":s.events[after..],"lastSeq":s.events.len(),"hasMore":false}),
            );
        }
        if r.method == "GET" && r.path == task_path {
            if let Some(hook) = s.before_read.take() {
                hook(&mut s);
            }
            return Reply::ok(snapshot(s.with_queue()));
        }
        let key = r.headers.get("idempotency-key").cloned();
        if key.is_none() && !r.path.ends_with("/editing") {
            return coded(400, "invalid_idempotency_key");
        }
        if let Some(result) = key.as_ref().and_then(|key| s.taken.get(key)) {
            return Reply::ok(result.clone());
        }
        let stop = r.path.ends_with("/cancel");
        let way = if stop { Way::Take } else { s.way };
        if !stop {
            if let Some(meanwhile) = s.meanwhile.take() {
                meanwhile();
            }
        }
        match way {
            Way::Lose => return lost(),
            Way::Refuse(status, code) => return coded(status, code),
            _ => {}
        }
        match s.write(r) {
            Ok(answer) => {
                if let Some(key) = key {
                    s.taken.insert(key, answer.clone());
                }
                if way == Way::TakeSilently {
                    return lost();
                }
                Reply::ok(answer)
            }
            Err((status, code)) => coded(status, code),
        }
    })
    .await;
    (server, fake)
}
struct Chat {
    server: Server,
    fake: Shared,
    _dir: tempfile::TempDir,
    store: Arc<Store>,
    cloud: Arc<Cloud>,
    vault: Arc<Vault>,
    events: Arc<Mutex<Vec<Value>>>,
}
/// A chat of a task that this app has read.
async fn chat(on: bool, status: &str) -> Result<Chat> {
    let (server, fake) = fake(on, status).await;
    let (_dir, store, cloud, vault, events) = setup(&server.endpoint);
    cloud.connect_key("tenant-secret").await?;
    let id = fake.lock().id.clone();
    attach(&store, &cloud, Some(&id));
    cloud.queue_refresh("session").await?;
    Ok(Chat {
        server,
        fake,
        _dir,
        store,
        cloud,
        vault,
        events,
    })
}
type Said = std::result::Result<bool, Value>;
impl Chat {
    async fn queue(&self, text: &str, when: &str, key: &str) -> Said {
        let sent = self
            .cloud
            .queue_message("session", text.into(), vec![], when, key)
            .await;
        sent.map_err(|e| problem(&e))
    }
    async fn change(&self, id: &str, change: QueueChange) -> Said {
        let done = self
            .cloud
            .queue_change("session", id, change, &new_key())
            .await;
        done.map_err(|e| problem(&e))
    }
    async fn send(&self, text: &str) -> Result<bool> {
        self.cloud
            .send("session", text.into(), vec![], Some(new_key()))
            .await
    }
    /// The watcher's read, which tells only what is new.
    async fn look(&self) -> Result<()> {
        let link = self.cloud.session_link("session")?;
        self.cloud.sync_once(&link, false).await
    }
    /// The writes that went out: method, the path after the task, and body.
    fn writes(&self) -> Vec<(String, String, String)> {
        let id = self.fake.lock().id.clone();
        let all = self.server.requests.lock();
        all.iter()
            .filter(|r| r.method != "GET")
            .map(|r| {
                let path = r.path.rsplit_once(&id).unwrap().1.to_owned();
                (r.method.clone(), path, r.raw_body.clone())
            })
            .collect()
    }
    fn posts(&self) -> Vec<Request> {
        let all = self.server.requests.lock();
        let posts = all.iter().filter(|r| r.path.ends_with("/messages"));
        posts.cloned().collect()
    }
    fn lists(&self) -> Vec<Value> {
        let events = self.events.lock();
        let lists = events.iter().filter(|e| e["type"] == "cloudQueue");
        lists.cloned().collect()
    }
    fn list(&self) -> Value {
        self.lists().pop().expect("a list")
    }
    fn pauses(&self) -> Vec<Value> {
        let events = self.events.lock();
        let pauses = events.iter().filter(|e| e["type"] == "cloudPause");
        pauses.cloned().collect()
    }
    fn pause(&self) -> Value {
        self.pauses().pop().expect("a pause")
    }
    fn turns(&self) -> Vec<String> {
        self.fake.lock().turns.clone()
    }
}
fn problem(error: &anyhow::Error) -> Value {
    let problem = error.downcast_ref::<QueueProblem>();
    serde_json::to_value(problem.expect("a typed error")).unwrap()
}
fn new_key() -> String {
    uuid::Uuid::new_v4().to_string()
}
fn texts(list: &Value) -> Vec<&str> {
    let items = list["items"].as_array().or(list["held"].as_array());
    let texts = items.into_iter().flatten().map(|i| i["text"].as_str());
    texts.map(Option::unwrap).collect()
}
const SEND: QueueChange = QueueChange::Send { now: false };
const NOW: QueueChange = QueueChange::Send { now: true };

#[tokio::test]
async fn without_the_feature_no_request_has_when_busy_and_no_list_is_told() -> Result<()> {
    let chat = chat(false, "idle").await?;
    assert!(!chat.send("One").await?);
    let said = chat.queue("Two", "queue", &new_key()).await.unwrap_err();
    assert_eq!(said["code"], "queue_unavailable");
    assert_eq!(said["definite"], true);
    let posts = chat.posts();
    assert_eq!(posts.len(), 1);
    assert_eq!(posts[0].raw_body, r#"{"prompt":"One"}"#);
    assert_eq!(chat.lists(), Vec::<Value>::new());
    Ok(())
}

#[tokio::test]
async fn a_message_waits_goes_next_or_is_a_turn_and_the_list_is_the_clouds() -> Result<()> {
    let chat = chat(true, "idle").await?;
    let key = new_key();
    assert_eq!(chat.queue("One", "queue", &key).await, Ok(false));
    assert_eq!(chat.queue("Two", "queue", &new_key()).await, Ok(true));
    assert_eq!(chat.queue("Now", "stop", &new_key()).await, Ok(true));
    let bodies: Vec<_> = chat.posts().iter().map(|r| r.body.clone()).collect();
    assert_eq!(
        bodies,
        [
            json!({"prompt":"One","whenBusy":"queue"}),
            json!({"prompt":"Two","whenBusy":"queue"}),
            json!({"prompt":"Now","whenBusy":"stop"})
        ]
    );
    let list = chat.list();
    assert_eq!(texts(&list), ["Two", "Now"]);
    assert_eq!(list["limit"], 5);
    assert_eq!(list.get("held"), None);
    // The same key again is the same message.
    assert_eq!(chat.queue("One", "queue", &key).await, Ok(false));
    assert_eq!(chat.posts().len(), 3);
    Ok(())
}

#[tokio::test]
async fn a_follow_up_waits_for_a_turn_that_another_device_began_first() -> Result<()> {
    let chat = chat(true, "idle").await?;
    chat.fake.lock().begin("From the phone", None);
    assert!(chat.send("One").await?);
    assert_eq!(
        chat.posts()[0].raw_body,
        r#"{"prompt":"One","whenBusy":"queue"}"#
    );
    assert_eq!(texts(&chat.list()), ["One"]);
    assert_eq!(chat.turns(), ["From the phone"]);
    Ok(())
}

#[tokio::test]
async fn every_change_of_a_waiting_message_is_one_request_as_on_the_web() -> Result<()> {
    let chat = chat(true, "running").await?;
    let (a, b, c) = {
        let mut fake = chat.fake.lock();
        (fake.add("A"), fake.add("B"), fake.add("C"))
    };
    let edit = new_key();
    let hold = |version, done| {
        chat.cloud
            .queue_editing("session", &a, &edit, version, done)
    };
    hold(Some(1), false).await?;
    chat.look().await?;
    let until = 1_793_361_720_000_i64;
    assert_eq!(chat.list()["items"][0]["editingUntil"], until);
    // Extended, and closed.
    hold(Some(1), false).await?;
    hold(None, true).await?;
    let save = QueueChange::Save {
        prompt: "A2".into(),
        expected_version: 1,
        edit_id: edit.clone(),
    };
    assert_eq!(chat.change(&a, save).await, Ok(false));
    assert_eq!(chat.change(&b, NOW).await, Ok(false));
    assert_eq!(chat.change(&b, SEND).await, Ok(false));
    assert_eq!(chat.change(&c, QueueChange::Delete).await, Ok(false));
    let held = json!({"editId":edit,"expectedVersion":1}).to_string();
    let closed = json!({"editId":edit,"done":true}).to_string();
    let saved = json!({"prompt":"A2","expectedVersion":1,"editId":edit}).to_string();
    let expected = [
        ("POST", format!("/queue/{a}/editing"), held.clone()),
        ("POST", format!("/queue/{a}/editing"), held),
        ("POST", format!("/queue/{a}/editing"), closed),
        ("PATCH", format!("/queue/{a}"), saved),
        (
            "POST",
            format!("/queue/{b}/send"),
            r#"{"whenBusy":"stop"}"#.into(),
        ),
        ("POST", format!("/queue/{b}/send"), "{}".into()),
        ("DELETE", format!("/queue/{c}"), String::new()),
    ]
    .map(|(method, path, body)| (method.to_owned(), path, body));
    assert_eq!(chat.writes(), expected);
    assert_eq!(texts(&chat.list()), ["A2", "B"]);
    // Gone: its row learns why, and none of the server's own words.
    let said = chat.change(&c, SEND).await.unwrap_err();
    assert_eq!(said["code"], "queue_item_not_found");
    assert_eq!(said["details"], json!({"allowed":5}));
    assert!(!said.to_string().contains("own words"));
    Ok(())
}

#[tokio::test]
async fn a_lost_answer_is_looked_up_by_its_key_and_the_message_is_sent_once() -> Result<()> {
    let chat = chat(true, "running").await?;
    chat.fake.lock().way = Way::TakeSilently;
    assert_eq!(chat.queue("One", "queue", &new_key()).await, Ok(true));
    let id = chat.list()["items"][0]["id"].as_str().unwrap().to_owned();
    assert_eq!(chat.change(&id, SEND).await, Ok(false));
    assert_eq!(chat.writes().len(), 2);
    chat.fake.lock().end_turn();
    chat.look().await?;
    assert_eq!(chat.turns(), ["One"]);
    assert_eq!(chat.writes().len(), 2);
    Ok(())
}

#[tokio::test]
async fn while_the_cloud_cannot_say_whether_it_has_a_message_nothing_goes_out() -> Result<()> {
    let chat = chat(true, "running").await?;
    let key = new_key();
    {
        let mut fake = chat.fake.lock();
        fake.way = Way::TakeSilently;
        fake.lookup = false;
    }
    let said = chat.queue("One", "queue", &key).await.unwrap_err();
    assert_eq!(said["operation"], key);
    assert_eq!(
        (&said["definite"], said.get("missing")),
        (&json!(false), None)
    );
    // Neither this one nor another.
    for (text, key) in [("One", key.clone()), ("Two", new_key())] {
        assert!(chat.queue(text, "queue", &key).await.is_err());
    }
    assert!(chat.cloud.queue_lookup("session", &key).await.is_err());
    assert_eq!(chat.posts().len(), 1);
    // Now it says that it has it.
    chat.fake.lock().lookup = true;
    assert_eq!(chat.queue("One", "queue", &key).await, Ok(true));
    assert_eq!(chat.posts().len(), 1);
    assert_eq!(texts(&chat.list()), ["One"]);
    Ok(())
}

#[tokio::test]
async fn a_change_without_a_clear_answer_is_asked_for_before_it_goes_out_again() -> Result<()> {
    let chat = chat(true, "idle").await?;
    let id = chat.fake.lock().add("One");
    {
        let mut fake = chat.fake.lock();
        fake.way = Way::TakeSilently;
        fake.lookup = false;
    }
    let key = new_key();
    let send = || chat.cloud.queue_change("session", &id, SEND, &key);
    for _ in 0..2 {
        let said = problem(&send().await.unwrap_err());
        assert_eq!(said["operation"], key);
    }
    assert_eq!(chat.writes().len(), 1);
    chat.fake.lock().lookup = true;
    assert!(!send().await?);
    assert_eq!((chat.writes().len(), chat.turns()), (1, vec!["One".into()]));
    // One that never arrived goes out again under the same key.
    let id = chat.fake.lock().add("Two");
    chat.fake.lock().way = Way::Lose;
    let key = new_key();
    let send = || chat.cloud.queue_change("session", &id, NOW, &key);
    assert_eq!(problem(&send().await.unwrap_err())["missing"], true);
    assert_eq!(chat.store.cloud_entry(&key)?.unwrap().state, "uncertain");
    chat.fake.lock().way = Way::Take;
    assert!(!send().await?);
    let keys: Vec<_> = {
        let all = chat.server.requests.lock();
        let mine = all.iter().filter(|r| r.path.contains(&id));
        mine.map(|r| r.headers["idempotency-key"].clone()).collect()
    };
    assert_eq!(keys, [key.clone(), key.clone()]);
    // After a restart its row is gone, so nobody asks for it, nor sends it, any more.
    let id = chat.fake.lock().add("Three");
    chat.fake.lock().way = Way::Lose;
    let key = new_key();
    let sent = chat.cloud.queue_change("session", &id, SEND, &key).await;
    assert!(sent.is_err());
    chat.cloud.detach();
    let (cloud, _) = open(&chat.store, &chat.vault)?;
    assert_eq!(chat.store.cloud_entry(&key)?.unwrap().state, "given_up");
    chat.server.requests.lock().clear();
    cloud.connect("session").await?;
    let all = chat.server.requests.lock();
    assert!(all
        .iter()
        .all(|r| !r.path.contains(&key) && r.method == "GET"));
    Ok(())
}

#[tokio::test]
async fn a_message_lost_on_the_way_goes_again_byte_for_byte_also_after_a_restart() -> Result<()> {
    let chat = chat(true, "running").await?;
    let key = new_key();
    chat.fake.lock().way = Way::Lose;
    let said = chat.queue("One", "stop", &key).await.unwrap_err();
    assert_eq!(
        (&said["operation"], &said["missing"]),
        (&json!(key), &json!(true))
    );
    let past = chat.queue("Two", "queue", &new_key()).await.unwrap_err();
    assert_eq!(past["code"], "earlier_unconfirmed");
    // The key belongs to this text only.
    assert!(chat.queue("Other", "stop", &key).await.is_err());
    assert_eq!(chat.posts().len(), 1);
    // The app starts again: the message is in the chat, and only the user sends it.
    chat.cloud.detach();
    let (cloud, events) = open(&chat.store, &chat.vault)?;
    cloud.connect("session").await?;
    let events = events.lock().clone();
    let back = events
        .iter()
        .find(|e| e["type"] == "messageLookup" && e["state"] == "unsure");
    assert_eq!(back.unwrap()["text"], "One");
    assert_eq!(chat.posts().len(), 1);
    chat.fake.lock().way = Way::Take;
    let again = cloud.send("session", "One".into(), vec![], Some(key)).await;
    assert!(again?, "it waits");
    let posts = chat.posts();
    assert_eq!(posts.len(), 2);
    assert_eq!(posts[0].raw_body, posts[1].raw_body);
    let sent_under = |r: &Request| r.headers["idempotency-key"].clone();
    assert_eq!(sent_under(&posts[0]), sent_under(&posts[1]));
    assert_eq!(chat.fake.lock().queue.len(), 1);
    Ok(())
}

#[tokio::test]
async fn a_message_that_the_user_took_away_never_goes_out_and_holds_up_nothing() -> Result<()> {
    let chat = chat(true, "running").await?;
    let key = new_key();
    chat.fake.lock().way = Way::Lose;
    assert!(chat.queue("One", "queue", &key).await.is_err());
    chat.cloud.queue_forget("session", &key)?;
    chat.fake.lock().way = Way::Take;
    assert!(chat.queue("One", "queue", &key).await.is_err());
    assert_eq!(chat.queue("Two", "queue", &new_key()).await, Ok(true));
    let posts = chat.posts();
    let bodies: Vec<_> = posts.iter().map(|r| &r.body["prompt"]).collect();
    assert_eq!(bodies, ["One", "Two"]);
    assert_eq!(texts(&chat.list()), ["Two"]);
    Ok(())
}

#[tokio::test]
async fn a_message_on_its_way_does_not_go_out_after_stop() -> Result<()> {
    for when in ["queue", "stop"] {
        let chat = chat(true, "running").await?;
        // The app still reads the task when the user sends, and then presses Stop.
        let lock = chat.cloud.lock("session");
        let reading = lock.lock().await;
        let key = new_key();
        let said = {
            let send = chat.queue("One", when, &key);
            tokio::pin!(send);
            let waits = tokio::time::timeout(Duration::from_millis(50), &mut send).await;
            assert!(waits.is_err(), "it is on its way");
            chat.cloud.cancel("session").await?;
            drop(reading);
            send.await.unwrap_err()
        };
        assert_eq!(said["code"], "task_stopped");
        assert_eq!(said["definite"], true);
        assert_eq!((chat.posts().len(), chat.turns().len()), (0, 0));
        // The user's own Send after that is a new wish.
        assert_eq!(chat.queue("One", when, &key).await, Ok(false));
        assert_eq!(chat.turns(), ["One"]);
    }
    Ok(())
}

#[tokio::test]
async fn a_follow_up_in_an_idle_chat_does_not_go_out_after_stop_either() -> Result<()> {
    for on in [true, false] {
        let chat = chat(on, "idle").await?;
        let lock = chat.cloud.lock("session");
        let reading = lock.lock().await;
        let error = {
            let send = chat.send("One");
            tokio::pin!(send);
            let waits = tokio::time::timeout(Duration::from_millis(50), &mut send).await;
            assert!(waits.is_err(), "it is on its way");
            chat.cloud.cancel("session").await?;
            drop(reading);
            send.await.unwrap_err()
        };
        let refused = matches!(error.downcast_ref(), Some(Unsent::Refused { .. }));
        assert!(refused, "the text goes back to its box");
        assert_eq!((chat.posts().len(), chat.turns().len()), (0, 0));
        chat.send("One").await?;
        assert_eq!(chat.turns(), ["One"]);
    }
    Ok(())
}

/// The three ways in which a message goes out.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Out {
    FollowUp,
    Queued,
    FromTheList,
}
#[tokio::test]
async fn a_message_that_met_the_users_stop_on_its_way_is_stopped_once_more() -> Result<()> {
    for out in [Out::FollowUp, Out::Queued, Out::FromTheList] {
        for answered in [true, false] {
            let status = if out == Out::FollowUp {
                "idle"
            } else {
                "running"
            };
            let chat = chat(true, status).await?;
            let id = match out {
                Out::FollowUp => String::new(),
                _ => chat.fake.lock().add("Waits"),
            };
            {
                let mut fake = chat.fake.lock();
                if !answered {
                    fake.way = Way::TakeSilently;
                    fake.lookup = false;
                }
                // The user's Stop reached the cloud first, so it didn't hold what comes behind it.
                let cloud = Arc::downgrade(&chat.cloud);
                fake.meanwhile = Some(Box::new(move || {
                    cloud.upgrade().unwrap().count_stop("session")
                }));
            }
            let taken = match out {
                Out::FollowUp => chat.send("One").await.is_ok(),
                Out::Queued => chat.queue("One", "queue", &new_key()).await.is_ok(),
                Out::FromTheList => chat.change(&id, NOW).await.is_ok(),
            };
            assert_eq!(taken, answered, "{out:?}");
            let writes = chat.writes();
            assert_eq!(writes.len(), 2, "{writes:?}");
            assert_eq!(writes[1].1, "/cancel");
            let fake = chat.fake.lock();
            assert!(fake.queue.iter().all(|i| i["state"] == "held"));
            assert_eq!(fake.task["status"], "cancelled");
        }
    }
    Ok(())
}

#[tokio::test]
async fn stop_holds_what_waits_and_the_app_sends_none_of_it() -> Result<()> {
    let chat = chat(true, "running").await?;
    assert_eq!(chat.queue("One", "queue", &new_key()).await, Ok(true));
    chat.cloud.cancel("session").await?;
    for _ in 0..3 {
        chat.look().await?;
    }
    let item = &chat.list()["items"][0];
    assert_eq!(
        (&item["state"], &item["code"]),
        (&json!("held"), &json!("task_stopped"))
    );
    assert_eq!(chat.turns(), Vec::<String>::new());
    assert_eq!(chat.writes().len(), 2, "the message and the Stop");
    Ok(())
}

#[tokio::test]
async fn a_message_that_went_out_is_in_the_chat_before_it_leaves_the_list() -> Result<()> {
    let chat = chat(true, "running").await?;
    let id = chat.fake.lock().add("One");
    // `queue_changed` has only numbers: the task is read.
    chat.look().await?;
    assert_eq!(texts(&chat.list()), ["One"]);
    chat.events.lock().clear();
    // Its turn begins between the read of the events and that of the task.
    chat.fake.lock().before_read = Some(Box::new(|fake| fake.end_turn()));
    chat.look().await?;
    let events = chat.events.lock().clone();
    let sent = events
        .iter()
        .position(|e| e["event"]["queuedId"] == json!(id));
    let list = events.iter().position(|e| e["type"] == "cloudQueue");
    assert!(sent.unwrap() < list.unwrap());
    assert!(texts(&events[list.unwrap()]).is_empty());
    let history = chat.cloud.events("session")?;
    assert!(history.iter().any(|e| e["queuedId"] == json!(id)));
    // A list that is as it was is no news.
    chat.events.lock().clear();
    chat.look().await?;
    assert_eq!(chat.lists(), Vec::<Value>::new());
    Ok(())
}

/// A turn can end with a question. Only the last one counts, and an older cloud never says so.
#[tokio::test]
async fn the_task_says_whether_its_last_turn_asks() -> Result<()> {
    let chat = chat(true, "idle").await?;
    let asks = || -> Value {
        let events = chat.events.lock();
        let last = events.iter().rfind(|e| e["type"] == "cloudTask");
        last.expect("the task")["asks"].clone()
    };
    for (turns, said) in [
        (json!([]), Value::Null),
        (json!([{"id":"t1"}]), Value::Null),
        (json!([{"id":"t1","asks":"yes"}]), Value::Null),
        (json!([{"id":"t1"},{"id":"t2","asks":true}]), json!("t2")),
        (json!([{"id":"t2","asks":true},{"id":"t3"}]), Value::Null),
    ] {
        chat.fake.lock().task["turns"] = turns.clone();
        chat.cloud.queue_refresh("session").await?;
        assert_eq!(asks(), said, "{turns}");
    }
    Ok(())
}

#[tokio::test]
async fn a_task_has_its_title_from_the_cloud_and_the_users_own_name_wins() -> Result<()> {
    let chat = chat(true, "running").await?;
    let told = || -> Vec<Value> {
        let events = chat.events.lock();
        let titles = events.iter().filter(|e| e["type"] == "sessionTitle");
        titles.map(|e| e["title"].clone()).collect()
    };
    // An older cloud has none, or Root's marker.
    for title in [
        Value::Null,
        json!(" "),
        json!("[From Root] Sent by the user's Root chat"),
    ] {
        chat.fake.lock().task["title"] = title;
        chat.cloud.queue_refresh("session").await?;
    }
    assert_eq!(chat.store.session("session")?.title, "");
    for _ in 0..2 {
        chat.fake.lock().task["title"] = json!("Fix the\n login ");
        chat.cloud.queue_refresh("session").await?;
    }
    assert_eq!(told(), ["Fix the login"], "once, on one line");
    // Renamed on another device.
    chat.fake.lock().task["title"] = json!("Login");
    chat.look().await?;
    assert_eq!(chat.store.session("session")?.title, "Login");
    assert_eq!(told(), ["Fix the login", "Login"]);
    // In the archive's list, too, where the app has no chats.
    let listed = || Ok::<_, anyhow::Error>(chat.store.all_workspaces()?[0].title.clone());
    assert_eq!(listed()?, "Login");
    assert_eq!(chat.store.workspace("workspace")?.title, "");
    chat.store.set_workspace_title("workspace", "Mine")?;
    chat.cloud.queue_refresh("session").await?;
    assert_eq!(listed()?, "Mine");
    Ok(())
}

#[tokio::test]
async fn an_answer_that_never_has_the_list_does_not_empty_it() -> Result<()> {
    let chat = chat(true, "running").await?;
    chat.fake.lock().add("One");
    chat.look().await?;
    let task = chat.fake.lock().task.clone();
    let take = |answer: Value| -> Result<Value> {
        chat.cloud.accepted_snapshot("workspace", &answer)?;
        chat.cloud.emit_queue("session", true)?;
        Ok(chat.list())
    };
    assert_eq!(
        texts(&take(json!({"task":task,"commandId":"turn"}))?),
        ["One"]
    );
    // One about a waiting message has it, and then nothing waits.
    assert!(texts(&take(json!({"task":task,"queuedId":"x"}))?).is_empty());
    Ok(())
}

#[tokio::test]
async fn a_paused_task_gets_neither_when_busy_nor_send() -> Result<()> {
    let chat = chat(true, "cancelled").await?;
    let id = {
        let mut fake = chat.fake.lock();
        fake.task["pauseState"] = json!("paused");
        let id = fake.add("One");
        fake.queue[0]["state"] = json!("held");
        id
    };
    chat.look().await?;
    assert_eq!(chat.pause()["pause"], "paused");
    let said = chat.queue("Two", "queue", &new_key()).await.unwrap_err();
    assert_eq!(said["code"], "task_paused");
    for change in [SEND, NOW] {
        let said = chat.change(&id, change).await.unwrap_err();
        assert_eq!(said["code"], "task_paused");
    }
    assert_eq!(chat.writes(), vec![]);
    // Only the person's own Continue goes on with the task.
    let error = chat.send("By itself").await.unwrap_err();
    let error = serde_json::to_value(error.downcast_ref::<Unsent>())?;
    assert_eq!(
        (&error["outcome"], &error["code"]),
        (&json!("refused"), &json!("task_paused"))
    );
    assert_eq!(chat.writes(), vec![]);
    let goes_on = chat
        .cloud
        .continue_task("session", "Go on".into(), vec![], None);
    assert!(!goes_on.await?);
    assert_eq!(chat.posts()[0].raw_body, r#"{"prompt":"Go on"}"#);
    chat.look().await?;
    assert_eq!(chat.pause()["pause"], Value::Null);
    assert_eq!(chat.change(&id, QueueChange::Delete).await, Ok(false));
    Ok(())
}

#[tokio::test]
async fn an_unclear_waiting_message_is_not_tried_again_in_a_paused_task() -> Result<()> {
    let chat = chat(true, "running").await?;
    let key = new_key();
    chat.fake.lock().way = Way::Lose;
    assert!(chat.queue("One", "queue", &key).await.is_err());
    {
        let mut fake = chat.fake.lock();
        fake.way = Way::Take;
        fake.task["pauseState"] = json!("pausing");
        fake.status("cancelled");
    }
    chat.look().await?;
    let sent = chat
        .cloud
        .send("session", "One".into(), vec![], Some(key.clone()))
        .await;
    assert!(matches!(
        sent.unwrap_err().downcast_ref(),
        Some(Unsent::Unclear { .. })
    ));
    assert_eq!(
        chat.queue("One", "queue", &key).await.unwrap_err()["operation"],
        key
    );
    assert_eq!(chat.posts().len(), 1);
    Ok(())
}

#[tokio::test]
async fn switched_off_what_is_held_is_told_and_nothing_is_sent_again() -> Result<()> {
    let chat = chat(true, "running").await?;
    let id = chat.fake.lock().add("One");
    chat.look().await?;
    chat.fake.lock().on = false;
    let said = chat.queue("Two", "queue", &new_key()).await.unwrap_err();
    assert_eq!(said["code"], "queue_unavailable");
    let list = chat.list();
    assert_eq!((&list["items"], texts(&list)), (&Value::Null, vec!["One"]));
    assert!(chat.cloud.is_running("session"), "the turn runs on");
    let writes = chat.writes().len();
    assert!(chat.change(&id, SEND).await.is_err());
    assert_eq!(chat.writes().len(), writes);
    assert_eq!(chat.change(&id, QueueChange::Delete).await, Ok(false));
    assert!(texts(&chat.list()).is_empty());
    // Switched on again: a message that waits says so.
    chat.fake.lock().on = true;
    chat.fake.lock().add("Three");
    chat.look().await?;
    assert_eq!(chat.list()["items"][0]["text"], "Three");
    Ok(())
}

#[tokio::test]
async fn a_full_list_says_how_many_it_takes_and_the_key_is_free_again() -> Result<()> {
    let chat = chat(true, "idle").await?;
    let key = new_key();
    chat.fake.lock().way = Way::Refuse(409, "queue_full");
    let said = chat.queue("One", "queue", &key).await.unwrap_err();
    assert_eq!(
        (&said["code"], &said["details"]),
        (&json!("queue_full"), &json!({"allowed":5}))
    );
    assert!(!said["message"].as_str().unwrap().contains("Phantom"));
    let error = chat.send("One").await.unwrap_err();
    let error = serde_json::to_value(error.downcast_ref::<Unsent>())?;
    assert_eq!(error["outcome"], "refused");
    assert_eq!(
        (&error["code"], &error["details"]),
        (&json!("queue_full"), &json!({"allowed":5}))
    );
    chat.fake.lock().way = Way::Take;
    assert_eq!(chat.queue("One", "queue", &key).await, Ok(false));
    assert_eq!(chat.turns(), ["One"]);
    Ok(())
}
