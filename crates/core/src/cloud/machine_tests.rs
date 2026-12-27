//! The machine for cloud tasks: the default goes to the cloud, a pick into one task's request only.
use super::*;
use crate::cloud::Unsent;

fn sizes(ids: &[&str]) -> Value {
    let options: Vec<_> = ids
        .iter()
        .enumerate()
        .map(|(i, id)| json!({"id":id,"cpus":2 << i,"memoryGb":4 << i,"goodFor":"Builds"}))
        .collect();
    json!({"selected":ids.first(),"options":options})
}
/// What the cloud offers (`Null`: a cloud from before that), and how it answers a new default and a new task: `Some(code)` refuses it.
#[derive(Default)]
struct World {
    sizes: Value,
    refuse: Option<(u16, &'static str)>,
    lose: bool,
    /// The machine that the task says it has.
    given: Value,
}
async fn cloud_with(offered: Value) -> (Server, Arc<Mutex<World>>) {
    let world = Arc::new(Mutex::new(World {
        sizes: offered,
        ..Default::default()
    }));
    let shared = world.clone();
    let server = server(move |r| {
        let mut w = shared.lock();
        let given = w.given.clone();
        let task = |status: &str| {
            let mut task = fixture_task("6b0e6a4e-9d1e-4a55-8a41-000000000001", status, 0);
            task["machineSize"] = given.clone();
            task
        };
        if r.path == "/v1/capabilities" {
            let mut caps = capabilities();
            if !w.sizes.is_null() {
                caps["machineSizes"] = w.sizes.clone();
            }
            return Reply::ok(caps);
        }
        if r.path == "/v1/tasks?limit=100" {
            return Reply::ok(json!({"tasks":[]}));
        }
        if r.path.contains("/events?after=") {
            return Reply::ok(json!({"events":[],"lastSeq":0,"hasMore":false}));
        }
        if r.method == "GET" && r.path.starts_with("/v1/tasks/") {
            return Reply::ok(snapshot(task("idle")));
        }
        if r.method == "GET" {
            return Reply::error(404);
        }
        if let Some((status, code)) = w.refuse {
            return Reply {
                status,
                body: json!({"error":{"code":code,"message":"internal machine detail"}}),
                drop: false,
            };
        }
        if std::mem::take(&mut w.lose) {
            return Reply {
                status: 200,
                body: Value::Null,
                drop: true,
            };
        }
        if r.path == "/v1/settings" {
            w.sizes["selected"] = r.body["machineSize"].clone();
            return Reply::ok(json!({"machineSizes":w.sizes}));
        }
        Reply::ok(json!({"task":task("queued"),"commandId":"command"}))
    })
    .await;
    (server, world)
}
fn writes(server: &Server) -> Vec<Request> {
    server
        .requests
        .lock()
        .iter()
        .filter(|r| r.method != "GET")
        .cloned()
        .collect()
}
fn told(events: &Arc<Mutex<Vec<Value>>>, kind: &str) -> Vec<Value> {
    events
        .lock()
        .iter()
        .filter(|e| e["type"] == kind)
        .cloned()
        .collect()
}
const BODY: &str = r#"{"agent":{"family":"opencode","model":"fixture/model","plan":false},"prompt":"do work","source":{"repositoryId":"authorized-repo","revision":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}"#;

#[tokio::test]
async fn a_new_default_is_one_patch_of_this_account_and_its_answer_comes_back() -> Result<()> {
    let (server, _) = cloud_with(sizes(&["s", "m-2_x"])).await;
    let (_dir, store, cloud, _, _) = setup(&server.endpoint);
    cloud.connect_key("tenant-secret").await?;
    let answer = cloud.set_machine_size("m-2_x").await?;
    assert_eq!(answer["machineSizes"]["selected"], "m-2_x");
    let sent = writes(&server);
    assert_eq!(sent.len(), 1);
    assert_eq!(
        (sent[0].method.as_str(), sent[0].path.as_str()),
        ("PATCH", "/v1/settings")
    );
    assert_eq!(sent[0].body, json!({"machineSize":"m-2_x"}));
    assert_eq!(sent[0].headers["authorization"], "Bearer tenant-secret");
    assert!(!sent[0].headers["idempotency-key"].is_empty());
    let kept: i64 = store.conn.lock().query_row(
        "SELECT count(*) FROM settings WHERE value LIKE '%m-2_x%'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(kept, 0, "the default is only in the cloud");
    cloud.detach();
    Ok(())
}

#[tokio::test]
async fn an_id_of_another_form_is_refused_before_any_request() -> Result<()> {
    let (server, _) = cloud_with(sizes(&["s", "m"])).await;
    let (_dir, store, cloud, _, events) = setup(&server.endpoint);
    cloud.connect_key("tenant-secret").await?;
    attach(&store, &cloud, None);
    let asked = server.requests.lock().len();
    for wrong in [
        "",
        " ",
        "a b",
        "a/b",
        "../m",
        "größe",
        "m\n",
        "m\"",
        &"m".repeat(65),
    ] {
        assert!(cloud.set_machine_size(wrong).await.is_err(), "{wrong:?}");
        assert!(cloud.pick_machine("session", Some(wrong)).await.is_err());
    }
    assert_eq!(server.requests.lock().len(), asked);
    assert!(told(&events, "cloudMachine").is_empty());
    assert_eq!(store.setting("cloud_size:session")?, None);
    cloud.set_machine_size(&"m".repeat(64)).await?;
    cloud.detach();
    Ok(())
}

#[tokio::test]
async fn a_refused_default_names_its_code_and_an_unreadable_answer_is_no_success() -> Result<()> {
    let (server, world) = cloud_with(sizes(&["s", "m"])).await;
    let (_dir, _store, cloud, _, _) = setup(&server.endpoint);
    cloud.connect_key("tenant-secret").await?;
    world.lock().refuse = Some((409, "machine_size_unavailable"));
    let error = cloud.set_machine_size("m").await.unwrap_err();
    assert_eq!(
        error.to_string(),
        "Suneiro Cloud refused this (machine_size_unavailable, HTTP 409); it was not retried."
    );
    // The cloud can have other reasons for it. Anything that isn't a plain code is not passed on.
    for (code, said) in [
        ("machine_size_not_allowed", "machine_size_not_allowed"),
        ("machine_size_", "http_error"),
        ("machine_size_<b>x</b>", "http_error"),
        ("some_new_refusal", "http_error"),
    ] {
        world.lock().refuse = Some((403, code));
        assert_eq!(
            cloud.set_machine_size("m").await.unwrap_err().to_string(),
            format!("Suneiro Cloud refused this ({said}, HTTP 403); it was not retried.")
        );
    }
    world.lock().refuse = None;
    world.lock().lose = true;
    assert!(cloud.set_machine_size("m").await.is_err());
    assert_eq!(writes(&server).len(), 6, "never sent again by itself");
    cloud.detach();
    Ok(())
}

#[tokio::test]
async fn a_pick_goes_into_that_tasks_request_only_and_is_told_again_after_a_restart() -> Result<()>
{
    let (server, world) = cloud_with(sizes(&["s", "m", "l"])).await;
    world.lock().given = json!("m");
    let (_dir, store, cloud, vault, events) = setup(&server.endpoint);
    cloud.connect_key("tenant-secret").await?;
    attach(&store, &cloud, None);
    let asked = server.requests.lock().len();
    cloud.pick_machine("session", Some("l")).await?;
    assert_eq!(server.requests.lock().len(), asked, "the cloud isn't asked");
    let picked = json!({"type":"cloudMachine","sessionId":"session","size":"l"});
    assert_eq!(told(&events, "cloudMachine"), std::slice::from_ref(&picked));
    cloud.detach();

    let (cloud, events) = open(&store, &vault)?;
    cloud.connect("session").await?;
    assert_eq!(told(&events, "cloudMachine"), [picked]);
    cloud.prompt("session", "do work".into(), vec![]).await?;
    let mut body: Value = serde_json::from_str(BODY)?;
    body["machineSize"] = json!("l");
    assert_eq!(writes(&server).last().unwrap().body, body);
    // The task says what it runs on, which can be another one, and keeps it.
    let task = told(&events, "cloudTask");
    assert_eq!(task.last().unwrap()["machineSize"], "m");
    assert!(cloud.pick_machine("session", Some("s")).await.is_err());
    assert!(cloud.pick_machine("session", None).await.is_err());
    cloud.detach();
    Ok(())
}

#[tokio::test]
async fn without_a_pick_or_a_choice_of_machines_the_request_is_todays() -> Result<()> {
    for (offered, picks) in [
        (Value::Null, &[][..]),
        (sizes(&["s", "l"]), &[][..]),
        // Back to the default.
        (sizes(&["s", "l"]), &[Some("l"), None][..]),
        // No choice for this account.
        (sizes(&["l"]), &[][..]),
        (Value::Null, &[Some("l"), None][..]),
    ] {
        let (server, _) = cloud_with(offered.clone()).await;
        let (_dir, store, cloud, _, events) = setup(&server.endpoint);
        cloud.connect_key("tenant-secret").await?;
        attach(&store, &cloud, None);
        for pick in picks {
            cloud.pick_machine("session", *pick).await?;
        }
        cloud.prompt("session", "do work".into(), vec![]).await?;
        assert_eq!(writes(&server)[0].raw_body, BODY, "{offered} {picks:?}");
        // The task doesn't say what it runs on, so the app isn't told anything.
        assert!(told(&events, "cloudTask")
            .iter()
            .all(|e| e.get("machineSize").is_none()));
        cloud.detach();
    }
    Ok(())
}

#[tokio::test]
async fn a_picked_machine_that_is_gone_starts_nothing_until_the_pick_is_taken_back() -> Result<()> {
    for left in [
        sizes(&["s", "m"]),
        // The account has no choice any more: no list, or fewer than two usable ones.
        Value::Null,
        sizes(&["s"]),
        sizes(&["l"]),
        json!({"options":[{"id":"l","cpus":"8","memoryGb":16},{"id":"s","cpus":2,"memoryGb":4}]}),
    ] {
        gone(left).await?;
    }
    Ok(())
}
async fn gone(left: Value) -> Result<()> {
    let (server, world) = cloud_with(sizes(&["s", "m", "l"])).await;
    let (_dir, store, cloud, _, _) = setup(&server.endpoint);
    cloud.connect_key("tenant-secret").await?;
    attach(&store, &cloud, None);
    cloud.pick_machine("session", Some("l")).await?;
    world.lock().sizes = left;
    let error = cloud
        .prompt("session", "do work".into(), vec![])
        .await
        .unwrap_err();
    assert!(matches!(error.downcast_ref(), Some(Unsent::Refused { .. })));
    // The app knows it by this code (`isMachineRefusal`).
    assert!(error.to_string().contains("(machine_size_unavailable)"));
    assert!(writes(&server).is_empty());
    cloud.pick_machine("session", None).await?;
    assert_eq!(store.setting("cloud_size:session")?, None);
    cloud.prompt("session", "do work".into(), vec![]).await?;
    assert_eq!(writes(&server)[0].raw_body, BODY);
    cloud.detach();
    Ok(())
}

#[tokio::test]
async fn the_same_message_again_has_the_same_size_even_when_it_is_gone() -> Result<()> {
    let (server, world) = cloud_with(sizes(&["s", "l"])).await;
    let (_dir, store, cloud, _, _) = setup(&server.endpoint);
    cloud.connect_key("tenant-secret").await?;
    attach(&store, &cloud, None);
    cloud.pick_machine("session", Some("l")).await?;
    world.lock().lose = true;
    let key = uuid::Uuid::new_v4().to_string();
    let send = || cloud.send("session", "do work".into(), vec![], Some(key.clone()));
    let error = send().await.unwrap_err();
    assert!(matches!(error.downcast_ref(), Some(Unsent::Unclear { .. })));
    // It may have started: the pick is fixed.
    assert!(cloud.pick_machine("session", Some("s")).await.is_err());
    assert!(cloud.pick_machine("session", None).await.is_err());
    world.lock().sizes = sizes(&["s", "m"]);
    send().await?;
    let sent = writes(&server);
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[0].body["machineSize"], "l");
    assert_eq!(sent[0].raw_body, sent[1].raw_body);
    assert_eq!(sent[1].headers["idempotency-key"], key);
    cloud.detach();
    Ok(())
}

#[tokio::test]
async fn a_new_task_refused_for_its_machine_is_sent_once_and_keeps_its_pick() -> Result<()> {
    for (status, code) in [
        (409, "machine_size_unavailable"),
        (403, "machine_size_not_allowed"),
        (402, "machine_size_plan_required"),
    ] {
        let (server, world) = cloud_with(sizes(&["s", "l"])).await;
        let (_dir, store, cloud, _, _) = setup(&server.endpoint);
        cloud.connect_key("tenant-secret").await?;
        attach(&store, &cloud, None);
        cloud.pick_machine("session", Some("l")).await?;
        world.lock().refuse = Some((status, code));
        let error = cloud
            .prompt("session", "do work".into(), vec![])
            .await
            .unwrap_err();
        assert!(matches!(error.downcast_ref(), Some(Unsent::Refused { .. })));
        assert!(error
            .to_string()
            .contains(&format!("({code}, HTTP {status})")));
        assert!(!error.to_string().contains("internal machine detail"));
        world.lock().refuse = None;
        let _ = cloud.connect("session").await;
        assert_eq!(writes(&server).len(), 1, "never sent again by itself");
        // It didn't start, so another machine can be picked.
        cloud.pick_machine("session", Some("s")).await?;
        cloud.detach();
    }
    Ok(())
}
