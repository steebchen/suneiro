//! A task on the Mac goes on with another model: the cloud keeps the choice, and the chat stays one.
use super::*;

const HAIKU: &str = "claude-haiku-cheap-fixture";
type Shared = Arc<Mutex<(Value, Vec<Value>)>>;

fn emit(fake: &Shared, kind: &str, payload: Value) {
    let (task, events) = &mut *fake.lock();
    let seq = events.len() + 1;
    events.push(json!({"schemaVersion":1,"id":format!("e{seq}"),"taskId":task["id"],"seq":seq,"turnId":null,"ts":"2027-01-02T12:00:00.123Z","type":kind,"payload":payload}));
    task["lastSeq"] = json!(seq);
}

async fn cloud(switches: bool) -> (Server, Shared) {
    let id = uuid::Uuid::new_v4().to_string();
    let mut task = fixture_task(&id, "running", 0);
    task["agent"]["credentialSource"] = json!("ploy_ai");
    let fake: Shared = Arc::new(Mutex::new((task, Vec::new())));
    let state = fake.clone();
    let server = server(move |r| {
        if r.path == "/v1/capabilities" {
            let mut caps = draft_capabilities();
            caps["features"]["taskModels"] = json!(switches);
            caps["features"]["imageUploads"] = json!(true);
            for a in caps["agents"].as_array_mut().unwrap() {
                let claude = a["family"] == "claude";
                a["images"] = json!(claude);
                a["credentialMode"] = json!(if claude { "api_key" } else { "ploy_ai" });
            }
            return Reply::ok(caps);
        }
        if r.path == "/v1/tasks?limit=100" {
            return Reply::ok(json!({"tasks":[]}));
        }
        if let Some((_, after)) = r.path.split_once("/events?after=") {
            let (_, events) = &*state.lock();
            let after: usize = after.parse().unwrap();
            return Reply::ok(json!({"events":events[after..],"hasMore":false,"lastSeq":events.len()}));
        }
        if r.method == "PUT" && r.path.ends_with("/model") {
            let body: Value = serde_json::from_str(&r.raw_body).unwrap();
            let refuse = state.lock().0["refuse"].as_str().map(str::to_owned);
            if let Some(code) = refuse {
                return Reply { body: json!({"error":{"code":code,"message":"internal detail"}}), ..Reply::error(409) };
            }
            let present = state.lock().0["agent"].clone();
            let mut agent = body.clone();
            agent["plan"] = json!(body["plan"].as_bool().unwrap_or(present["plan"] == true));
            let pending = agent != present;
            state.lock().0["nextAgent"] = if pending { agent.clone() } else { Value::Null };
            emit(&state, "model_selected", json!({"agent":agent,"pending":pending}));
        }
        Reply::ok(snapshot(state.lock().0.clone()))
    })
    .await;
    (server, fake)
}

fn told(events: &Mutex<Vec<Value>>, kind: &str) -> Vec<Value> {
    events.lock().iter().map(|e| if e["type"] == "cloudEvent" { e["event"].clone() } else { e.clone() }).filter(|e| e["type"] == kind).collect()
}

#[tokio::test]
async fn a_running_task_takes_another_agents_model_for_its_next_turn() -> Result<()> {
    let (server, fake) = cloud(true).await;
    let (_dir, store, cloud, _, events) = setup(&server.endpoint);
    cloud.connect_key("tenant-key").await?;
    let id = fake.lock().0["id"].as_str().unwrap().to_owned();
    attach(&store, &cloud, Some(&id));
    let look = || async { cloud.sync_once(&cloud.session_link("session")?, false).await };
    emit(&fake, "user_message", json!({"text":"Fix it"}));
    look().await?;
    events.lock().clear();

    let session = cloud.configure_draft("session", "claude", Some(HAIKU.into()), None).await?;
    assert_eq!((session.agent_id.as_str(), session.model.as_deref()), ("claude", Some(HAIKU)));
    let puts: Vec<Value> = server.requests.lock().iter().filter(|r| r.method != "GET").map(|r| json!([r.method, serde_json::from_str::<Value>(&r.raw_body).unwrap()])).collect();
    assert_eq!(puts, [json!(["PUT", {"model":HAIKU,"family":"claude","credentialSource":"api_key"}])], "nothing else is sent");
    assert_eq!(told(&events, "sessionChanged").last().unwrap()["session"]["model"], HAIKU);
    assert_eq!(told(&events, "sessionCapabilities").last().unwrap()["capabilities"]["images"], true, "what the chosen one takes");
    let waits = told(&events, "cloudTask").pop().unwrap()["switching"].take();
    assert_eq!(waits, json!({"from":"opencode","planOff":false,"payer":"api_key","images":false}), "what still runs, and what changes with the next message");

    // The turn that runs is still the other one's.
    emit(&fake, "usage", json!({"inputTokens":1,"outputTokens":1}));
    look().await?;
    assert!(told(&events, "modelSwitched").is_empty());
    {
        let task = &mut fake.lock().0;
        task["agent"] = json!({"family":"claude","model":HAIKU,"plan":false});
        task.as_object_mut().unwrap().remove("nextAgent");
    }
    emit(&fake, "model_changed", json!({"from":{"family":"opencode","model":"fixture/model"},"to":{"family":"claude","model":HAIKU}}));
    emit(&fake, "user_message", json!({"text":"And the docs"}));
    emit(&fake, "usage", json!({"inputTokens":1,"outputTokens":1}));
    look().await?;
    let line = &told(&events, "modelSwitched")[0];
    assert_eq!((&line["from"]["agent"], &line["to"]["agent"], &line["to"]["model"]), (&json!("opencode"), &json!("claude"), &json!(HAIKU)));
    let ran: Vec<(String, String)> = store.usage_for_session("session")?.into_iter().map(|u| (u.agent, u.model)).collect();
    assert_eq!(ran, [("opencode".into(), "fixture/model".into()), ("claude".into(), HAIKU.into())]);

    // One chat with both, as it is read after a restart.
    let kinds: Vec<Value> = cloud.events("session")?.iter().map(|e| e["type"].clone()).filter(|t| t == "userMessage" || t == "modelSwitched").collect();
    assert_eq!(kinds, ["userMessage", "modelSwitched", "userMessage"]);
    assert_eq!(store.session("session")?.agent_id, "claude");

    // Another device chose.
    fake.lock().0["nextAgent"] = json!({"family":"opencode","model":"fixture/model","plan":false});
    emit(&fake, "model_selected", json!({"agent":{"family":"opencode","model":"fixture/model"},"pending":true}));
    look().await?;
    assert_eq!(store.session("session")?.model.as_deref(), Some("fixture/model"));
    cloud.detach();
    Ok(())
}

