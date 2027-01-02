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
    let fake: Shared = Arc::new(Mutex::new((fixture_task(&id, "running", 0), Vec::new())));
    let state = fake.clone();
    let server = server(move |r| {
        if r.path == "/v1/capabilities" {
            let mut caps = draft_capabilities();
            caps["features"]["taskModels"] = json!(switches);
            caps["features"]["imageUploads"] = json!(true);
            caps["agents"].as_array_mut().unwrap().iter_mut().for_each(|a| a["images"] = json!(a["family"] == "claude"));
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
            let agent = json!({"family":body["family"],"model":body["model"]});
            let pending = agent["model"] != state.lock().0["agent"]["model"];
            {
                let task = &mut state.lock().0;
                task["nextAgent"] = if pending { json!({"family":body["family"],"model":body["model"],"plan":false}) } else { Value::Null };
            }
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
    assert_eq!(puts, [json!(["PUT", {"model":HAIKU,"family":"claude"}])], "nothing else is sent");
    assert_eq!(told(&events, "sessionChanged").last().unwrap()["session"]["model"], HAIKU);
    assert_eq!(told(&events, "sessionCapabilities").last().unwrap()["capabilities"]["images"], true, "what the chosen one takes");
    assert_eq!(told(&events, "cloudTask").last().unwrap()["agent"], "opencode", "and that still runs");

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
