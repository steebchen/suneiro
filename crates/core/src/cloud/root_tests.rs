//! Root of Suneiro Cloud against a made-up cloud on this machine: what it asks, and what it never touches.
use super::*;
use crate::root::ROOT_ID;
use std::sync::OnceLock;

const CHAT: &str = "6b0e6a4e-9d1e-4a55-8a41-000000000001";
const KEY: &str = "00000000-0000-4000-8000-000000000011";
const OTHER: &str = "00000000-0000-4000-8000-000000000012";
const THIRD: &str = "00000000-0000-4000-8000-000000000013";
const NEXT: &str = "6b0e6a4e-9d1e-4a55-8a41-000000000002";
type Hook = Box<dyn Fn(&Request) + Send + Sync>;
type Change = fn(&mut World);

/// The account's Root in the cloud.
struct World {
    on: bool,
    /// `features.root` is gone, and the routes still answer.
    unannounced: bool,
    /// `features.rootModels`.
    choice: bool,
    chat: &'static str,
    events: u64,
    page: u64,
    model: String,
    offered: bool,
    /// `task.alwaysAllow`.
    always: Value,
    /// Who pays by the chat's own word, where that isn't what the list says.
    payer: Option<Value>,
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
    let listed = w.models.as_array().unwrap();
    let chosen = listed.iter().find(|m| m["id"] == w.model.as_str());
    let payer = w
        .payer
        .clone()
        .unwrap_or_else(|| chosen.map_or(Value::Null, |m| m["payer"].clone()));
    json!({
        "task":{"id":w.chat,"kind":"root","status":"idle","agent":{"family":"codex","model":w.model,"payer":payer},"alwaysAllow":w.always,"lastSeq":w.events},
        "lastSeq":w.events,"pendingRequests":[],"models":w.models,"modelOffered":w.offered
    })
}
async fn fake() -> Fake {
    let world = Arc::new(Mutex::new(World {
        on: true,
        unannounced: false,
        choice: true,
        chat: CHAT,
        events: 0,
        page: 1000,
        model: "one".into(),
        offered: true,
        always: json!({"messages":false}),
        payer: None,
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
            caps["features"]["root"] = json!(w.on && !w.unannounced);
            if w.choice {
                caps["features"]["rootModels"] = json!(true);
            }
            return Reply::ok(caps);
        }
        if r.path == "/.well-known/phantom" {
            return Reply::ok(browser_sign_in_tests::metadata(browser_sign_in_tests::desktop()));
        }
        if r.path == browser_sign_in_tests::TOKEN {
            return Reply::ok(json!({"accessToken":access_token("bob", 3600),"refreshToken":"bob-refresh","subject":"bob"}));
        }
        if let Some(key) = r.path.strip_prefix("/v1/operations/") {
            return match w.done.get(key) {
                // The service keeps only the command of a message to Root.
                Some(result) => Reply::ok(json!({"result":{"commandId":result["commandId"]}})),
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
/// Sends with what the chat shows now, like the window.
async fn send(root: &mut CloudRoot, message: &CloudRootMessage) -> Result<CloudRootSent, Unsent> {
    let seen = root.status().consent;
    root.send(message, seen.as_ref()).await
}
async fn choose(root: &mut CloudRoot, model: &str) -> Result<()> {
    let known = root.state().models.as_ref();
    let payer = known
        .and_then(|k| k.models.iter().find(|m| m.id == model))
        .and_then(|m| m.payer);
    root.choose_model(model, payer).await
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
    choose(&mut root, "two").await?;
    let hello = root.message("hello").await?;
    send(&mut root, &hello).await?;
    assert_eq!(read(&mut root).await, Some((vec![1], false)));
    assert_eq!(root.lookup(&hello).await?.as_deref(), Some("command-1"));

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
    let hello = root.message("hello").await?;
    f.world.lock().on = false;
    assert_eq!(code(send(&mut root, &hello).await), "own");
    assert!(f.sent("POST").is_empty());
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
        assert!(root.message("hello").await.is_err() && choose(&mut root, "two").await.is_err());
        assert_eq!(f.count(), asked);
        let mut root = f.cloud.open_root().await?.unwrap();
        assert_eq!(root.state().chat_id, NEXT);
        assert_eq!(read(&mut root).await, Some(((1..=events).collect(), false)));
    }
    // A message that was under way: the new chat has it, and this one ends.
    let f = fake().await;
    let mut root = f.cloud.open_root().await?.unwrap();
    let hello = root.message("hello").await?;
    f.world.lock().chat = NEXT;
    assert_eq!(code(send(&mut root, &hello).await), "own");
    assert!(f.sent("POST").is_empty(), "it was seen in time");
    assert!(root.read().await.is_err());
    // And when it was not.
    let f = fake().await;
    let mut root = f.cloud.open_root().await?.unwrap();
    let hello = root.message("hello").await?;
    let world = f.world.clone();
    let late: Hook = Box::new(move |r| {
        if r.method == "POST" {
            world.lock().chat = NEXT;
        }
    });
    assert!(f.meanwhile.set(late).is_ok());
    assert!(send(&mut root, &hello).await?.elsewhere);
    assert!(root.read().await.is_err());
    Ok(())
}

#[tokio::test]
async fn a_lost_answer_is_asked_for_and_never_sent_again_by_itself() -> Result<()> {
    let f = fake().await;
    let mut root = f.cloud.open_root().await?.unwrap();
    let hello = root.message("hello").await?;
    f.world.lock().write = Some((500, "internal_error"));
    assert!(is_unclear(send(&mut root, &hello).await));
    assert_eq!(root.lookup(&hello).await?, None);
    // The same words typed again have another key: they wait.
    let again = root.message("hello").await?;
    assert_eq!(code(send(&mut root, &again).await), "own");
    assert_eq!(f.sent("POST").len(), 1);
    // The user sends it again: done this time, and its answer is lost.
    f.world.lock().write = Some((0, ""));
    assert!(is_unclear(send(&mut root, &hello).await));
    assert_eq!(f.sent("POST").len(), 2);
    assert_eq!(root.lookup(&hello).await?.as_deref(), Some("command-1"));
    let sent = f.sent("POST");
    assert_eq!(sent.len(), 2, "asking sends nothing");
    assert!(sent
        .iter()
        .all(|r| r.headers["idempotency-key"] == sent[0].headers["idempotency-key"]));
    assert_eq!(f.world.lock().events, 1, "the cloud has it once");
    // Its command is the clear answer: new words may go out.
    send(&mut root, &again).await?;
    assert_eq!(f.world.lock().events, 2);
    Ok(())
}

#[tokio::test]
async fn a_refused_message_is_clear_and_says_why() -> Result<()> {
    let f = fake().await;
    let mut root = f.cloud.open_root().await?.unwrap();
    let hello = root.message("hello").await?;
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
        assert_eq!(code(send(&mut root, &hello).await), why);
        let offered = root.state().models.as_ref().unwrap().offered;
        assert_eq!(offered, !matches!(why, "root_model_not_offered"), "{why}");
        read(&mut root).await;
    }
    let posts = f.sent("POST").len();
    for wrong in ["", " \n", "[Notes from chats] x", &"x".repeat(32_769)] {
        assert!(root.message(wrong).await.is_err());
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
        assert!(choose(&mut root, wrong).await.is_err());
    }
    assert!(f.sent("PATCH").is_empty());

    // Done, and its answer is lost: the cloud's word counts.
    f.world.lock().write = Some((0, ""));
    choose(&mut root, "two").await?;
    assert_eq!(root.state().models.as_ref().unwrap().selected, "two");
    assert_eq!(f.sent("PATCH").len(), 1);

    // Nobody can say: no message goes out with a model the user may not have.
    let hello = root.message("hello").await?;
    {
        let mut w = f.world.lock();
        (w.write, w.down) = (Some((500, "internal_error")), true);
    }
    assert!(choose(&mut root, "own").await.is_err());
    assert_eq!(code(send(&mut root, &hello).await), "own");
    assert!(f.sent("POST").is_empty());
    // A clear no to another change says nothing about the first one.
    for _ in 0..2 {
        f.world.lock().write = Some((400, "unsupported_model"));
        assert!(choose(&mut root, "one").await.is_err());
        assert_eq!(code(send(&mut root, &hello).await), "own");
    }
    // Neither do events without the chat's state.
    {
        let mut w = f.world.lock();
        (w.down, w.events, w.page) = (false, 2, 1);
    }
    assert_eq!(read(&mut root).await, Some((vec![1], true)));
    assert_eq!(code(send(&mut root, &hello).await), "own");
    assert!(f.sent("POST").is_empty());
    assert_eq!(read(&mut root).await, Some((vec![2], false)));
    assert_eq!(root.state().models.as_ref().unwrap().selected, "two");
    send(&mut root, &hello).await?;

    // Somebody else pays for it than when the user chose it.
    f.world.lock().models[2]["payer"] = json!("anthropic_key");
    assert!(choose(&mut root, "own").await.is_err());
    let posts = f.sent("POST").len();
    let more = root.message("more").await?;
    assert_eq!(code(send(&mut root, &more).await), "own");
    f.world.lock().write = Some((400, "unsupported_model"));
    assert!(choose(&mut root, "one").await.is_err());
    assert_eq!(code(send(&mut root, &more).await), "own");
    assert_eq!(f.sent("POST").len(), posts);
    read(&mut root).await;
    choose(&mut root, "two").await?;

    f.world.lock().write = Some((400, "unsupported_model"));
    assert!(choose(&mut root, "one").await.is_err());
    assert_eq!(root.state().models.as_ref().unwrap().selected, "two");
    Ok(())
}

#[tokio::test]
async fn nothing_goes_on_after_signing_out_or_under_another_account_or_endpoint() -> Result<()> {
    let f = fake().await;
    let mut root = f.cloud.open_root().await?.unwrap();
    let hello = root.message("hello").await?;
    f.cloud.sign_out()?;
    let asked = f.count();
    assert!(root.read().await.is_err() && choose(&mut root, "two").await.is_err());
    assert_eq!(code(send(&mut root, &hello).await), "own");

    // Another account of the same cloud gets neither the chat nor the message.
    credential(&f.vault, &f.server.endpoint, "bob");
    f.store
        .set_setting("cloud_auth_namespace", &auth::namespace(&f.cloud.config()))?;
    let (bobs, _) = open(&f.store, &f.vault)?;
    assert_eq!(f.count(), asked, "nothing went out");
    let mut other = bobs.open_root().await?.unwrap();
    assert_eq!(code(send(&mut other, &hello).await), "own");
    assert!(f.sent("POST").is_empty());

    bobs.save_config(&CloudConfig {
        endpoint: "http://127.0.0.1:9".into(),
    })?;
    let asked = f.count();
    assert!(other.read().await.is_err() && other.message("hello").await.is_err());
    assert!(bobs.open_root().await?.is_none());
    assert_eq!(f.count(), asked);
    Ok(())
}

/// Holds Ada's next request of this kind at the cloud, before it does anything: says when it is there, and waits for the word to go on.
/// Needs a runtime with several threads.
fn hold(
    f: &Fake,
    method: &'static str,
    path: &'static str,
) -> (
    tokio::sync::oneshot::Receiver<()>,
    std::sync::mpsc::Sender<()>,
) {
    let (arrived, here) = tokio::sync::oneshot::channel();
    let (go, wait) = std::sync::mpsc::channel::<()>();
    let held = Mutex::new(Some((arrived, wait)));
    let hook: Hook = Box::new(move |r| {
        let here = r.path == path || path.ends_with('/') && r.path.starts_with(path);
        let ada = r
            .headers
            .get("authorization")
            .is_some_and(|who| who == "Bearer ada-access");
        if !(here && ada && r.method == method) {
            return;
        }
        let first = held.lock().take();
        if let Some((arrived, wait)) = first {
            arrived.send(()).unwrap();
            tokio::task::block_in_place(|| wait.recv_timeout(Duration::from_secs(20))).unwrap();
        }
    });
    assert!(f.meanwhile.set(hook).is_ok());
    (here, go)
}
/// A late answer: which call asks, for what, and what the cloud does before it answers.
struct Late {
    call: &'static str,
    method: &'static str,
    path: &'static str,
    then: Change,
}
async fn late_answer(late: &Late, another_login: bool) -> Result<()> {
    let what = format!("{} {} {another_login}", late.call, late.path);
    let f = fake().await;
    f.world.lock().events = 1;
    // Bob's sign-in begins first: from then on Ada's Root and his login have the same generation.
    let page = match another_login {
        true => Some(f.cloud.begin_sign_in(false).await?),
        false => None,
    };
    let mut root = match late.call {
        "open" => None,
        _ => f.cloud.open_root().await?,
    };
    let hello = match &root {
        Some(root) => Some(root.message("hello").await?),
        None => None,
    };
    if let ("lookup", Some(root), Some(hello)) = (late.call, root.as_mut(), &hello) {
        f.world.lock().write = Some((0, ""));
        assert!(is_unclear(send(root, hello).await));
    }
    if (late.call, late.method, late.path) == ("choose", "GET", "/v1/root") {
        f.world.lock().write = Some((500, "internal_error"));
    }
    let before = root.as_ref().map(|root| root.state().clone());
    let ada = f.cloud.auth.owner().await.unwrap();

    // The request is at the cloud, and its answer waits until Ada has left.
    let (here, go) = hold(&f, late.method, late.path);
    let (cloud, call, method) = (f.cloud.clone(), late.call, late.method);
    let asking = tokio::spawn(async move {
        let dropped = match (call, root.as_mut(), &hello) {
            ("read", Some(root), _) => root.read().await.is_err(),
            ("choose", Some(root), _) => choose(root, "two").await.is_err(),
            ("lookup", Some(root), Some(hello)) => root.lookup(hello).await.is_err(),
            // Before the message went out.
            ("send", Some(root), Some(hello)) if method == "GET" => {
                code(send(root, hello).await) == "own"
            }
            // It may have arrived, so it is not called unsent, also after a no.
            ("send", Some(root), Some(hello)) => is_unclear(send(root, hello).await),
            _ => cloud.open_root().await.is_err(),
        };
        (root, hello, dropped)
    });
    here.await?;
    if let Some(page) = page {
        let (cloud, id) = (f.cloud.clone(), page.id.clone());
        let signing = tokio::spawn(async move { cloud.finish_sign_in(&id).await });
        browser_sign_in_tests::answer(&page.url, "code=bobs").await;
        assert_eq!(signing.await??.subject.as_deref(), Some("bob"));
        let bob = f.cloud.auth.owner().await.unwrap();
        assert!(bob.0 != ada.0 && bob.1 == ada.1, "only the account differs");
    } else {
        f.cloud.sign_out()?;
    }
    (late.then)(&mut f.world.lock());
    go.send(())?;
    let (mut root, hello, dropped) = asking.await?;
    assert!(dropped, "{what}");
    let after = root.as_ref().map(|root| root.state().clone());
    assert_eq!(after, before, "{what}");

    // Nothing of it goes on, neither as Ada nor as Bob. He has his own.
    let to_root = || {
        let all = f.server.requests.lock();
        all.iter()
            .filter(|r| r.path.starts_with("/v1/root"))
            .count()
    };
    let asked = to_root();
    if let (Some(root), Some(hello)) = (root.as_mut(), &hello) {
        assert!(root.read().await.is_err() && root.message("more").await.is_err());
        assert!(choose(root, "two").await.is_err() && root.lookup(hello).await.is_err());
        assert_eq!(code(send(root, hello).await), "own");
    }
    assert_eq!(to_root(), asked, "{what}");
    f.world.lock().on = true;
    assert_eq!(
        f.cloud.open_root().await?.is_some(),
        another_login,
        "{what}"
    );
    f.cloud.detach();
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn a_late_answer_or_refusal_for_an_account_that_left_is_dropped() -> Result<()> {
    let late = |call, method, path, then| Late {
        call,
        method,
        path,
        then,
    };
    let (events, messages) = ("/v1/root/events?after=0", "/v1/root/messages");
    let fine: Change = |_| {};
    let off: Change = |w| w.on = false;
    for case in [
        late("open", "GET", "/v1/capabilities", fine),
        late("open", "GET", "/v1/capabilities", off),
        late("open", "GET", "/v1/root", fine),
        late("open", "GET", "/v1/root", off),
        late("read", "GET", events, fine),
        late("read", "GET", events, off),
        late("read", "GET", "/v1/root", fine),
        late("read", "GET", "/v1/root", off),
        late("send", "GET", "/v1/capabilities", fine),
        late("send", "GET", "/v1/capabilities", off),
        late("choose", "GET", "/v1/capabilities", fine),
        late("choose", "GET", "/v1/capabilities", off),
        late("send", "GET", "/v1/root", fine),
        late("send", "GET", "/v1/root", off),
        late("send", "POST", messages, fine),
        late("send", "POST", messages, off),
        late("send", "POST", messages, |w| {
            w.write = Some((409, "root_model_not_offered"))
        }),
        late("choose", "PATCH", "/v1/root", fine),
        late("choose", "PATCH", "/v1/root", off),
        late("choose", "PATCH", "/v1/root", |w| {
            w.write = Some((400, "unsupported_model"))
        }),
        late("choose", "GET", "/v1/root", fine),
        late("lookup", "GET", "/v1/operations/", fine),
        late("lookup", "GET", "/v1/operations/", |w| w.done.clear()),
    ] {
        for another_login in [false, true] {
            late_answer(&case, another_login).await?;
        }
    }
    Ok(())
}

#[tokio::test]
async fn without_the_capability_a_list_of_models_is_no_choice() -> Result<()> {
    let f = fake().await;
    f.world.lock().choice = false;
    let mut root = f.cloud.open_root().await?.unwrap();
    assert_eq!(root.state().models, None);
    read(&mut root).await;
    assert_eq!(root.state().models, None);
    assert!(choose(&mut root, "two").await.is_err());
    assert!(f.sent("PATCH").is_empty());
    // Nobody can say what the message would go out under.
    let hello = root.message("hello").await?;
    assert_eq!(code(send(&mut root, &hello).await), "root_consent_changed");
    assert!(f.sent("POST").is_empty());
    Ok(())
}

#[tokio::test]
async fn a_message_goes_out_only_under_what_the_user_has_seen() -> Result<()> {
    let changes: [Change; 5] = [
        |w| w.always = json!({"messages":true}),
        |w| w.always = Value::Null,
        |w| w.always = json!({"messages":"no"}),
        |w| w.payer = Some(json!("anthropic_key")),
        |w| w.model = "two".into(),
    ];
    for change in changes {
        let f = fake().await;
        let mut root = f.cloud.open_root().await?.unwrap();
        let hello = root.message("hello").await?;
        let seen = root.status().consent;
        assert!(seen.is_some());
        // Somewhere else, after this chat was read.
        change(&mut f.world.lock());
        let sent = root.send(&hello, seen.as_ref()).await;
        assert_eq!(code(sent), "root_consent_changed");
        assert!(f.sent("POST").is_empty());
        // Not without the user having seen it, and never while it is unknown.
        let known = root.status().consent;
        assert_ne!(known, seen);
        let sent = send(&mut root, &hello).await;
        assert_eq!(sent.is_ok(), known.is_some());
        assert_eq!(f.sent("POST").len(), known.is_some() as usize);
    }
    // A payer that this app doesn't know.
    let f = fake().await;
    f.world.lock().model = "odd".into();
    assert!(f
        .cloud
        .open_root()
        .await?
        .unwrap()
        .status()
        .consent
        .is_none());
    Ok(())
}

/// The window's chat, with a message that got no clear answer.
async fn unconfirmed(f: &Fake) -> Result<(CloudRootView, CloudRootConsent)> {
    let view = f.cloud.open_root_view().await?.unwrap();
    let seen = view.status.consent.clone().unwrap();
    f.world.lock().write = Some((0, ""));
    let sent = f
        .cloud
        .send_root_view(&view.id, "hello", &seen, KEY, false)
        .await;
    assert!(is_unclear(sent));
    Ok((view, seen))
}
async fn is_there(f: &Fake, view: &str) -> Result<bool> {
    let page = f.cloud.read_root_view(view).await?;
    Ok(matches!(page, CloudRootPage::Events { .. }))
}

#[tokio::test]
async fn a_retry_that_was_stopped_first_keeps_the_message_and_its_key() -> Result<()> {
    // Always allow is another one; the cloud can't be read; no capability; the chat was replaced.
    let stops: [Change; 5] = [
        |w| w.always = json!({"messages":true}),
        |w| w.down = true,
        |w| w.choice = false,
        |w| w.unannounced = true,
        |w| w.chat = NEXT,
    ];
    for stop in stops {
        let f = fake().await;
        let (view, seen) = unconfirmed(&f).await?;
        stop(&mut f.world.lock());
        let sent = f
            .cloud
            .send_root_view(&view.id, "hello", &seen, KEY, true)
            .await;
        let Err(Unsent::Unclear {
            operation, message, ..
        }) = sent
        else {
            panic!("it has no clear answer yet");
        };
        assert_eq!(operation, KEY);
        assert!(!message.is_empty());
        assert_eq!(f.sent("POST").len(), 1, "stopped before it went out");
        // Still the same one for the next view, and nothing new passes it.
        {
            let mut w = f.world.lock();
            (w.down, w.choice, w.unannounced) = (false, true, false);
        }
        let view = f.cloud.open_root_view().await?.unwrap();
        assert_eq!(view.unclear.as_ref().unwrap().operation, KEY);
        let seen = view.status.consent.clone().unwrap();
        let other = f
            .cloud
            .send_root_view(&view.id, "other", &seen, OTHER, false)
            .await;
        assert_eq!(code(other), "own");
        assert_eq!(f.sent("POST").len(), 1);
        f.cloud
            .send_root_view(&view.id, "hello", &seen, KEY, true)
            .await
            .unwrap();
        let posts = f.sent("POST");
        assert_eq!(posts.len(), 2);
        assert!(posts.iter().all(|r| r.headers["idempotency-key"] == KEY));
        assert_eq!(f.world.lock().events, 1, "the cloud has it once");
        // Known now: the same call again asks and sends nothing.
        let asked = f.count();
        f.cloud
            .send_root_view(&view.id, "hello", &seen, KEY, true)
            .await
            .unwrap();
        let known = f.cloud.lookup_root_view(&view.id, KEY).await?;
        assert_eq!(known, CloudRootLookup::Sent);
        assert_eq!(f.count(), asked);
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn a_view_opened_during_a_check_or_a_send_knows_how_it_ended() -> Result<()> {
    // A check that finds it, while the window opens the chat again.
    let f = fake().await;
    let (view, _) = unconfirmed(&f).await?;
    let (here, go) = hold(&f, "GET", "/v1/operations/");
    let cloud = f.cloud.clone();
    let asking = tokio::spawn(async move { cloud.lookup_root_view(&view.id, KEY).await });
    here.await?;
    let cloud = f.cloud.clone();
    let opening = tokio::spawn(async move { cloud.open_root_view().await });
    go.send(())?;
    assert_eq!(asking.await??, CloudRootLookup::Sent);
    let view = opening.await??.unwrap();
    assert!(view.unclear.is_none());
    let sent = CloudRootSettled {
        operation: KEY.into(),
        refused: None,
    };
    assert_eq!(view.settled, Some(sent), "confirmed, not lost");

    // The same with a message on its way, taken or refused.
    for refusal in [None, Some((409, "root_busy"))] {
        let f = fake().await;
        let view = f.cloud.open_root_view().await?.unwrap();
        let seen = view.status.consent.clone().unwrap();
        let (here, go) = hold(&f, "POST", "/v1/root/messages");
        let cloud = f.cloud.clone();
        let sending = tokio::spawn(async move {
            let id = view.id.as_str();
            cloud.send_root_view(id, "hello", &seen, KEY, false).await
        });
        here.await?;
        f.world.lock().write = refusal;
        let cloud = f.cloud.clone();
        let opening = tokio::spawn(async move { cloud.open_root_view().await });
        go.send(())?;
        assert_eq!(sending.await?.is_ok(), refusal.is_none());
        let settled = opening.await??.unwrap().settled.unwrap();
        assert_eq!(settled.operation, KEY);
        assert_eq!(settled.refused.is_none(), refusal.is_none());
    }
    Ok(())
}

#[tokio::test]
async fn a_send_that_comes_too_late_leaves_what_is_known_of_a_newer_one() -> Result<()> {
    // The window gave the command, and the core begins with it only after all of this.
    for another_login in [false, true] {
        let f = fake().await;
        let old = f.cloud.open_root_view().await?.unwrap();
        let seen = old.status.consent.clone().unwrap();
        if another_login {
            let page = f.cloud.begin_sign_in(false).await?;
            let (cloud, id) = (f.cloud.clone(), page.id.clone());
            let signing = tokio::spawn(async move { cloud.finish_sign_in(&id).await });
            browser_sign_in_tests::answer(&page.url, "code=bobs").await;
            assert_eq!(signing.await??.subject.as_deref(), Some("bob"));
        }
        let late = |again| {
            f.cloud
                .send_root_view(&old.id, "first", &seen, OTHER, again)
        };
        let confirmed = || CloudRootSettled {
            operation: KEY.into(),
            refused: None,
        };

        // While the newer one waits for an answer.
        let (view, _) = unconfirmed(&f).await?;
        assert_eq!(code(late(false).await), "own");
        assert!(is_unclear(late(true).await));
        let known = f.cloud.open_root_view().await?.unwrap();
        assert_eq!(known.unclear.as_ref().unwrap().operation, KEY);
        assert!(f.cloud.lookup_root_view(&view.id, KEY).await.is_err());

        // And once it has one that the window hasn't heard yet.
        let found = f.cloud.lookup_root_view(&known.id, KEY).await?;
        assert_eq!(found, CloudRootLookup::Sent);
        assert_eq!(code(late(false).await), "own");
        assert!(is_unclear(late(true).await));
        assert!(is_there(&f, &known.id).await?, "the view stays, too");
        let known = f.cloud.open_root_view().await?.unwrap();
        assert!(known.unclear.is_none());
        assert_eq!(known.settled, Some(confirmed()));
        let found = f.cloud.lookup_root_view(&known.id, KEY).await?;
        assert_eq!(found, CloudRootLookup::Sent);

        // Nor does one of this view that could never go out.
        let sent = f.cloud.send_root_view(&known.id, " ", &seen, OTHER, false);
        assert_eq!(code(sent.await), "own");
        let known = f.cloud.open_root_view().await?.unwrap();
        assert_eq!(known.settled, Some(confirmed()));
        let posts = f.sent("POST");
        let messages = posts.iter().filter(|r| r.path == "/v1/root/messages");
        assert_eq!(messages.count(), 1, "only the newer one went out");

        // The next message of the view that is there ends as it should.
        f.world.lock().write = Some((409, "root_busy"));
        let sent = f
            .cloud
            .send_root_view(&known.id, "next", &seen, THIRD, false);
        assert_eq!(code(sent.await), "root_busy");
        let settled = f.cloud.open_root_view().await?.unwrap().settled.unwrap();
        assert!(settled.operation == THIRD && settled.refused.is_some());
        f.cloud.detach();
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn an_older_open_neither_replaces_nor_clears_a_newer_view() -> Result<()> {
    // The older answer comes last: with a chat, and with none.
    for gone in [false, true] {
        let f = fake().await;
        let (_, seen) = unconfirmed(&f).await?;
        let (here, go) = hold(&f, "GET", "/v1/root");
        let cloud = f.cloud.clone();
        let older = tokio::spawn(async move { cloud.open_root_view().await });
        here.await?;
        let newer = f.cloud.open_root_view().await?.unwrap();
        f.world.lock().on = !gone;
        go.send(())?;
        assert!(older.await?.is_err(), "{gone}");
        f.world.lock().on = true;
        assert!(is_there(&f, &newer.id).await?);
        assert_eq!(newer.unclear.as_ref().unwrap().operation, KEY);
        f.cloud
            .send_root_view(&newer.id, "hello", &seen, KEY, true)
            .await
            .unwrap();
        assert_eq!(f.world.lock().events, 1);
    }
    // The newer one found none: an older chat doesn't come back.
    let f = fake().await;
    let (here, go) = hold(&f, "GET", "/v1/capabilities");
    let cloud = f.cloud.clone();
    let older = tokio::spawn(async move { cloud.open_root_view().await });
    here.await?;
    f.world.lock().on = false;
    assert!(f.cloud.open_root_view().await?.is_none());
    f.world.lock().on = true;
    go.send(())?;
    assert!(older.await?.is_err());
    assert!(f.cloud.root_window.is_empty().await);
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn a_view_that_waited_for_its_turn_is_not_installed_for_an_account_that_left() -> Result<()> {
    let f = fake().await;
    let (view, _) = unconfirmed(&f).await?;
    // The check has the window; the open has its answers and waits for it.
    let (here, go) = hold(&f, "GET", "/v1/operations/");
    let cloud = f.cloud.clone();
    let asking = tokio::spawn(async move { cloud.lookup_root_view(&view.id, KEY).await });
    here.await?;
    let asked = f.count();
    let cloud = f.cloud.clone();
    let opening = tokio::spawn(async move { cloud.open_root_view().await });
    while f.count() < asked + 2 {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    tokio::time::sleep(Duration::from_millis(50)).await;
    f.cloud.sign_out()?;
    go.send(())?;
    assert!(asking.await?.is_err() && opening.await?.is_err());
    // The same account again: the key of the message is gone for good, and nobody guesses.
    credential(&f.vault, &f.server.endpoint, "ada");
    f.store
        .set_setting("cloud_auth_namespace", &auth::namespace(&f.cloud.config()))?;
    let (again, _) = open(&f.store, &f.vault)?;
    let view = again.open_root_view().await?.unwrap();
    assert!(view.unclear.is_none() && view.settled.is_none());
    let seen = view.status.consent.clone().unwrap();
    assert_eq!(
        again.lookup_root_view(&view.id, KEY).await?,
        CloudRootLookup::Lost
    );
    let sent = again
        .send_root_view(&view.id, "hello", &seen, KEY, true)
        .await;
    assert!(is_unclear(sent));
    assert_eq!(f.sent("POST").len(), 1);
    Ok(())
}

#[tokio::test]
async fn a_capability_that_went_stops_every_write_of_an_open_view() -> Result<()> {
    let changes: [Change; 2] = [|w| w.unannounced = true, |w| w.choice = false];
    for change in changes {
        let f = fake().await;
        let view = f.cloud.open_root_view().await?.unwrap();
        let seen = view.status.consent.clone().unwrap();
        change(&mut f.world.lock());
        let sent = f
            .cloud
            .send_root_view(&view.id, "hello", &seen, KEY, false)
            .await;
        assert!(matches!(sent, Err(Unsent::Refused { .. })));
        let chosen = f.cloud.choose_root_view_model(&view.id, "two", None).await;
        assert!(chosen.is_err());
        assert!(f.sent("POST").is_empty() && f.sent("PATCH").is_empty());

        // The model alone: the choice comes first here.
        let f = fake().await;
        let view = f.cloud.open_root_view().await?.unwrap();
        change(&mut f.world.lock());
        let chosen = f.cloud.choose_root_view_model(&view.id, "two", None).await;
        assert!(chosen.is_err());
        assert!(f.sent("PATCH").is_empty());
        // What is read after that offers neither.
        if let CloudRootPage::Events { status, .. } = f.cloud.read_root_view(&view.id).await? {
            assert!(status.consent.is_none() && status.state.models.is_none());
        }
    }
    Ok(())
}

#[tokio::test]
async fn the_window_acts_only_on_the_view_it_has() -> Result<()> {
    let f = fake().await;
    f.world.lock().events = 1;
    let first = f.cloud.open_root_view().await?.unwrap();
    let seen = first.status.consent.clone().unwrap();
    let page = f.cloud.read_root_view(&first.id).await?;
    // As `CloudRootPage` in api.ts has it.
    let told = serde_json::to_value(&page)?;
    assert_eq!(
        (&told["kind"], &told["more"]),
        (&json!("events"), &json!(false))
    );
    assert_eq!(told["events"][0]["taskId"], CHAT);
    let status = &told["status"];
    assert_eq!(status["chatId"], CHAT);
    assert_eq!(status["models"]["selected"], "one");
    assert_eq!(
        (&status["alwaysAllow"], &status["modelUnclear"]),
        (&json!(false), &json!(false))
    );
    assert_eq!(
        status["consent"],
        json!({"model":"one","payer":null,"alwaysAllow":false})
    );
    assert_eq!(
        serde_json::to_value(CloudRootPage::Ended)?,
        json!({"kind":"ended"})
    );
    let CloudRootPage::Events { events, more, .. } = page else {
        panic!("the chat is there");
    };
    assert_eq!((events.len(), more), (1, false));
    // No clear answer. A reload opens it anew: the message is still known, and nothing sends it.
    f.world.lock().write = Some((0, ""));
    let sent = f
        .cloud
        .send_root_view(&first.id, "hello", &seen, KEY, false)
        .await;
    assert!(is_unclear(sent));
    let second = f.cloud.open_root_view().await?.unwrap();
    let waits = second.unclear.as_ref().unwrap();
    assert_eq!(
        (waits.operation.as_str(), waits.text.as_str()),
        (KEY, "hello")
    );
    assert_eq!(second.settled, None);
    assert_eq!(f.sent("POST").len(), 1);

    let asked = f.count();
    assert!(matches!(
        f.cloud.read_root_view(&first.id).await?,
        CloudRootPage::Ended
    ));
    assert!(f.cloud.lookup_root_view(&first.id, KEY).await.is_err());
    assert!(f
        .cloud
        .choose_root_view_model(&first.id, "two", None)
        .await
        .is_err());
    for (view, text, key, again) in [
        (&first.id, "hello", KEY, true),
        (&second.id, "hello", KEY, false),
        (&second.id, "other", KEY, true),
        (&second.id, "hello", OTHER, true),
    ] {
        let sent = f.cloud.send_root_view(view, text, &seen, key, again).await;
        assert!(is_unclear(sent), "it still has no answer");
    }
    for (view, key) in [(&second.id, OTHER), (&first.id, OTHER), (&second.id, "key")] {
        let sent = f
            .cloud
            .send_root_view(view, "other", &seen, key, false)
            .await;
        assert_eq!(code(sent), "own");
    }
    assert_eq!(f.count(), asked, "nothing went out");

    f.cloud
        .send_root_view(&second.id, "hello", &seen, KEY, true)
        .await
        .unwrap();
    let posts = f.sent("POST");
    assert_eq!(posts.len(), 2);
    assert_eq!(
        posts[0].headers["idempotency-key"],
        posts[1].headers["idempotency-key"]
    );
    assert_eq!(f.world.lock().events, 2, "the cloud has it once");

    // Signing out ends it, and its message goes with it.
    f.world.lock().write = Some((0, ""));
    let sent = f
        .cloud
        .send_root_view(&second.id, "more", &seen, THIRD, false)
        .await;
    assert!(is_unclear(sent));
    f.cloud.sign_out()?;
    assert!(matches!(
        f.cloud.read_root_view(&second.id).await?,
        CloudRootPage::Ended
    ));
    assert!(f.cloud.open_root_view().await?.is_none());
    Ok(())
}
