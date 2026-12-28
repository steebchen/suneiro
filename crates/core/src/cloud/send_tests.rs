//! What the core says about a cloud task on its way (status, step, late), and what came of
//! a message: accepted, refused or unclear, under one key however often it is tried.
use super::*;

/// What the fixture does with a message.
#[derive(Clone, Copy, PartialEq)]
enum Post {
    Take,
    /// Taken, but the answer is lost.
    TakeSilently,
    /// Lost on the way there.
    Lose,
    Refuse(u16, &'static str),
}
type Meanwhile = Box<dyn Fn(&str) + Send>;
struct Script {
    id: String,
    task: Value,
    events: Vec<Value>,
    post: Post,
    /// Whether the cloud can say what it did with a key.
    lookup: bool,
    taken: HashMap<String, Value>,
    /// The tasks that the account's list has.
    list: Vec<Value>,
    /// Whether the account still has the task's repository.
    repository: bool,
    /// Runs while a message with this key waits for its answer.
    meanwhile: Option<Meanwhile>,
}
impl Script {
    fn emit(&mut self, kind: &str, turn: Option<&str>, payload: Value) {
        let seq = self.events.len() + 1;
        self.events.push(json!({"schemaVersion":1,"id":format!("e{seq}"),"taskId":self.id,"seq":seq,"turnId":turn,"ts":"2026-10-30T12:00:00.123Z","type":kind,"payload":payload}));
        self.task["lastSeq"] = json!(seq);
    }
    fn status(&mut self, payload: Value) {
        self.task["status"] = payload["status"].clone();
        let task = self.task.as_object_mut().unwrap();
        task.remove("step");
        if let Some(step) = payload.get("step") {
            task.insert("step".into(), step.clone());
        }
        self.emit("status", None, payload);
    }
    fn take(&mut self, key: &str, body: &Value) {
        let (turn, command) = (format!("turn-{key}"), format!("command-{key}"));
        self.task["turns"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":turn,"commandId":command}));
        self.emit("user_message", Some(&turn), json!({"text":body["prompt"]}));
        self.status(json!({"status":"queued"}));
        let result = json!({"task":self.task,"commandId":command});
        self.taken.insert(key.into(), result);
    }
}
type Shared = Arc<Mutex<Script>>;
async fn fake_cloud() -> (Server, Shared) {
    let id = uuid::Uuid::new_v4().to_string();
    let mut task = fixture_task(&id, "idle", 0);
    task["turns"] = json!([]);
    task["runtimeCapabilities"] = json!({"images":true});
    let script = Arc::new(Mutex::new(Script {
        id,
        task,
        events: vec![],
        post: Post::Take,
        lookup: true,
        taken: HashMap::new(),
        list: vec![],
        repository: true,
        meanwhile: None,
    }));
    let shared = script.clone();
    let server = server(move |r| {
        let mut s = shared.lock();
        let task_path = format!("/v1/tasks/{}", s.id);
        let coded = |status, code: &str| Reply {
            status,
            body: json!({"error":{"code":code}}),
            drop: false,
        };
        if r.path == "/v1/capabilities" {
            let mut caps = draft_capabilities();
            if !s.repository {
                caps["repositories"] = json!([]);
            }
            return Reply::ok(caps);
        }
        if r.path == "/v1/tasks?limit=100" {
            return Reply::ok(json!({"tasks":s.list}));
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
        if r.path == format!("{task_path}/attachments") {
            let bytes = base64::Engine::decode(
                &base64::engine::general_purpose::STANDARD,
                r.body["data"].as_str().unwrap(),
            )
            .unwrap();
            use sha2::Digest;
            let hash: String = sha2::Sha256::digest(&bytes)
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect();
            return Reply::ok(
                json!({"attachment":{"id":uuid::Uuid::new_v4(),"sha256":hash,"size":bytes.len(),"mimeType":r.body["mimeType"]}}),
            );
        }
        if r.method == "POST" {
            let key = r.headers["idempotency-key"].clone();
            let mut post = s.post;
            if s.taken.contains_key(&key) {
                post = Post::Take;
            } else if matches!(post, Post::Take | Post::TakeSilently) {
                s.take(&key, &r.body);
            }
            if let Some(meanwhile) = &s.meanwhile {
                meanwhile(&key);
            }
            return match post {
                Post::Take => Reply::ok(s.taken[&key].clone()),
                Post::TakeSilently | Post::Lose => Reply {
                    status: 200,
                    body: Value::Null,
                    drop: true,
                },
                Post::Refuse(status, code) => coded(status, code),
            };
        }
        if let Some(after) = r.path.strip_prefix(&format!("{task_path}/events?after=")) {
            let after: usize = after.parse().unwrap();
            return Reply::ok(
                json!({"events":s.events[after..],"lastSeq":s.events.len(),"hasMore":false}),
            );
        }
        if r.path == task_path {
            return Reply::ok(snapshot(s.task.clone()));
        }
        coded(404, "not_found")
    })
    .await;
    (server, script)
}
/// The messages that went out: key and body.
fn posts(server: &Server) -> Vec<(String, String)> {
    server
        .requests
        .lock()
        .iter()
        .filter(|r| r.method == "POST" && (r.path == "/v1/tasks" || r.path.ends_with("/messages")))
        .map(|r| (r.headers["idempotency-key"].clone(), r.raw_body.clone()))
        .collect()
}
#[derive(Debug, PartialEq)]
enum Outcome {
    Accepted,
    Refused,
    /// `missing`: the cloud was asked and doesn't have it (yet).
    Unclear {
        missing: bool,
    },
}
async fn send(cloud: &Arc<Cloud>, text: &str, images: &[String], key: &str) -> Outcome {
    let sent = cloud
        .send("session", text.into(), images.to_vec(), Some(key.into()))
        .await;
    let Err(error) = sent else {
        return Outcome::Accepted;
    };
    match error.downcast_ref::<Unsent>().expect("a typed error") {
        Unsent::Refused { .. } => Outcome::Refused,
        Unsent::Unclear {
            operation, missing, ..
        } => {
            assert_eq!(operation, key);
            Outcome::Unclear { missing: *missing }
        }
    }
}
fn new_key() -> String {
    uuid::Uuid::new_v4().to_string()
}
/// The state the UI has after these events, live or from the history.
fn states(events: &[Value]) -> Vec<Value> {
    events
        .iter()
        .map(|e| {
            if e["type"] == "cloudEvent" {
                &e["event"]
            } else {
                e
            }
        })
        .filter(|e| e["type"] == "sessionState")
        .map(|e| json!([e["state"], e["error"], e["phase"]]))
        .collect()
}
fn lookups(events: &Arc<Mutex<Vec<Value>>>) -> Vec<Value> {
    events
        .lock()
        .iter()
        .filter(|e| e["type"] == "messageLookup")
        .cloned()
        .collect()
}

#[tokio::test]
async fn the_start_of_a_task_is_passed_on_step_by_step() -> Result<()> {
    let (server, script) = fake_cloud().await;
    let (_dir, store, cloud, _, events) = setup(&server.endpoint);
    cloud.connect_key("tenant-secret").await?;
    let id = script.lock().id.clone();
    attach(&store, &cloud, Some(&id));
    for (payload, phase) in [
        (json!({"status":"queued"}), json!({"status":"queued"})),
        (
            json!({"status":"provisioning","step":"repository"}),
            json!({"status":"provisioning","step":"repository"}),
        ),
        // The UI decides what to say of a step it doesn't know.
        (
            json!({"status":"provisioning","step":"warp"}),
            json!({"status":"provisioning","step":"warp"}),
        ),
        // A cloud without steps.
        (
            json!({"status":"provisioning"}),
            json!({"status":"provisioning"}),
        ),
        (json!({"status":"ready"}), json!({"status":"ready"})),
    ] {
        script.lock().status(payload);
        events.lock().clear();
        let link = cloud.session_link("session")?;
        cloud.sync_once(&link, true).await?;
        let expected = json!(["connecting", null, phase]);
        // The event itself, and the snapshot that is read after it.
        assert_eq!(states(&events.lock()), vec![expected.clone(), expected]);
    }
    // From the cache alone, before the cloud answers.
    cloud.detach();
    events.lock().clear();
    script
        .lock()
        .status(json!({"status":"provisioning","step":"agent"}));
    cloud
        .sync_once(&cloud.session_link("session")?, false)
        .await?;
    events.lock().clear();
    let link = cloud.session_link("session")?;
    cloud.emit_snapshot("session", &link.projection, &json!({}), false)?;
    assert_eq!(
        states(&events.lock()),
        vec![json!(["connecting", null, {"status":"provisioning","step":"agent"}])]
    );
    Ok(())
}

#[tokio::test]
async fn an_uncertain_start_is_late_and_no_error_until_the_next_word() -> Result<()> {
    let (server, script) = fake_cloud().await;
    let (_dir, store, cloud, _, events) = setup(&server.endpoint);
    cloud.connect_key("tenant-secret").await?;
    let id = script.lock().id.clone();
    attach(&store, &cloud, Some(&id));
    let late = json!(["connecting", null, {"status":"provisioning","late":true}]);
    script
        .lock()
        .status(json!({"status":"provisioning","step":"agent"}));
    script.lock().emit(
        "error",
        None,
        json!({"code":"launch_uncertain","message":"raw"}),
    );
    cloud
        .sync_once(&cloud.session_link("session")?, true)
        .await?;
    // The snapshot after it still names the step, and doesn't take "late" back.
    assert_eq!(
        states(&events.lock())[1..],
        [
            late.clone(),
            json!(["connecting", null, {"status":"provisioning","step":"agent","late":true}])
        ]
    );
    assert_eq!(states(&cloud.events("session")?).last(), Some(&late));
    // The next word from the cloud takes "late" back.
    events.lock().clear();
    script
        .lock()
        .status(json!({"status":"provisioning","step":"agent"}));
    cloud
        .sync_once(&cloud.session_link("session")?, true)
        .await?;
    let on = json!(["connecting", null, {"status":"provisioning","step":"agent"}]);
    assert_eq!(states(&events.lock()), vec![on.clone(), on]);
    Ok(())
}

/// Phantom's `ready` is only an event: the task itself stays `provisioning` until its first message runs.
#[tokio::test]
async fn a_read_of_the_task_does_not_take_ready_back() -> Result<()> {
    let (server, script) = fake_cloud().await;
    let (_dir, store, cloud, _, events) = setup(&server.endpoint);
    cloud.connect_key("tenant-secret").await?;
    let id = script.lock().id.clone();
    attach(&store, &cloud, Some(&id));
    script
        .lock()
        .status(json!({"status":"provisioning","step":"agent"}));
    script
        .lock()
        .emit("status", None, json!({"status":"ready"}));
    cloud
        .sync_once(&cloud.session_link("session")?, true)
        .await?;
    let ready = json!(["connecting", null, {"status":"ready"}]);
    assert_eq!(states(&events.lock())[1..], [ready.clone(), ready]);
    // It runs now, whatever the events said before.
    script.lock().status(json!({"status":"running"}));
    cloud
        .sync_once(&cloud.session_link("session")?, true)
        .await?;
    assert_eq!(
        states(&events.lock()).last(),
        Some(&json!(["running", null, {"status":"running"}]))
    );
    Ok(())
}

#[tokio::test]
async fn a_history_saved_as_an_error_by_an_older_app_reads_as_late() -> Result<()> {
    let (server, script) = fake_cloud().await;
    let (_dir, store, cloud, _, _) = setup(&server.endpoint);
    cloud.connect_key("tenant-secret").await?;
    let id = script.lock().id.clone();
    attach(&store, &cloud, Some(&id));
    script.lock().status(json!({"status":"provisioning"}));
    script
        .lock()
        .emit("error", None, json!({"code":"launch_uncertain"}));
    script.lock().status(json!({"status":"ready"}));
    cloud
        .sync_once(&cloud.session_link("session")?, true)
        .await?;
    // As the app before this one wrote them.
    for (seq, state, error) in [
        (1, "connecting", Value::Null),
        (
            2,
            "error",
            json!("Cloud execution reported an error; reconnect to reconcile server state"),
        ),
        (3, "connecting", Value::Null),
    ] {
        let old = json!({"type":"sessionState","sessionId":"session","state":state,"error":error,"cloudSeq":seq});
        store.conn.lock().execute(
            "UPDATE cloud_events SET normalized=?2 WHERE seq=?1",
            rusqlite::params![seq, old.to_string()],
        )?;
    }
    let history = cloud.events("session")?;
    assert_eq!(
        states(&history),
        vec![
            json!(["connecting", null, null]),
            json!(["connecting", null, {"status":"provisioning","late":true}]),
            json!(["connecting", null, null]),
        ]
    );
    assert_eq!(history[1]["cloudSeq"], 2);
    Ok(())
}

#[tokio::test]
async fn a_message_is_accepted_refused_or_unclear() -> Result<()> {
    for (post, lookup, expected) in [
        (Post::Take, true, Outcome::Accepted),
        // The answer was lost, and the cloud says at once that it has the message.
        (Post::TakeSilently, true, Outcome::Accepted),
        (
            Post::TakeSilently,
            false,
            Outcome::Unclear { missing: false },
        ),
        (Post::Lose, true, Outcome::Unclear { missing: true }),
        (Post::Lose, false, Outcome::Unclear { missing: false }),
        (
            Post::Refuse(502, "fixture_error"),
            true,
            Outcome::Unclear { missing: true },
        ),
        // The cloud has a request under this key, but can't say what came of it.
        (
            Post::Refuse(409, "operation_uncertain"),
            false,
            Outcome::Unclear { missing: false },
        ),
        (
            Post::Refuse(409, "idempotency_conflict"),
            false,
            Outcome::Unclear { missing: false },
        ),
        (Post::Refuse(400, "fixture_error"), true, Outcome::Refused),
        (Post::Refuse(402, "plan_required"), true, Outcome::Refused),
        (Post::Refuse(429, "daily_limit"), true, Outcome::Refused),
    ] {
        for started in [false, true] {
            let (server, script) = fake_cloud().await;
            let (_dir, store, cloud, _, _) = setup(&server.endpoint);
            cloud.connect_key("tenant-secret").await?;
            let id = script.lock().id.clone();
            attach(&store, &cloud, started.then_some(id.as_str()));
            script.lock().post = post;
            script.lock().lookup = lookup;
            let key = new_key();
            assert_eq!(
                send(&cloud, "do work", &[], &key).await,
                expected,
                "started: {started}"
            );
            let sent = posts(&server);
            assert_eq!(sent.len(), 1, "never sent again by itself");
            assert_eq!(sent[0].0, key, "under the key of the message");
            assert_eq!(
                cloud.unconfirmed("workspace")?,
                matches!(expected, Outcome::Unclear { .. })
            );
            cloud.detach();
        }
    }
    Ok(())
}

#[tokio::test]
async fn every_try_of_a_message_has_one_key_and_one_body() -> Result<()> {
    let (server, script) = fake_cloud().await;
    let (_dir, store, cloud, _, events) = setup(&server.endpoint);
    cloud.connect_key("tenant-secret").await?;
    attach(&store, &cloud, None);
    let key = new_key();
    script.lock().post = Post::Lose;
    script.lock().lookup = false;
    let unknown = Outcome::Unclear { missing: false };
    assert_eq!(send(&cloud, "do work", &[], &key).await, unknown);
    // The cloud can't be asked, so nothing goes out.
    assert_eq!(send(&cloud, "do work", &[], &key).await, unknown);
    assert_eq!(posts(&server).len(), 1);
    // It doesn't have it: the user's next try sends it, and gets lost again.
    script.lock().lookup = true;
    assert_eq!(
        send(&cloud, "do work", &[], &key).await,
        Outcome::Unclear { missing: true }
    );
    assert_eq!(posts(&server).len(), 2);
    // Neither another text under this key nor another message goes past it.
    assert_eq!(send(&cloud, "do other work", &[], &key).await, unknown);
    assert_eq!(
        send(&cloud, "do other work", &[], &new_key()).await,
        Outcome::Refused
    );
    assert_eq!(posts(&server).len(), 2);
    script.lock().post = Post::Take;
    assert_eq!(send(&cloud, "do work", &[], &key).await, Outcome::Accepted);
    let sent = posts(&server);
    assert_eq!(sent.len(), 3);
    assert!(sent.iter().all(|s| *s == sent[0] && s.0 == key), "{sent:?}");
    // Once it was accepted, the same key never sends anything again.
    assert_eq!(send(&cloud, "do work", &[], &key).await, Outcome::Accepted);
    assert_eq!(posts(&server).len(), 3);
    assert_eq!(script.lock().taken.len(), 1);
    let said: Vec<_> = lookups(&events)
        .iter()
        .filter(|e| e["operation"] == key.as_str())
        .map(|e| e["state"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(said.last().map(String::as_str), Some("found"));
    assert!(said.contains(&"checking".into()) && said.contains(&"missing".into()));
    cloud.detach();
    Ok(())
}

#[tokio::test]
async fn a_message_the_cloud_had_all_along_is_not_sent_by_try_again() -> Result<()> {
    let (server, script) = fake_cloud().await;
    let (_dir, store, cloud, _, events) = setup(&server.endpoint);
    cloud.connect_key("tenant-secret").await?;
    let id = script.lock().id.clone();
    attach(&store, &cloud, Some(&id));
    // Somebody else wrote before.
    script
        .lock()
        .emit("user_message", None, json!({"text":"earlier"}));
    let key = new_key();
    script.lock().post = Post::TakeSilently;
    script.lock().lookup = false;
    assert_eq!(
        send(&cloud, "do work", &[], &key).await,
        Outcome::Unclear { missing: false }
    );
    // The chat has its event already, but nobody can say yet that it is this one.
    let link = cloud.session_link("session")?;
    cloud.sync_once(&link, false).await?;
    assert!(cloud.session_link("session")?.cursor >= 2);
    script.lock().lookup = true;
    assert_eq!(send(&cloud, "do work", &[], &key).await, Outcome::Accepted);
    assert_eq!(posts(&server).len(), 1);
    assert_eq!(script.lock().taken.len(), 1);
    // `seen` tells the message's own event (2) from the one before it.
    let found = lookups(&events)
        .into_iter()
        .rfind(|e| e["state"] == "found")
        .unwrap();
    assert_eq!(
        (found["operation"].as_str(), found["seen"].as_u64()),
        (Some(key.as_str()), Some(1))
    );
    cloud.detach();
    Ok(())
}

#[tokio::test]
async fn a_refused_try_frees_the_chat_and_its_key() -> Result<()> {
    let (server, script) = fake_cloud().await;
    let (_dir, store, cloud, _, _) = setup(&server.endpoint);
    cloud.connect_key("tenant-secret").await?;
    let id = script.lock().id.clone();
    attach(&store, &cloud, Some(&id));
    let key = new_key();
    script.lock().post = Post::Lose;
    assert_eq!(
        send(&cloud, "do work", &[], &key).await,
        Outcome::Unclear { missing: true }
    );
    // Only the cloud's own no is a no.
    script.lock().post = Post::Refuse(402, "plan_required");
    assert_eq!(send(&cloud, "do work", &[], &key).await, Outcome::Refused);
    assert!(!cloud.unconfirmed("workspace")?);
    script.lock().post = Post::Take;
    assert_eq!(send(&cloud, "do work", &[], &key).await, Outcome::Accepted);
    assert!(posts(&server).iter().all(|(k, _)| *k == key));
    assert_eq!(script.lock().taken.len(), 1);
    cloud.detach();
    Ok(())
}

/// The cloud took the model off its list after this app had read it. The UI knows the refusal by its code
/// (`isModelRefusal` in cloudModel.ts), so the words are the ones in desktop-cloud-model.test.mjs.
#[tokio::test]
async fn a_model_that_is_not_offered_any_more_is_named_by_its_code_and_nothing_else_is_tried(
) -> Result<()> {
    for started in [false, true] {
        let (server, script) = fake_cloud().await;
        let (_dir, store, cloud, _, _) = setup(&server.endpoint);
        cloud.connect_key("tenant-secret").await?;
        let id = script.lock().id.clone();
        attach(&store, &cloud, started.then_some(id.as_str()));
        script.lock().post = Post::Refuse(400, "unsupported_model");
        let error = cloud
            .send("session", "do work".into(), vec![], Some(new_key()))
            .await
            .unwrap_err();
        assert!(
            matches!(error.downcast_ref(), Some(Unsent::Refused { .. })),
            "started: {started}"
        );
        assert_eq!(
            error.to_string(),
            "Suneiro Cloud refused this (unsupported_model, HTTP 400); it was not retried."
        );
        assert_eq!(posts(&server).len(), 1, "never sent again by itself");
        assert!(!cloud.unconfirmed("workspace")?);
        let model = store.session("session")?.model;
        assert_eq!(model.as_deref(), Some("fixture/model"));
        // The chat is free: what doesn't need the model goes on.
        script.lock().post = Post::Take;
        assert_eq!(cloud.cancel("session").await.is_ok(), started);
        cloud.detach();
    }
    Ok(())
}

/// Otherwise it is back in the text box, and the user sends it once more under another key.
#[tokio::test]
async fn a_refused_try_does_not_take_back_what_the_reader_found_meanwhile() -> Result<()> {
    let (server, script) = fake_cloud().await;
    let (_dir, store, cloud, _, _) = setup(&server.endpoint);
    cloud.connect_key("tenant-secret").await?;
    let id = script.lock().id.clone();
    attach(&store, &cloud, Some(&id));
    let key = new_key();
    script.lock().post = Post::Lose;
    assert_eq!(
        send(&cloud, "Fix the login", &[], &key).await,
        Outcome::Unclear { missing: true }
    );
    // The first request arrives after all, and the reader learns of it before the second one is refused.
    script.lock().post = Post::Refuse(402, "plan_required");
    let reader = store.clone();
    script.lock().meanwhile = Some(Box::new(move |key| {
        reader
            .cloud_command_result(key, Some(&json!({})), false)
            .unwrap();
    }));
    assert_eq!(
        send(&cloud, "Fix the login", &[], &key).await,
        Outcome::Accepted
    );
    Ok(())
}

#[tokio::test]
async fn an_unclear_message_survives_a_restart_with_its_images_and_its_key() -> Result<()> {
    for started in [false, true] {
        let (server, script) = fake_cloud().await;
        let (dir, store, cloud, vault, _) = setup(&server.endpoint);
        let files = dir.path().join("attachments");
        std::fs::create_dir_all(&files)?;
        let image = files.join("a.png");
        std::fs::write(&image, b"\x89PNG\r\n\x1a\nfixture")?;
        let image = std::fs::canonicalize(&image)?.to_str().unwrap().to_owned();
        cloud.configure_attachments(files.clone())?;
        cloud.connect_key("tenant-secret").await?;
        let id = script.lock().id.clone();
        attach(&store, &cloud, started.then_some(id.as_str()));
        let key = new_key();
        script.lock().post = Post::Lose;
        assert_eq!(
            send(&cloud, "look", std::slice::from_ref(&image), &key).await,
            Outcome::Unclear { missing: true }
        );
        cloud.detach();
        drop(cloud);
        // The app ended before it had written down that the answer was lost.
        store.conn.lock().execute(
            "UPDATE cloud_commands SET state='pending' WHERE id=?1",
            [&key],
        )?;
        let (cloud, events) = open(&store, &vault)?;
        cloud.configure_attachments(files.clone())?;
        cloud.connect("session").await?;
        // The chat shows it again, and nothing was sent for that.
        let shown = lookups(&events)
            .into_iter()
            .rfind(|e| e["state"] == "unsure")
            .expect("the message is shown again");
        assert_eq!(shown["operation"], key.as_str());
        assert_eq!(shown["text"], "look");
        assert_eq!(
            std::fs::canonicalize(shown["images"][0].as_str().unwrap())?,
            std::path::PathBuf::from(&image)
        );
        assert_eq!(posts(&server).len(), 1);
        script.lock().post = Post::Take;
        let images: Vec<String> = serde_json::from_value(shown["images"].clone())?;
        assert_eq!(send(&cloud, "look", &images, &key).await, Outcome::Accepted);
        let sent = posts(&server);
        assert_eq!(sent.len(), 2);
        assert_eq!(sent[0], sent[1], "started: {started}");
        let uploads = server
            .requests
            .lock()
            .iter()
            .filter(|r| r.path.ends_with("/attachments"))
            .count();
        assert_eq!(uploads, usize::from(started), "uploaded once");
        cloud.detach();
    }
    Ok(())
}

// ---- A first message whose image is not the one that was sent any more ----

const PNG: &[u8] = b"\x89PNG\r\n\x1a\nfixture";
/// What can happen to an image in the app's folder.
#[derive(Clone, Copy, Debug)]
enum Harm {
    Changed,
    Deleted,
}
impl Harm {
    fn to(self, image: &str) {
        match self {
            Harm::Changed => std::fs::write(image, b"\x89PNG\r\n\x1a\nanother").unwrap(),
            Harm::Deleted => std::fs::remove_file(image).unwrap(),
        }
    }
}
struct Stuck {
    server: Server,
    script: Shared,
    dir: tempfile::TempDir,
    store: Arc<Store>,
    cloud: Arc<Cloud>,
    vault: Arc<Vault>,
    events: Arc<Mutex<Vec<Value>>>,
    images: Vec<String>,
    key: String,
}
/// A task of a repository that this Mac doesn't have.
fn elsewhere() -> Value {
    let mut task = fixture_task(&uuid::Uuid::new_v4().to_string(), "idle", 0);
    task["source"]["repositoryId"] = json!("another");
    task
}
/// This Mac has the repository, so its tasks get a chat.
fn clone_repository(s: &Stuck) {
    let path = s.dir.path().join("clone");
    for args in [
        vec!["init", "-q", path.to_str().unwrap()],
        vec![
            "-C",
            path.to_str().unwrap(),
            "remote",
            "add",
            "origin",
            "https://github.com/org/repo.git",
        ],
    ] {
        let git = crate::env::std_command("git").args(args).status().unwrap();
        assert!(git.success());
    }
    let repo = crate::Repo {
        id: "clone".into(),
        name: "Clone".into(),
        path: path.to_str().unwrap().into(),
        default_branch: "main".into(),
    };
    s.store.add_repo(&repo).unwrap();
}
/// A new task whose first message, with these images, got lost.
async fn lost_with_images(names: &[&str]) -> Result<Stuck> {
    let (server, script) = fake_cloud().await;
    let (dir, store, cloud, vault, events) = setup(&server.endpoint);
    let files = dir.path().join("attachments");
    std::fs::create_dir_all(&files)?;
    let mut images = vec![];
    for name in names {
        std::fs::write(files.join(name), PNG)?;
        let path = std::fs::canonicalize(files.join(name))?;
        images.push(path.to_str().unwrap().to_owned());
    }
    cloud.configure_attachments(std::fs::canonicalize(&files)?)?;
    cloud.connect_key("tenant-secret").await?;
    attach(&store, &cloud, None);
    let key = new_key();
    script.lock().post = Post::Lose;
    assert_eq!(
        send(&cloud, "look", &images, &key).await,
        Outcome::Unclear { missing: true }
    );
    script.lock().post = Post::Take;
    #[rustfmt::skip]
    return Ok(Stuck { server, script, dir, store, cloud, vault, events, images, key });
}
impl Stuck {
    /// So long ago that its request can't be on its way any more.
    fn long_ago(&self) {
        self.store
            .conn
            .lock()
            .execute(
                "UPDATE cloud_commands SET created_at=created_at-600000 WHERE id=?1",
                [&self.key],
            )
            .unwrap();
    }
    fn state(&self) -> String {
        self.store.cloud_prompt(&self.key).unwrap().unwrap().state
    }
    async fn give_up(&self) -> Result<Option<Vec<String>>> {
        self.cloud.give_up("session", &self.key).await
    }
    async fn refused_to_give_up(&self, why: &str) {
        let error = self.give_up().await.unwrap_err().to_string();
        assert!(error.contains(why), "{error}");
        assert!(!error.contains("Phantom"), "{error}");
        assert_eq!(self.state(), "uncertain", "nothing was given up");
        assert!(self.cloud.unconfirmed("workspace").unwrap());
    }
    /// The turn is over, and the chat takes the next message.
    async fn turn_ends(&self) {
        self.script.lock().status(json!({"status":"idle"}));
        self.cloud.connect("session").await.unwrap();
    }
    /// An import of the account's tasks, and how often it asked the cloud for the message.
    async fn import(&self) -> usize {
        self.server.requests.lock().clear();
        self.cloud.import_tasks().await.unwrap();
        let path = format!("/v1/operations/{}", self.key);
        let requests = self.server.requests.lock();
        requests.iter().filter(|r| r.path == path).count()
    }
    /// The chats of the cloud's task.
    fn chats(&self) -> Vec<String> {
        let task = self.script.lock().id.clone();
        let links = self.store.cloud_links().unwrap().into_iter();
        links
            .filter(|l| l.task_id.as_ref() == Some(&task))
            .map(|l| l.workspace_id)
            .collect()
    }
    /// The message arrives. Its task is in the account's list, with others of a repository that this Mac doesn't have.
    fn arrives_late(&self) {
        let mut s = self.script.lock();
        s.take(&self.key, &json!({"prompt":"look"}));
        s.list = vec![s.task.clone(), elsewhere(), elsewhere()];
    }
    /// How often the chat shows this message.
    fn shown(&self, text: &str) -> usize {
        let history = self.cloud.events("session").unwrap();
        history
            .iter()
            .filter(|e| e["type"] == "userMessage" && e["text"] == text)
            .count()
    }
}

#[tokio::test]
async fn a_message_whose_image_is_gone_can_be_given_up_and_the_chat_goes_on() -> Result<()> {
    for harm in [Harm::Changed, Harm::Deleted] {
        for restarted in [false, true] {
            let mut s = lost_with_images(&["a.png"]).await?;
            harm.to(&s.images[0]);
            if restarted {
                s.cloud.detach();
                let (cloud, events) = open(&s.store, &s.vault)?;
                cloud.configure_attachments(std::fs::canonicalize(
                    s.dir.path().join("attachments"),
                )?)?;
                (s.cloud, s.events) = (cloud, events);
                s.cloud.connect("session").await?;
            }
            let what = format!("{harm:?}, restarted: {restarted}");
            // "Try again" can't send it, however often, and nothing goes past it.
            for _ in 0..2 {
                let error = s
                    .cloud
                    .send(
                        "session",
                        "look".into(),
                        s.images.clone(),
                        Some(s.key.clone()),
                    )
                    .await
                    .unwrap_err();
                let error = serde_json::to_value(error.downcast_ref::<Unsent>().unwrap())?;
                assert_eq!(error["outcome"], "unclear", "{what}");
                assert_eq!(error["missing"], true, "{what}: the cloud was asked");
                assert_eq!(error["imageLost"], true, "{what}: the chat can say why");
            }
            assert_eq!(
                send(&s.cloud, "go on", &[], &new_key()).await,
                Outcome::Refused
            );
            assert_eq!(posts(&s.server).len(), 1, "{what}");
            // The first request can still be on its way.
            s.refused_to_give_up("Wait a minute").await;
            s.long_ago();
            // Nobody can say whether the cloud has it.
            s.script.lock().lookup = false;
            s.refused_to_give_up("connection").await;
            s.script.lock().lookup = true;
            assert_eq!(s.give_up().await?, Some(vec![]), "{what}");
            assert!(!s.cloud.unconfirmed("workspace")?);
            // A second click changes nothing.
            assert_eq!(s.give_up().await?, Some(vec![]), "{what}");
            // Never again under this key.
            assert_eq!(
                send(&s.cloud, "look", &s.images, &s.key).await,
                Outcome::Refused
            );
            assert_eq!(posts(&s.server).len(), 1, "{what}");
            let next = new_key();
            assert_eq!(
                send(&s.cloud, "look again", &[], &next).await,
                Outcome::Accepted,
                "{what}"
            );
            let sent = posts(&s.server);
            assert_eq!((sent.len(), &sent[1].0), (2, &next), "{what}");
            assert_eq!((s.shown("look"), s.shown("look again")), (0, 1), "{what}");
            s.cloud.detach();
        }
    }
    Ok(())
}

/// A follow-up's images were uploaded before it went out, so it needs none of them.
#[tokio::test]
async fn a_follow_up_is_sent_again_without_the_image_on_this_mac() -> Result<()> {
    let s = lost_with_images(&["a.png"]).await?;
    assert_eq!(
        send(&s.cloud, "look", &s.images, &s.key).await,
        Outcome::Accepted
    );
    s.turn_ends().await;
    s.script.lock().post = Post::Lose;
    let key = new_key();
    assert_eq!(
        send(&s.cloud, "and this", &s.images, &key).await,
        Outcome::Unclear { missing: true }
    );
    Harm::Deleted.to(&s.images[0]);
    s.script.lock().post = Post::Take;
    assert_eq!(
        send(&s.cloud, "and this", &s.images, &key).await,
        Outcome::Accepted
    );
    let sent = posts(&s.server);
    assert_eq!(sent[2], sent[3]);
    s.cloud.detach();
    Ok(())
}

#[tokio::test]
async fn a_message_the_cloud_has_needs_no_image_any_more() -> Result<()> {
    for giving_up in [false, true] {
        let s = lost_with_images(&["a.png"]).await?;
        Harm::Deleted.to(&s.images[0]);
        s.long_ago();
        let body = json!({"prompt":"look"});
        s.script.lock().take(&s.key, &body);
        if giving_up {
            assert_eq!(s.give_up().await?, None, "it arrived");
        } else {
            assert_eq!(
                send(&s.cloud, "look", &s.images, &s.key).await,
                Outcome::Accepted
            );
        }
        assert_eq!(s.state(), "accepted");
        assert_eq!(posts(&s.server).len(), 1);
        s.cloud.connect("session").await?;
        assert_eq!(s.shown("look"), 1);
        s.cloud.detach();
    }
    Ok(())
}

#[tokio::test]
async fn only_a_message_that_can_not_be_sent_again_is_given_up() -> Result<()> {
    let s = lost_with_images(&["a.png", "b.png"]).await?;
    s.long_ago();
    s.refused_to_give_up("Try again").await;
    Harm::Changed.to(&s.images[0]);
    // Without the repository the cloud knows none of its messages.
    s.script.lock().repository = false;
    s.refused_to_give_up("repository").await;
    s.script.lock().repository = true;
    // What is as it was comes back, and only that.
    assert_eq!(s.give_up().await?, Some(vec![s.images[1].clone()]));
    assert!(s.cloud.give_up("session", &new_key()).await.is_err());
    s.cloud.detach();
    Ok(())
}

#[tokio::test]
async fn a_try_that_was_just_made_counts_as_on_its_way() -> Result<()> {
    let s = lost_with_images(&["a.png"]).await?;
    s.long_ago();
    s.script.lock().post = Post::Lose;
    assert_eq!(
        send(&s.cloud, "look", &s.images, &s.key).await,
        Outcome::Unclear { missing: true }
    );
    Harm::Deleted.to(&s.images[0]);
    s.refused_to_give_up("Wait a minute").await;
    s.cloud.detach();
    Ok(())
}

#[tokio::test]
async fn a_message_given_up_that_arrives_after_all_is_shown_once() -> Result<()> {
    for opened in [false, true] {
        let s = lost_with_images(&["a.png"]).await?;
        Harm::Deleted.to(&s.images[0]);
        s.long_ago();
        assert_eq!(s.give_up().await?, Some(vec![]));
        s.script.lock().take(&s.key, &json!({"prompt":"look"}));
        if opened {
            s.cloud.connect("session").await?;
        } else {
            // It would run twice, so the user decides again.
            let error = s
                .cloud
                .send("session", "look".into(), vec![], Some(new_key()))
                .await
                .unwrap_err();
            assert!(
                matches!(error.downcast_ref(), Some(Unsent::Refused { message, .. }) if message.contains("had reached Suneiro Cloud")),
                "{error}"
            );
        }
        assert_eq!(posts(&s.server).len(), 1);
        assert_eq!((s.shown("look"), s.state()), (1, "accepted".into()));
        let task = s.script.lock().id.clone();
        assert_eq!(s.store.cloud_link("workspace")?.task_id, Some(task));
        // The chat goes on in the task that has it.
        s.turn_ends().await;
        assert_eq!(
            send(&s.cloud, "and docs", &[], &new_key()).await,
            Outcome::Accepted
        );
        s.cloud.connect("session").await?;
        assert_eq!((s.shown("look"), s.shown("and docs")), (1, 1));
        s.cloud.detach();
    }
    Ok(())
}

/// The chat has its task: the late one is a task of its own, in the list like one from another device.
#[tokio::test]
async fn a_message_given_up_never_takes_the_chat_of_another() -> Result<()> {
    let s = lost_with_images(&["a.png"]).await?;
    Harm::Deleted.to(&s.images[0]);
    s.long_ago();
    s.give_up().await?;
    let late = json!({"task":fixture_task(&uuid::Uuid::new_v4().to_string(),"queued",0),"commandId":"late"});
    // It arrives while the next message is on its way.
    let (reader, key, answer) = (s.store.clone(), s.key.clone(), late.clone());
    s.script.lock().meanwhile = Some(Box::new(move |_| {
        let taken = reader.cloud_take_late("workspace", &key, &answer).unwrap();
        assert!(!taken);
    }));
    assert_eq!(
        send(&s.cloud, "go on", &[], &new_key()).await,
        Outcome::Accepted
    );
    s.script.lock().meanwhile = None;
    s.script.lock().taken.insert(s.key.clone(), late);
    let task = s.script.lock().id.clone();
    s.turn_ends().await;
    assert_eq!(
        send(&s.cloud, "and docs", &[], &new_key()).await,
        Outcome::Accepted
    );
    s.cloud.connect("session").await?;
    assert_eq!(s.store.cloud_link("workspace")?.task_id, Some(task));
    assert_eq!(
        (s.shown("look"), s.shown("go on"), s.shown("and docs")),
        (0, 1, 1)
    );
    s.cloud.detach();
    Ok(())
}

#[tokio::test]
async fn after_giving_up_the_user_can_choose_another_agent() -> Result<()> {
    let s = lost_with_images(&["a.png"]).await?;
    Harm::Deleted.to(&s.images[0]);
    s.long_ago();
    s.give_up().await?;
    let model = Some("claude-haiku-cheap-fixture".to_owned());
    s.cloud
        .configure_draft("session", "claude", model, None)
        .await?;
    // A late task of the first agent is not this chat any more.
    s.script.lock().take(&s.key, &json!({"prompt":"look"}));
    s.cloud.connect("session").await?;
    assert_eq!(s.store.cloud_link("workspace")?.task_id, None);
    s.cloud.detach();
    Ok(())
}

/// A first message that was given up, on a Mac that has the repository.
async fn given_up() -> Result<Stuck> {
    let s = lost_with_images(&["a.png"]).await?;
    clone_repository(&s);
    Harm::Deleted.to(&s.images[0]);
    s.long_ago();
    assert_eq!(s.give_up().await?, Some(vec![]));
    Ok(s)
}

#[tokio::test]
async fn an_import_asks_once_for_a_message_given_up() -> Result<()> {
    let s = given_up().await?;
    s.script.lock().list = vec![elsewhere(), elsewhere(), elsewhere()];
    assert_eq!(s.import().await, 1, "three tasks");
    s.script.lock().list = vec![];
    assert_eq!(s.import().await, 1, "no task");
    s.arrives_late();
    assert_eq!(s.import().await, 1, "it arrived");
    assert_eq!((s.shown("look"), s.state()), (1, "accepted".into()));
    assert_eq!(s.chats().len(), 1);
    assert_eq!(s.import().await, 0, "it is there");
    s.cloud.detach();
    Ok(())
}

#[tokio::test]
async fn an_import_does_not_ask_for_an_archived_chat() -> Result<()> {
    let s = given_up().await?;
    s.cloud.archive("workspace").await?;
    s.script.lock().list = vec![elsewhere()];
    assert_eq!(s.import().await, 0);
    // Back in the list, the chat may still get its task.
    s.arrives_late();
    s.cloud.restore("workspace").await?;
    assert_eq!((s.shown("look"), s.state()), (1, "accepted".into()));
    s.cloud.detach();
    Ok(())
}

#[tokio::test]
async fn nobody_asks_again_once_the_late_task_has_a_chat_of_its_own() -> Result<()> {
    let s = given_up().await?;
    s.cloud.archive("workspace").await?;
    s.arrives_late();
    s.import().await;
    let own = s.chats();
    assert_eq!(own.len(), 1);
    assert_ne!(own[0], "workspace");
    // The first chat learns it here.
    s.cloud.restore("workspace").await?;
    assert_eq!(s.import().await, 0);
    assert_eq!(s.chats(), own);
    // The message is still given up here: never sent again, and nothing waits for it.
    assert_eq!((s.shown("look"), s.state()), (0, "given_up".into()));
    assert_eq!(s.give_up().await?, Some(vec![]));
    assert_eq!(send(&s.cloud, "look", &[], &s.key).await, Outcome::Refused);
    assert!(!s.cloud.unconfirmed("workspace")?);
    s.cloud.detach();
    Ok(())
}

#[tokio::test]
async fn an_import_goes_on_when_the_cloud_can_not_say_what_came_of_a_message() -> Result<()> {
    let s = given_up().await?;
    s.arrives_late();
    s.script.lock().lookup = false;
    assert_eq!(s.import().await, 1);
    let own = s.chats();
    assert_eq!(own.len(), 1, "the tasks are there");
    // Then the late one has a chat of its own, and stays there.
    s.script.lock().lookup = true;
    assert_eq!(s.import().await, 1, "once it can say so");
    assert_eq!(s.import().await, 0);
    assert_eq!(s.chats(), own);
    s.cloud.detach();
    Ok(())
}

/// The notes for Root and the notifications of the fixture's chat.
fn told(store: &Store) -> (Vec<String>, Vec<String>) {
    let conn = store.conn.lock();
    let mut stmt = conn
        .prepare("SELECT kind||': '||text FROM root_notes ORDER BY id")
        .unwrap();
    let notes = stmt
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    drop(stmt);
    drop(conn);
    let inbox = store.inbox().unwrap();
    (notes, inbox.into_iter().map(|i| i.message).collect())
}
fn follow(store: &Store) {
    store
        .conn
        .lock()
        .execute("INSERT INTO root_follow VALUES ('session',0)", [])
        .unwrap();
}
/// What an older version of the app saved for the events with this code.
fn saved_before(store: &Store, code: &str, normalized: Value) {
    let changed = store
        .conn
        .lock()
        .execute(
            "UPDATE cloud_events SET normalized=?1 WHERE json_extract(raw,'$.payload.code')=?2",
            rusqlite::params![normalized.to_string(), code],
        )
        .unwrap();
    assert_eq!(changed, 1);
}

#[tokio::test]
async fn files_that_a_pause_cost_are_news_in_a_turn_that_goes_on() -> Result<()> {
    let (server, script) = fake_cloud().await;
    let (_dir, store, cloud, _, events) = setup(&server.endpoint);
    cloud.connect_key("tenant-secret").await?;
    let id = script.lock().id.clone();
    attach(&store, &cloud, Some(&id));
    follow(&store);
    {
        let mut s = script.lock();
        s.emit("user_message", Some("t2"), json!({"text":"Go on"}));
        s.status(json!({"status":"provisioning"}));
        s.emit(
            "error",
            Some("t2"),
            json!({"code":"files_after_pause","message":"Missing: src/a.ts.","compared":false}),
        );
        s.status(json!({"status":"running"}));
    }
    cloud
        .sync_once(&cloud.session_link("session")?, true)
        .await?;
    let news = json!({"type":"filesAfterPause","sessionId":"session","message":"Missing: src/a.ts.","compared":false,"cloudSeq":3});
    let of = |events: Vec<Value>| -> Vec<Value> {
        events
            .into_iter()
            .filter(|e| e["type"] == "filesAfterPause")
            .collect()
    };
    let live = events.lock().iter().map(|e| e["event"].clone()).collect();
    assert_eq!(of(live), std::slice::from_ref(&news));
    assert_eq!(of(cloud.events("session")?), std::slice::from_ref(&news));
    assert!(states(&events.lock())
        .iter()
        .all(|s| s[0] != "error" && s[1].is_null()));
    assert_eq!(told(&store), (vec![], vec![]), "no failure for anybody");
    // An older version saved it as an error of the task: it is news also there, once and in its place.
    saved_before(
        &store,
        "files_after_pause",
        json!({"type":"sessionState","sessionId":"session","state":"error","error":"Cloud execution reported an error; reconnect to reconcile server state"}),
    );
    let history = cloud.events("session")?;
    assert_eq!(of(history.clone()), [news]);
    assert!(states(&history).iter().all(|s| s[0] != "error"));
    cloud.detach();
    Ok(())
}

/// Phantom's texts, word for word (apps/api/src/start.ts, `endStart`). The code is the same.
#[tokio::test]
async fn a_task_whose_machine_never_started_says_why_and_nothing_else() -> Result<()> {
    let failed = "The machine for this task did not become ready, so the task never started. Nothing was done and nothing was charged. Your message is still here: start a new task with it.";
    let limited = "No new machine can be started at the moment, so the task never started. Nothing was done and nothing was charged. Your message is still here: try again later with a new task.";
    never_started(json!({"code":"start_failed","message":failed}), failed).await?;
    never_started(json!({"code":"start_failed","message":limited}), limited).await?;
    // Never what it cost, if the cloud doesn't say it.
    for payload in [
        json!({"code":"start_failed"}),
        json!({"code":"start_failed","message":7}),
        json!({"code":"start_failed","message":" \n"}),
    ] {
        never_started(payload, cache::START_FAILED).await?;
    }
    Ok(())
}
async fn never_started(payload: Value, says: &str) -> Result<()> {
    let (server, script) = fake_cloud().await;
    let (_dir, store, cloud, _, events) = setup(&server.endpoint);
    cloud.connect_key("tenant-secret").await?;
    let id = script.lock().id.clone();
    attach(&store, &cloud, Some(&id));
    follow(&store);
    {
        let mut s = script.lock();
        s.emit("user_message", Some("t1"), json!({"text":"Greet"}));
        s.status(json!({"status":"provisioning","step":"sandbox"}));
        s.emit("interrupted", Some("t1"), payload);
        s.status(json!({"status":"interrupted","reason":"sandbox_released"}));
    }
    cloud
        .sync_once(&cloud.session_link("session")?, true)
        .await?;
    let ends = |events: Vec<Value>| -> Vec<Value> {
        events
            .into_iter()
            .filter(|e| e["type"] == "turnEnd")
            .collect()
    };
    let end = ends(cloud.events("session")?);
    let ts = end[0]["ts"].as_i64().unwrap();
    assert_eq!(
        end,
        [
            json!({"type":"turnEnd","sessionId":"session","stopReason":"interrupted","ts":ts,"cloudSeq":3,"failure":{"taskId":id,"code":"start_failed","at":ts,"message":says,"next":"new-task"}})
        ]
    );
    // The state after it, here and when the app starts again, has the same words.
    let last = states(&events.lock()).last().cloned().unwrap();
    assert_eq!(last[1], says);
    let (notes, inbox) = told(&store);
    assert!(!notes.is_empty());
    assert!(notes.iter().chain(&inbox).any(|text| text.contains(says)));
    for text in notes.iter().chain(&inbox) {
        assert!(
            !text.contains("replayed") && !text.contains("reconnect"),
            "{text}"
        );
    }
    saved_before(
        &store,
        "start_failed",
        json!({"type":"turnEnd","sessionId":"session","stopReason":"interrupted","ts":ts}),
    );
    assert_eq!(
        ends(cloud.events("session")?),
        end,
        "also from an older version"
    );
    cloud.detach();
    Ok(())
}
