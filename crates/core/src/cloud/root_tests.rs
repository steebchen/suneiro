//! Root of Suneiro Cloud against a made-up cloud on this machine: what it asks, and what it never touches.
use super::*;
use crate::root::ROOT_ID;
use std::sync::OnceLock;

const CHAT: &str = "6b0e6a4e-9d1e-4a55-8a41-000000000001";
const NEXT: &str = "6b0e6a4e-9d1e-4a55-8a41-000000000002";
type Hook = Box<dyn Fn(&Request) + Send + Sync>;

/// The account's Root in the cloud.
struct World {
    on: bool,
    chat: &'static str,
    events: u64,
    page: u64,
    model: String,
    offered: bool,
    models: Value,
    /// The next write gets this answer and does nothing; 0: it is done, and its answer is lost.
    write: Option<(u16, &'static str)>,
    /// Every read of Root fails.
    down: bool,
    done: HashMap<String, Value>,
}
struct Fake {
    server: Server,
    world: Arc<Mutex<World>>,
    /// Runs while a request is at the cloud, before its answer.
    meanwhile: Arc<OnceLock<Hook>>,
    store: Arc<Store>,
    cloud: Arc<Cloud>,
    vault: Arc<Vault>,
    _dir: tempfile::TempDir,
}
impl Fake {
    fn sent(&self, method: &str) -> Vec<Request> {
        let all = self.server.requests.lock();
        all.iter().filter(|r| r.method == method).cloned().collect()
    }
    fn count(&self) -> usize {
        self.server.requests.lock().len()
    }
}
fn credential(vault: &Vault, endpoint: &str, subject: &str) {
    let key = auth::digest(&format!("ploy-auth\n{endpoint}"));
    let login = json!({"access":format!("{subject}-access"),"refresh":null,"expires":u64::MAX,"subject":subject});
    vault.save(&key, &login.to_string()).unwrap();
}
fn answer(w: &World) -> Value {
    json!({
        "task":{"id":w.chat,"kind":"root","status":"idle","agent":{"family":"codex","model":w.model},"lastSeq":w.events},
        "lastSeq":w.events,"pendingRequests":[],"models":w.models,"modelOffered":w.offered
    })
}
async fn fake() -> Fake {
    let world = Arc::new(Mutex::new(World {
        on: true,
        chat: CHAT,
        events: 0,
        page: 1000,
        model: "one".into(),
        offered: true,
        models: json!([
            {"id":"one","name":"One"},
            {"id":"two","name":" Two\u{202e}\n2 "},
            {"id":"own","name":"Own","payer":"claude_plan"},
            {"id":"odd","payer":"somebody"},
            {"id":"locked","name":"Locked","connect":true}
        ]),
        write: None,
        down: false,
        done: HashMap::new(),
    }));
    let meanwhile: Arc<OnceLock<Hook>> = Arc::default();
    let (shared, hook) = (world.clone(), meanwhile.clone());
    let server = server(move |r| {
        if let Some(hook) = hook.get() {
            hook(r);
        }
        let mut w = shared.lock();
        let no = |status, code: &str| Reply {
            status,
            body: json!({"error":{"code":code,"message":"server words","details":{"scope":"account"}}}),
            drop: false,
        };
        if r.path == "/v1/capabilities" {
            let mut caps = capabilities();
            caps["features"]["root"] = json!(w.on);
            return Reply::ok(caps);
        }
        if let Some(key) = r.path.strip_prefix("/v1/operations/") {
            return match w.done.get(key) {
                Some(result) => Reply::ok(json!({ "result": result })),
                None => no(404, "not_found"),
            };
        }
        if !r.path.starts_with("/v1/root") {
            return no(500, "not_for_root");
        }
        if !w.on {
            return no(404, "not_found");
        }
        if r.method == "GET" {
            if w.down {
                return no(503, "service_unavailable");
            }
            let Some(after) = r.path.strip_prefix("/v1/root/events?after=") else {
                return Reply::ok(answer(&w));
            };
            let after: u64 = after.parse().unwrap();
            if after > w.events {
                return no(409, "resync_required");
            }
            let last = w.events.min(after + w.page);
            let events: Vec<_> = (after + 1..=last)
                .map(|seq| json!({"schemaVersion":1,"id":format!("e{seq}"),"taskId":w.chat,"seq":seq,"turnId":null,"ts":"2027-01-01T00:00:00.000Z","type":"status","payload":{"status":"idle"}}))
                .collect();
            return Reply::ok(json!({"events":events,"lastSeq":last,"hasMore":last < w.events}));
        }
        let fate = w.write.take();
        if let Some((status, code)) = fate.filter(|(status, _)| *status != 0) {
            return no(status, code);
        }
        let key = r.headers["idempotency-key"].clone();
        let result = if r.method == "PATCH" {
            w.model = r.body["model"].as_str().unwrap().into();
            w.offered = true;
            answer(&w)
        } else if let Some(first) = w.done.get(&key) {
            first.clone()
        } else {
            w.events += 1;
            let result = json!({"task":answer(&w)["task"],"commandId":format!("command-{}", w.events)});
            w.done.insert(key, result.clone());
            result
        };
        Reply {
            status: 202,
            body: result,
            drop: fate.is_some(),
        }
    })
    .await;
    let (dir, store, cloud, vault, _) = setup(&server.endpoint);
    drop(cloud);
    credential(&vault, &server.endpoint, "ada");
    let (cloud, _) = open(&store, &vault).unwrap();
    Fake {
        server,
        world,
        meanwhile,
        store,
        cloud,
        vault,
        _dir: dir,
    }
}
async fn read(root: &mut CloudRoot) -> Option<(Vec<u64>, bool)> {
    match root.read().await.unwrap() {
        CloudRootRead::Events { events, more } => {
            Some((events.iter().map(|e| e.seq).collect(), more))
        }
        CloudRootRead::Ended => None,
    }
}
/// Every row of every table of the app, as text.
fn kept(store: &Store) -> Vec<String> {
    let conn = store.conn.lock();
    let mut tables = conn
        .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
        .unwrap();
    let names: Vec<String> = tables
        .query_map([], |r| r.get(0))
        .unwrap()
        .map(|n| n.unwrap())
        .collect();
    let mut rows = vec![];
    for name in names {
        let mut all = conn.prepare(&format!("SELECT * FROM \"{name}\"")).unwrap();
        let columns = all.column_count();
        let mut found = all.query([]).unwrap();
        while let Some(row) = found.next().unwrap() {
            let values: Vec<_> = (0..columns)
                .map(|i| match row.get_ref(i).unwrap() {
                    rusqlite::types::ValueRef::Text(text) => String::from_utf8_lossy(text).into(),
                    other => format!("{other:?}"),
                })
                .collect();
            rows.push(format!("{name}: {}", values.join("|")));
        }
    }
    rows
}
fn is_unclear<T>(answer: Result<T, Unsent>) -> bool {
    matches!(answer, Err(Unsent::Unclear { .. }))
}
fn code<T>(answer: Result<T, Unsent>) -> String {
    match answer {
        Err(Unsent::Refused { code, message, .. }) => {
            assert!(!message.contains("server words"), "{message}");
            code.unwrap_or_else(|| "own".into())
        }
        _ => panic!("expected a refusal"),
    }
}

#[tokio::test]
async fn the_root_of_this_mac_is_neither_sent_nor_changed() -> Result<()> {
    let f = fake().await;
    let (workspace, mut session) = attach(&f.store, &f.cloud, None);
    session.id = ROOT_ID.into();
    session.title = "LOCAL-PRIVATE".into();
    f.store.add_session(&session)?;
    f.store.append_event(
        ROOT_ID,
        json!({"type":"userMessage","text":"LOCAL-PRIVATE words"}),
    );
    f.store.flush_events();
    let before = kept(&f.store);
    assert!(before.iter().any(|row| row.contains("LOCAL-PRIVATE")));

    let mut root = f.cloud.open_root().await?.unwrap();
    assert_ne!(root.state().chat_id, ROOT_ID);
    root.choose_model("two").await?;
    let hello = root.message("hello")?;
    root.send(&hello).await?;
    assert_eq!(read(&mut root).await, Some((vec![1], false)));
    assert!(matches!(root.lookup(&hello).await?, Lookup::Found { .. }));

    assert_eq!(kept(&f.store), before, "nothing is stored");
    assert!(f.store.session(CHAT).is_err() && f.store.workspace(CHAT).is_err());
    for r in f.server.requests.lock().iter() {
        let path = r.path.as_str();
        assert!(
            path == "/v1/capabilities"
                || path == "/v1/root"
                || path.starts_with("/v1/root/")
                || path.starts_with("/v1/operations/"),
            "{path}"
        );
        assert_eq!(r.headers["authorization"], "Bearer ada-access");
        let all = format!("{path}{}{:?}", r.raw_body, r.headers);
        for local in ["LOCAL-PRIVATE", "nonexistent", workspace.path.as_str()] {
            assert!(!all.contains(local), "{all}");
        }
    }
    assert_eq!(f.sent("PATCH")[0].body, json!({"model":"two"}));
    assert_eq!(f.sent("POST")[0].body, json!({"prompt":"hello"}));
    Ok(())
}

#[tokio::test]
async fn without_root_in_the_cloud_there_is_none() -> Result<()> {
    let f = fake().await;
    f.world.lock().on = false;
    assert!(f.cloud.open_root().await?.is_none());
    assert_eq!(f.count(), 1, "a cloud without Root isn't asked for it");
    f.world.lock().on = true;
    let mut root = f.cloud.open_root().await?.unwrap();
    let hello = root.message("hello")?;
    f.world.lock().on = false;
    assert_eq!(code(root.send(&hello).await), "not_found");
    assert!(root.read().await.is_err(), "it has ended");
    f.cloud.sign_out()?;
    let asked = f.count();
    assert!(f.cloud.open_root().await?.is_none());
    assert_eq!(f.count(), asked);
    Ok(())
}

#[tokio::test]
async fn events_come_once_and_go_on_after_a_failure() -> Result<()> {
    let f = fake().await;
    {
        let mut w = f.world.lock();
        (w.events, w.page) = (5, 2);
    }
    let mut root = f.cloud.open_root().await?.unwrap();
    assert_eq!(read(&mut root).await, Some((vec![1, 2], true)));
    f.world.lock().down = true;
    assert!(root.read().await.is_err());
    f.world.lock().down = false;
    assert_eq!(read(&mut root).await, Some((vec![3, 4], true)));
    assert_eq!(read(&mut root).await, Some((vec![5], false)));
    assert_eq!(read(&mut root).await, Some((vec![], false)));
    Ok(())
}

#[tokio::test]
async fn a_replaced_chat_ends_and_the_next_one_starts_at_its_first_event() -> Result<()> {
    // Fewer events than before, just as many, and more.
    for events in [0, 2, 3] {
        let f = fake().await;
        f.world.lock().events = 2;
        let mut root = f.cloud.open_root().await?.unwrap();
        assert_eq!(read(&mut root).await, Some((vec![1, 2], false)));
        {
            let mut w = f.world.lock();
            (w.chat, w.events) = (NEXT, events);
        }
        assert_eq!(read(&mut root).await, None, "{events}");
        let asked = f.count();
        assert!(root.message("hello").is_err() && root.choose_model("two").await.is_err());
        assert_eq!(f.count(), asked);
        let mut root = f.cloud.open_root().await?.unwrap();
        assert_eq!(root.state().chat_id, NEXT);
        assert_eq!(read(&mut root).await, Some(((1..=events).collect(), false)));
    }
    // A message that was under way: the new chat has it, and this one ends.
    let f = fake().await;
    let mut root = f.cloud.open_root().await?.unwrap();
    let hello = root.message("hello")?;
    f.world.lock().chat = NEXT;
    assert!(root.send(&hello).await?.elsewhere);
    assert!(root.read().await.is_err());
    Ok(())
}

#[tokio::test]
async fn a_lost_answer_is_asked_for_and_never_sent_again_by_itself() -> Result<()> {
    let f = fake().await;
    let mut root = f.cloud.open_root().await?.unwrap();
    let hello = root.message("hello")?;
    f.world.lock().write = Some((500, "internal_error"));
    assert!(is_unclear(root.send(&hello).await));
    assert!(matches!(root.lookup(&hello).await?, Lookup::Missing));
    // The same words typed again have another key: they wait.
    let again = root.message("hello")?;
    assert_eq!(code(root.send(&again).await), "own");
    assert_eq!(f.sent("POST").len(), 1);
    // The user sends it again: done this time, and its answer is lost.
    f.world.lock().write = Some((0, ""));
    assert!(is_unclear(root.send(&hello).await));
    assert_eq!(f.sent("POST").len(), 2);
    assert!(matches!(root.lookup(&hello).await?, Lookup::Found { .. }));
    root.send(&hello).await?;
    let sent = f.sent("POST");
    assert!(sent
        .iter()
        .all(|r| r.headers["idempotency-key"] == sent[0].headers["idempotency-key"]));
    assert_eq!(f.world.lock().events, 1, "the cloud has it once");
    root.send(&again).await?;
    assert_eq!(f.world.lock().events, 2);
    Ok(())
}

#[tokio::test]
async fn a_refused_message_is_clear_and_says_why() -> Result<()> {
    let f = fake().await;
    let mut root = f.cloud.open_root().await?.unwrap();
    let hello = root.message("hello")?;
    for (status, why) in [
        (402, "plan_required"),
        (409, "root_busy"),
        (409, "root_model_not_offered"),
        (429, "root_limit_reached"),
        (507, "root_history_full"),
        (507, "storage_pressure"),
        (503, "root_unavailable"),
    ] {
        f.world.lock().write = Some((status, why));
        assert_eq!(code(root.send(&hello).await), why);
        let offered = root.state().models.as_ref().unwrap().offered;
        assert_eq!(offered, !matches!(why, "root_model_not_offered"), "{why}");
        read(&mut root).await;
    }
    let posts = f.sent("POST").len();
    for wrong in ["", " \n", "[Notes from chats] x", &"x".repeat(32_769)] {
        assert!(root.message(wrong).is_err());
    }
    assert_eq!(f.sent("POST").len(), posts);
    Ok(())
}

#[tokio::test]
async fn only_an_offered_model_is_chosen_and_an_unconfirmed_one_holds_messages() -> Result<()> {
    let f = fake().await;
    let mut root = f.cloud.open_root().await?.unwrap();
    let known = root.state().models.clone().unwrap();
    assert_eq!(known.models[1].name, "Two 2");
    let payers: Vec<_> = known.models.iter().map(|m| m.payer).collect();
    assert_eq!(
        payers,
        [None, None, Some("claude_plan"), Some("other"), None]
    );
    for wrong in ["locked", "fixture/model", "", "../tasks"] {
        assert!(root.choose_model(wrong).await.is_err());
    }
    assert!(f.sent("PATCH").is_empty());

    // Done, and its answer is lost: the cloud's word counts.
    f.world.lock().write = Some((0, ""));
    root.choose_model("two").await?;
    assert_eq!(root.state().models.as_ref().unwrap().selected, "two");
    assert_eq!(f.sent("PATCH").len(), 1);

    // Nobody can say: no message goes out with a model the user may not have.
    let hello = root.message("hello")?;
    {
        let mut w = f.world.lock();
        (w.write, w.down) = (Some((500, "internal_error")), true);
    }
    assert!(root.choose_model("own").await.is_err());
    assert_eq!(code(root.send(&hello).await), "own");
    assert!(f.sent("POST").is_empty());
    f.world.lock().down = false;
    read(&mut root).await;
    assert_eq!(root.state().models.as_ref().unwrap().selected, "two");
    root.send(&hello).await?;

    // Somebody else pays for it than when the user chose it.
    f.world.lock().models[2]["payer"] = json!("anthropic_key");
    assert!(root.choose_model("own").await.is_err());
    let posts = f.sent("POST").len();
    let more = root.message("more")?;
    assert_eq!(code(root.send(&more).await), "own");
    assert_eq!(f.sent("POST").len(), posts);
    read(&mut root).await;
    root.choose_model("two").await?;

    f.world.lock().write = Some((400, "unsupported_model"));
    assert!(root.choose_model("one").await.is_err());
    assert_eq!(root.state().models.as_ref().unwrap().selected, "two");
    Ok(())
}

#[tokio::test]
async fn nothing_goes_on_after_signing_out_or_under_another_account_or_endpoint() -> Result<()> {
    let f = fake().await;
    let mut root = f.cloud.open_root().await?.unwrap();
    let hello = root.message("hello")?;
    f.cloud.sign_out()?;
    let asked = f.count();
    assert!(root.read().await.is_err() && root.choose_model("two").await.is_err());
    assert_eq!(code(root.send(&hello).await), "own");

    // Another account of the same cloud gets neither the chat nor the message.
    credential(&f.vault, &f.server.endpoint, "bob");
    f.store
        .set_setting("cloud_auth_namespace", &auth::namespace(&f.cloud.config()))?;
    let (bobs, _) = open(&f.store, &f.vault)?;
    assert_eq!(f.count(), asked, "nothing went out");
    let mut other = bobs.open_root().await?.unwrap();
    assert_eq!(code(other.send(&hello).await), "own");
    assert!(f.sent("POST").is_empty());

    bobs.save_config(&CloudConfig {
        endpoint: "http://127.0.0.1:9".into(),
    })?;
    let asked = f.count();
    assert!(other.read().await.is_err() && other.message("hello").is_err());
    assert!(bobs.open_root().await?.is_none());
    assert_eq!(f.count(), asked);
    Ok(())
}

#[tokio::test]
async fn an_answer_from_before_a_sign_out_is_dropped() -> Result<()> {
    for (method, path) in [
        ("GET", "/v1/capabilities"),
        ("GET", "/v1/root"),
        ("GET", "/v1/root/events?after=0"),
        ("POST", "/v1/root/messages"),
        ("PATCH", "/v1/root"),
    ] {
        let f = fake().await;
        f.world.lock().events = 1;
        let opened = match path {
            "/v1/capabilities" => None,
            "/v1/root" if method == "GET" => None,
            _ => f.cloud.open_root().await?,
        };
        let cloud = Arc::downgrade(&f.cloud);
        let out: Hook = Box::new(move |r| {
            if r.method == method && r.path == path {
                cloud.upgrade().unwrap().sign_out().unwrap();
            }
        });
        assert!(f.meanwhile.set(out).is_ok());
        let Some(mut root) = opened else {
            assert!(f.cloud.open_root().await.is_err(), "{path}");
            continue;
        };
        let before = root.state().clone();
        match method {
            "GET" => assert!(root.read().await.is_err()),
            "PATCH" => assert!(root.choose_model("two").await.is_err()),
            // It may have arrived, so it is not called unsent.
            _ => {
                let hello = root.message("hello")?;
                assert!(is_unclear(root.send(&hello).await));
            }
        }
        assert_eq!(*root.state(), before, "{method} {path}");
        let asked = f.count();
        assert!(root.read().await.is_err());
        assert_eq!(f.count(), asked);
    }
    Ok(())
}