#[tokio::test]
async fn plan_goes_with_the_choice_while_one_waits_and_the_choice_is_taken_back_whole() -> Result<()> {
    let (server, fake) = cloud(true).await;
    let (_dir, store, cloud, _, events) = setup(&server.endpoint);
    cloud.connect_key("tenant-key").await?;
    let id = fake.lock().0["id"].as_str().unwrap().to_owned();
    fake.lock().0["agent"]["effort"] = json!("high");
    fake.lock().0["attachments"] = json!([{"id":"a"}]);
    attach(&store, &cloud, Some(&id));
    cloud.sync_once(&cloud.session_link("session")?, false).await?;
    cloud.configure_draft("session", "claude", Some(HAIKU.into()), None).await?;
    for plan in [true, false, true, false] {
        cloud.set_plan_mode("session", plan).await?;
        assert_eq!(fake.lock().0["nextAgent"], json!({"model":HAIKU,"family":"claude","credentialSource":"api_key","plan":plan}));
        assert_eq!(told(&events, "sessionMode").last().unwrap()["plan"], plan);
    }
    assert!(!server.requests.lock().iter().any(|r| r.path.ends_with("/config")), "the turn that runs keeps its settings");
    assert_eq!(told(&events, "cloudTask").last().unwrap()["switching"]["images"], true);

    cloud.configure_draft("session", "opencode", Some("fixture/model".into()), None).await?;
    assert_eq!(fake.lock().0["nextAgent"], Value::Null, "the present model with its effort and payer");
    assert!(told(&events, "cloudTask").last().unwrap()["switching"].is_null());
    cloud.detach();
    Ok(())
}

#[tokio::test]
async fn a_refused_change_says_why_in_words_for_the_user() -> Result<()> {
    let (server, fake) = cloud(true).await;
    let (_dir, store, cloud, _, _) = setup(&server.endpoint);
    cloud.connect_key("tenant-key").await?;
    let id = fake.lock().0["id"].as_str().unwrap().to_owned();
    attach(&store, &cloud, Some(&id));
    for (code, said) in [
        ("model_switch_unavailable", "This task can't change its model. Start a new task to use another one"),
        ("connection_required", "This model runs on your own API key, and none is connected for it. Connect one, or choose another model"),
        ("task_unavailable", "This task is archived or deleted. Restore it first, if it is in the archive"),
        ("files_gone", "The files of this task are gone, so it can't go on. Start a new task"),
        ("execution_not_enabled", "Suneiro Cloud isn't open for your account yet"),
        ("provider_unavailable", "This agent isn't available in Suneiro Cloud right now. Choose another model"),
        ("payer_change_unconfirmed", "Another payer would pay for this model, so nothing was changed. Choose it again to see who"),
        ("plan_unavailable", "This agent has no Plan in Suneiro Cloud"),
    ] {
        fake.lock().0["refuse"] = json!(code);
        let error = cloud.configure_draft("session", "claude", Some(HAIKU.into()), None).await.unwrap_err().to_string();
        assert!(error.starts_with(&format!("{said} (Suneiro Cloud {code}, HTTP 409)")), "{error}");
        assert!(!error.contains("internal"));
        assert_eq!(store.session("session")?.agent_id, "opencode");
    }
    cloud.detach();
    Ok(())
}

#[tokio::test]
async fn an_older_cloud_and_a_model_that_is_not_offered_change_nothing() -> Result<()> {
    for (switches, model) in [(false, HAIKU), (true, "not-offered")] {
        let (server, fake) = cloud(switches).await;
        let (_dir, store, cloud, _, _) = setup(&server.endpoint);
        cloud.connect_key("tenant-key").await?;
        let id = fake.lock().0["id"].as_str().unwrap().to_owned();
        attach(&store, &cloud, Some(&id));
        assert!(cloud.configure_draft("session", "claude", Some(model.into()), None).await.is_err());
        assert_eq!(store.session("session")?.agent_id, "opencode");
        assert!(!server.requests.lock().iter().any(|r| r.method != "GET"));
        cloud.detach();
    }
    Ok(())
}
