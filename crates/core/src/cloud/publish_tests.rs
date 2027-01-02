//! A pull request from a cloud task: what is sent, what counts as opened, and what the chat's history keeps of it.
use super::*;

/// What the cloud answers for the one command.
type Answer = Arc<Mutex<Value>>;
struct Published {
    _dir: tempfile::TempDir,
    store: Arc<Store>,
    cloud: Arc<Cloud>,
    fixture: Server,
    workspace: String,
    session: String,
    task: String,
    answer: Answer,
}
impl Published {
    fn posts(&self) -> Vec<Request> {
        let requests = self.fixture.requests.lock();
        requests
            .iter()
            .filter(|r| r.method == "POST")
            .cloned()
            .collect()
    }
}
/// A cloud that offers pull requests, an idle task, and `publish` in its repository.
async fn published() -> Result<Published> {
    let task = uuid::Uuid::new_v4().to_string();
    let command = uuid::Uuid::new_v4().to_string();
    let answer: Answer = Arc::new(Mutex::new(Value::Null));
    let (remote, answers) = (task.clone(), answer.clone());
    let fixture = server(move |r| {
        if r.path == "/v1/capabilities" {
            let mut caps = capabilities();
            caps["features"] = json!({"workspaceCommands":true,"gitPublish":true});
            caps["auth"]["capabilities"] = json!(["tasks:read", "workspace:write", "git:publish"]);
            caps["repositories"][0]["permissions"] = json!(["read", "publish"]);
            return Reply::ok(caps);
        }
        if r.path == "/v1/tasks?limit=100" {
            return Reply::ok(json!({"tasks":[]}));
        }
        if r.method == "POST" && r.path.ends_with("/workspace") {
            return Reply::ok(json!({"task":published_task(&remote,"idle",0),"commandId":command}));
        }
        if r.path.contains("/commands/") {
            return Reply::ok(json!({"command":{"id":command,"taskId":remote,"kind":"workspace","status":"completed","result":answers.lock().clone()}}));
        }
        if r.path.contains("/events?after=") {
            return Reply::ok(json!({"events":[],"lastSeq":0,"hasMore":false}));
        }
        if r.path == format!("/v1/tasks/{remote}") {
            return Reply::ok(snapshot(published_task(&remote, "idle", 0)));
        }
        Reply::error(404)
    })
    .await;
    let (_dir, store, cloud, _, _) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-secret").await?;
    let (workspace, session) = attach(&store, &cloud, Some(&task));
    store.cloud_snapshot(&workspace.id, &snapshot(published_task(&task, "idle", 0)))?;
    Ok(Published {
        _dir,
        store,
        cloud,
        fixture,
        workspace: workspace.id,
        session: session.id,
        task,
        answer,
    })
}
fn pr_request() -> Value {
    json!({"operation":"pr","base":"main","title":"Greet","body":"Why","expectedRevision":"a".repeat(40),"expectedContentHash":"c".repeat(64),"confirm":true})
}
fn opened(task: &str) -> Value {
    json!({"operation":"pr","revision":"a".repeat(40),"branch":format!("suneiro/task-{task}"),"url":"https://github.com/org/repo/pull/7","number":7})
}

#[tokio::test]
async fn a_result_with_an_unconfirmed_clean_up_is_an_open_pull_request() -> Result<()> {
    let p = published().await?;
    *p.answer.lock() = json!({"result":opened(&p.task),"error":{"code":"publish_revocation_pending","message":"internal"}});
    let result = p
        .cloud
        .workspace_operation(&p.workspace, pr_request())
        .await?;
    assert_eq!(result["url"], "https://github.com/org/repo/pull/7");
    assert_eq!(p.posts().len(), 1);
    // An error alone, or with an address of another repository, is no pull request.
    *p.answer.lock() = json!({"error":{"code":"publish_revocation_pending"}});
    assert!(p
        .cloud
        .workspace_operation(&p.workspace, pr_request())
        .await
        .is_err());
    let mut elsewhere = opened(&p.task);
    elsewhere["url"] = json!("https://github.com/evil/repo/pull/7");
    *p.answer.lock() = json!({"result":elsewhere,"error":{"code":"publish_revocation_pending"}});
    assert!(p
        .cloud
        .workspace_operation(&p.workspace, pr_request())
        .await
        .is_err());
    p.cloud.detach();
    Ok(())
}

#[tokio::test]
async fn nothing_sent_has_the_old_name_or_a_branch_and_only_the_tasks_own_one_is_accepted(
) -> Result<()> {
    let p = published().await?;
    *p.answer.lock() = json!({"result":opened(&p.task)});
    let mut own = pr_request();
    own["branch"] = json!(format!("suneiro/task-{}", p.task));
    for request in [pr_request(), own] {
        let answer = p.cloud.publish_step(&p.workspace, request, &key()).await?;
        assert_eq!(answer["outcome"], "done");
    }
    for post in p.posts() {
        assert!(!post.raw_body.to_lowercase().contains("phantom"));
        assert!(post.body.get("branch").is_none());
    }
    for branch in [format!("phantom/task-{}", p.task), "main".into()] {
        let mut other = opened(&p.task);
        other["branch"] = json!(branch);
        *p.answer.lock() = json!({ "result": other });
        let answer = p
            .cloud
            .publish_step(&p.workspace, pr_request(), &key())
            .await?;
        assert_eq!(answer, json!({"outcome":"failed"}));
    }
    // A cloud that names another branch, or none, offers no pull requests: nothing is sent.
    let sent = p.posts().len();
    for publish in [
        Value::Null,
        json!({"branch":format!("phantom/task-{}", p.task),"available":true}),
        json!({"branch":"main","available":true}),
        json!({"branch":format!("suneiro/task-{}", p.task),"available":false}),
    ] {
        let mut task = fixture_task(&p.task, "idle", 0);
        task["publish"] = publish;
        p.store.cloud_snapshot(&p.workspace, &snapshot(task))?;
        assert!(p
            .cloud
            .publish_step(&p.workspace, pr_request(), &key())
            .await
            .is_err());
    }
    assert_eq!(p.posts().len(), sent);
    p.cloud.detach();
    Ok(())
}

/// A task with several repositories: live and after a restart each step says which one it is about; with one repository nothing is new.
#[tokio::test]
async fn the_history_says_which_repository_each_step_is_about() -> Result<()> {
    let p = published().await?;
    let link = p.store.cloud_link(&p.workspace)?;
    let step = |seq: i64, kind: &str, repository: &str, command: &str| {
        serde_json::from_value::<RemoteEvent>(json!({
            "schemaVersion":1,"id":format!("step-{seq}"),"taskId":p.task,"seq":seq,"turnId":null,"ts":"2026-12-27T00:00:00Z","type":kind,
            "payload":{"commandId":command,"operation":"commit","repositoryId":repository,"result":{"revision":"d".repeat(40),"contentHash":"e".repeat(64)}}
        }))
    };
    let events = [
        step(1, "workspace_queued", &link.repository_id, "c1")?,
        step(2, "workspace_result", &link.repository_id, "c1")?,
        step(3, "workspace_queued", "github_77", "c2")?,
        step(4, "workspace_result", "github_77", "c2")?,
    ];
    let about = |events: Vec<Value>| -> Vec<Value> {
        events.iter().map(|e| e["repositoryId"].clone()).collect()
    };
    let expected = [
        &link.repository_id,
        &link.repository_id,
        "github_77",
        "github_77",
    ];
    let live = p.store.cloud_cache_page(&link, &events)?;
    assert_eq!(about(live.into_iter().map(|(_, e)| e).collect()), expected);
    assert_eq!(about(p.cloud.events(&p.session)?), expected);
    Ok(())
}
#[tokio::test]
async fn the_history_keeps_every_step_and_the_link() -> Result<()> {
    let p = published().await?;
    let link = p.store.cloud_link(&p.workspace)?;
    let event = |seq, kind: &str, payload: Value| RemoteEvent {
        schema_version: 1,
        id: format!("publish-{seq}"),
        task_id: p.task.clone(),
        seq,
        turn_id: None,
        ts: "2026-12-27T00:00:00Z".into(),
        kind: kind.into(),
        payload,
    };
    let events = [
        event(
            1,
            "workspace_queued",
            json!({"commandId":"c1","operation":"commit"}),
        ),
        event(
            2,
            "workspace_result",
            json!({"commandId":"c1","operation":"commit","result":{"operation":"commit","revision":"d".repeat(40),"contentHash":"e".repeat(64),"files":["private"]}}),
        ),
        event(
            3,
            "workspace_queued",
            json!({"commandId":"c2","operation":"pr"}),
        ),
        event(
            4,
            "workspace_result",
            json!({"commandId":"c2","operation":"pr","result":opened(&p.task),"error":{"code":"publish_revocation_pending","message":"internal detail"}}),
        ),
        event(
            5,
            "workspace_queued",
            json!({"commandId":"c3","operation":"list"}),
        ),
    ];
    p.store.cloud_cache_page(&link, &events)?;
    let history = p.cloud.events(&p.session)?;
    let sent = |seq: usize| history[seq - 1].clone();
    assert_eq!(
        sent(1),
        json!({"type":"workspaceCommand","sessionId":p.session,"commandId":"c1","operation":"commit","phase":"queued","cloudSeq":1})
    );
    assert_eq!(
        sent(2),
        json!({"type":"workspaceCommand","sessionId":p.session,"commandId":"c1","operation":"commit","phase":"done","result":{"revision":"d".repeat(40),"contentHash":"e".repeat(64)},"cloudSeq":2})
    );
    assert_eq!(
        sent(4)["result"]["url"],
        "https://github.com/org/repo/pull/7"
    );
    assert_eq!(
        sent(4)["error"],
        json!({"code":"publish_revocation_pending"})
    );
    assert_eq!(sent(5)["type"], "cloudIgnored");
    // What an older version of the app kept without looking at it.
    p.store.conn.lock().execute(
        "UPDATE cloud_events SET normalized='{\"type\":\"cloudIgnored\",\"sessionId\":\"session\",\"cloudSeq\":4}' WHERE seq=4",
        [],
    )?;
    assert_eq!(p.cloud.events(&p.session)?[3], sent(4));
    p.cloud.detach();
    Ok(())
}

/// A cloud with a memory: what it was asked, under which key, and what came of it.
#[derive(Default)]
struct Remote {
    task: String,
    task_status: String,
    /// The answer to the next request is lost: "answer" after the cloud took it, "request" before.
    lose: Option<&'static str>,
    refuse: Option<(u16, &'static str)>,
    /// What `/v1/operations` and `/commands/` say instead.
    broken: Option<u16>,
    keys: Vec<(String, String)>,
    commands: Vec<Value>,
    events: Vec<Value>,
    pulls: Vec<String>,
    /// GitHub took the pull request, and the command says only that something failed.
    silent: bool,
}
impl Remote {
    fn event(&mut self, kind: &str, payload: Value) {
        let seq = self.events.len() + 1;
        self.events.push(json!({"schemaVersion":1,"id":format!("e{seq}"),"taskId":self.task,"seq":seq,"ts":"2026-12-27T00:00:00Z","type":kind,"payload":payload}));
    }
    fn take(&mut self, key: &str, payload: &Value) -> String {
        let id = uuid::Uuid::new_v4().to_string();
        let operation = payload["operation"].clone();
        self.keys.push((key.into(), id.clone()));
        self.event(
            "workspace_queued",
            json!({"commandId":id,"operation":operation}),
        );
        let mut result = json!({"operation":operation,"revision":"d".repeat(40),"contentHash":"e".repeat(64),"branch":format!("suneiro/task-{}",self.task)});
        let mut outcome = json!({ "result": result });
        if operation == "pr" {
            // As GitHub does it: one for each target.
            let base = payload["base"].as_str().unwrap().to_owned();
            if !self.pulls.contains(&base) {
                self.pulls.push(base);
            }
            result["url"] = json!("https://github.com/org/repo/pull/7");
            result["number"] = json!(7);
            outcome = if self.silent {
                json!({"error":{"code":"workspace_failed","message":"internal"}})
            } else {
                json!({ "result": result })
            };
        }
        let mut event = json!({"commandId":id,"operation":operation});
        for (name, value) in outcome.as_object().unwrap() {
            event[name] = value.clone();
        }
        self.event("workspace_result", event);
        self.commands.push(json!({"id":id,"taskId":self.task,"kind":"workspace","status":"completed","createdAt":"2026-12-27T00:00:00.000Z","payload":payload,"result":outcome}));
        id
    }
    fn task(&self) -> Value {
        published_task(&self.task, &self.task_status, self.events.len() as u64)
    }
}
type Shared = Arc<Mutex<Remote>>;
async fn remote() -> (Shared, Server) {
    let shared: Shared = Arc::new(Mutex::new(Remote {
        task: uuid::Uuid::new_v4().to_string(),
        task_status: "idle".into(),
        ..Default::default()
    }));
    let state = shared.clone();
    let fixture = server(move |r| {
        let mut s = state.lock();
        if r.path == "/v1/capabilities" {
            let mut caps = capabilities();
            caps["features"] = json!({"workspaceCommands":true,"gitPublish":true});
            caps["auth"]["capabilities"] = json!(["tasks:read", "workspace:write", "git:publish"]);
            caps["repositories"][0]["permissions"] = json!(["read", "publish"]);
            return Reply::ok(caps);
        }
        if r.path == "/v1/tasks?limit=100" {
            return Reply::ok(json!({"tasks":[]}));
        }
        if r.method == "POST" && r.path.ends_with("/workspace") {
            if let Some((status, code)) = s.refuse.take() {
                let mut reply = Reply::error(status);
                reply.body = json!({"error":{"code":code}});
                return reply;
            }
            let lose = s.lose.take();
            let mut reply = Reply::ok(Value::Null);
            reply.drop = lose.is_some();
            if lose != Some("request") {
                let id = s.take(&r.headers["idempotency-key"], &r.body);
                reply.body = json!({"task":s.task(),"commandId":id});
            }
            return reply;
        }
        if let Some(status) = s
            .broken
            .filter(|_| r.path.contains("/operations/") || r.path.contains("/commands/"))
        {
            return Reply::error(status);
        }
        if let Some(key) = r.path.strip_prefix("/v1/operations/") {
            return match s.keys.iter().find(|(k, _)| k == key) {
                Some((_, id)) => Reply::ok(json!({"result":{"task":s.task(),"commandId":id}})),
                None => Reply::error(404),
            };
        }
        if let Some((_, id)) = r.path.split_once("/commands/") {
            return match s.commands.iter().find(|c| c["id"] == id) {
                Some(command) => Reply::ok(json!({ "command": command })),
                None => Reply::error(404),
            };
        }
        if let Some((_, after)) = r.path.split_once("/events?after=") {
            let after: usize = after.parse().unwrap();
            return Reply::ok(json!({"events":s.events[after.min(s.events.len())..],"lastSeq":s.events.len(),"hasMore":false}));
        }
        if r.path == format!("/v1/tasks/{}", s.task) {
            return Reply::ok(snapshot(s.task()));
        }
        Reply::error(404)
    })
    .await;
    (shared, fixture)
}
struct Mac {
    _dir: tempfile::TempDir,
    store: Arc<Store>,
    cloud: Arc<Cloud>,
    events: Arc<Mutex<Vec<Value>>>,
    workspace: String,
    session: String,
}
async fn mac(shared: &Shared, fixture: &Server) -> Result<Mac> {
    let (_dir, store, cloud, _, events) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-secret").await?;
    let (task, current) = {
        let s = shared.lock();
        (s.task.clone(), snapshot(s.task()))
    };
    let (workspace, session) = attach(&store, &cloud, Some(&task));
    store.cloud_snapshot(&workspace.id, &current)?;
    Ok(Mac {
        _dir,
        store,
        cloud,
        events,
        workspace: workspace.id,
        session: session.id,
    })
}
fn key() -> String {
    uuid::Uuid::new_v4().to_string()
}
fn posts(fixture: &Server) -> Vec<Request> {
    let requests = fixture.requests.lock();
    requests
        .iter()
        .filter(|r| r.method == "POST" && r.path.ends_with("/workspace"))
        .cloned()
        .collect()
}
/// So much later for the ledger.
fn later(store: &Store, ms: i64) -> Result<()> {
    store.conn.lock().execute(
        "UPDATE cloud_commands SET created_at=created_at-?1",
        [ms],
    )?;
    Ok(())
}
fn step(operation: &str) -> Value {
    let mut request = pr_request();
    request["operation"] = json!(operation);
    if operation != "pr" {
        let fields = request.as_object_mut().unwrap();
        for name in ["base", "title", "body"] {
            fields.remove(name);
        }
    }
    if operation == "commit" {
        request["message"] = json!("Greet");
    }
    request
}

#[tokio::test]
async fn a_lost_answer_is_looked_up_under_its_key_and_never_sent_again() -> Result<()> {
    let (shared, fixture) = remote().await;
    let p = mac(&shared, &fixture).await?;
    for operation in ["commit", "push", "pr"] {
        shared.lock().lose = Some("answer");
        let answer = p
            .cloud
            .publish_step(&p.workspace, step(operation), &key())
            .await?;
        assert_eq!(answer["outcome"], "done", "{operation}: {answer}");
    }
    assert_eq!(posts(&fixture).len(), 3);
    assert_eq!(shared.lock().pulls, ["main"]);
    // Its row is in the chat before the answer.
    assert!(p.events.lock().iter().any(|e| e["type"] == "cloudEvent"
        && e["event"]["result"]["url"] == "https://github.com/org/repo/pull/7"));
    // The ledger has neither a title nor a description.
    let kept: String = p.store.conn.lock().query_row(
        "SELECT group_concat(request) FROM cloud_commands WHERE kind='publish'",
        [],
        |r| r.get(0),
    )?;
    assert!(!kept.contains("Greet") && !kept.contains("Why"), "{kept}");
    p.cloud.detach();
    Ok(())
}

#[tokio::test]
async fn a_request_that_never_arrived_is_over_only_when_it_cannot_arrive_any_more() -> Result<()> {
    let (shared, fixture) = remote().await;
    let p = mac(&shared, &fixture).await?;
    shared.lock().lose = Some("request");
    let running = {
        let (cloud, workspace) = (p.cloud.clone(), p.workspace.clone());
        tokio::spawn(async move { cloud.publish_step(&workspace, step("pr"), &key()).await })
    };
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(!running.is_finished(), "it can still arrive");
    // The app is started again meanwhile, on the same database: the target is known, and nothing else goes out.
    let check = p.cloud.publish_check(&p.workspace).await?;
    assert_eq!(check["waiting"], json!({"base":"main"}));
    shared.lock().broken = Some(500);
    assert!(
        p.cloud.publish_check(&p.workspace).await.is_err(),
        "nobody can say"
    );
    shared.lock().broken = None;
    later(&p.store, 91_000)?;
    assert_eq!(running.await??, json!({"outcome":"missing"}));
    let check = p.cloud.publish_check(&p.workspace).await?;
    assert!(check.get("waiting").is_none());
    assert_eq!(check["step"], "push");
    assert_eq!(posts(&fixture).len(), 1);
    p.cloud.detach();
    Ok(())
}

#[tokio::test]
async fn after_a_restart_the_target_of_the_first_request_is_the_only_one() -> Result<()> {
    let (shared, fixture) = remote().await;
    let p = mac(&shared, &fixture).await?;
    {
        let mut s = shared.lock();
        s.silent = true;
        s.lose = Some("answer");
        s.broken = Some(500);
    }
    let running = {
        let (cloud, workspace) = (p.cloud.clone(), p.workspace.clone());
        tokio::spawn(async move { cloud.publish_step(&workspace, step("pr"), &key()).await })
    };
    while shared.lock().pulls.is_empty() {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    // The app ends here. The next one has only the database.
    running.abort();
    p.cloud.detach();
    shared.lock().broken = None;
    let check = p.cloud.publish_check(&p.workspace).await?;
    assert!(check.get("waiting").is_none(), "the cloud has it");
    let events = check["events"].as_array().unwrap();
    assert_eq!(
        events.last().unwrap()["error"],
        json!({"code":"workspace_failed"})
    );
    let id = events[0]["commandId"].as_str().unwrap();
    let sent = step("pr");
    assert!(sent["expectedRevision"].is_string() && sent["expectedContentHash"].is_string());
    for wait in [false, true] {
        assert_eq!(
            p.cloud.publish_command(&p.workspace, id, wait).await?,
            json!({"status":"completed","createdAt":"2026-12-27T00:00:00.000Z","base":"main","title":"Greet","body":"Why","expectedRevision":sent["expectedRevision"],"expectedContentHash":sent["expectedContentHash"],"code":"workspace_failed"}),
            "with when it began, and the files it was sent for"
        );
    }
    p.cloud.detach();
    Ok(())
}

#[tokio::test]
async fn a_refusal_has_its_code_and_a_task_that_is_over_ends_the_wait() -> Result<()> {
    let (shared, fixture) = remote().await;
    let p = mac(&shared, &fixture).await?;
    for (status, code) in [
        (409, "workspace_busy"),
        (403, "repository_publish_forbidden"),
        (409, "repository_broker_unavailable"),
        (409, "execution_allocation_ending"),
        (409, "files_not_compared"),
    ] {
        shared.lock().refuse = Some((status, code));
        let answer = p
            .cloud
            .publish_step(&p.workspace, step("push"), &key())
            .await?;
        assert_eq!(answer, json!({"outcome":"refused","code":code}));
    }
    assert!(p
        .cloud
        .publish_check(&p.workspace)
        .await?
        .get("step")
        .is_none());
    // The command never gets a result, and then the machine is gone.
    let id = {
        let mut s = shared.lock();
        let id = s.take("other", &step("push"));
        s.commands[0]["status"] = json!("dispatched");
        id
    };
    // Before it has ended it runs, whatever the cloud calls that.
    for status in ["queued", "dispatched"] {
        shared.lock().commands[0]["status"] = json!(status);
        let command = p.cloud.publish_command(&p.workspace, &id, false).await?;
        assert_eq!(command["status"], "running", "{status}");
    }
    let waiting = {
        let (cloud, workspace) = (p.cloud.clone(), p.workspace.clone());
        tokio::spawn(async move { cloud.publish_command(&workspace, &id, true).await })
    };
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(!waiting.is_finished());
    shared.lock().task_status = "expired".into();
    shared.lock().event("status", json!({"status":"expired"}));
    p.cloud.publish_check(&p.workspace).await?;
    assert_eq!(waiting.await??, json!({"status":"lost"}));
    let ended = p.events.lock();
    let last = ended
        .iter()
        .rev()
        .find(|e| e["type"] == "cloudTask")
        .unwrap();
    assert_eq!(last["ended"], true);
    assert_eq!(last["sessionId"], p.session);
    assert_eq!(
        last["publish"]["branch"],
        format!("suneiro/task-{}", shared.lock().task)
    );
    drop(ended);
    p.cloud.detach();
    Ok(())
}

/// Today's server takes only the old name, the later one only the new name, and each refuses the other. The app
/// leaves the field out, so that neither has anything to refuse; and where none is offered it asks for nothing.
#[tokio::test]
async fn a_made_up_branch_name_reaches_no_server() -> Result<()> {
    for (accepts, offers) in [("phantom/task-", false), ("suneiro/task-", true)] {
        let task = uuid::Uuid::new_v4().to_string();
        let command = uuid::Uuid::new_v4().to_string();
        let own = format!("{accepts}{task}");
        let current = {
            let (own, task) = (own.clone(), task.clone());
            move || {
                let mut value = fixture_task(&task, "idle", 0);
                if offers {
                    value["publish"] = json!({"branch":own,"available":true});
                }
                value
            }
        };
        let (reply, id) = (current.clone(), command.clone());
        let fixture = server(move |r| {
            if r.path == "/v1/capabilities" {
                let mut caps = capabilities();
                caps["features"] = json!({"workspaceCommands":true,"gitPublish":true});
                caps["auth"]["capabilities"] =
                    json!(["tasks:read", "workspace:write", "git:publish"]);
                caps["repositories"][0]["permissions"] = json!(["read", "publish"]);
                return Reply::ok(caps);
            }
            if r.path == "/v1/tasks?limit=100" {
                return Reply::ok(json!({"tasks":[]}));
            }
            if r.method == "POST" && r.path.ends_with("/workspace") {
                // `null` is a wrong name, too.
                if r.body.get("branch").is_some_and(|b| *b != json!(own)) {
                    let mut refused = Reply::error(403);
                    refused.body = json!({"error":{"code":"branch_scope_mismatch"}});
                    return refused;
                }
                return Reply::ok(json!({"task":reply(),"commandId":id}));
            }
            if r.path.contains("/commands/") {
                return Reply::ok(json!({"command":{"id":id,"kind":"workspace","status":"completed","result":{"result":{"operation":"push","branch":own,"revision":"a".repeat(40)}}}}));
            }
            if r.path.contains("/events?after=") {
                return Reply::ok(json!({"events":[],"lastSeq":0,"hasMore":false}));
            }
            Reply::ok(snapshot(reply()))
        })
        .await;
        let (_dir, store, cloud, _, _) = setup(&fixture.endpoint);
        cloud.connect_key("tenant-secret").await?;
        let (workspace, _) = attach(&store, &cloud, Some(&task));
        store.cloud_snapshot(&workspace.id, &snapshot(current()))?;
        let answer = cloud
            .publish_step(&workspace.id, step("push"), &key())
            .await;
        if offers {
            assert_eq!(answer?["outcome"], "done");
            assert!(posts(&fixture)
                .iter()
                .all(|r| r.body.get("branch").is_none()));
        } else {
            assert!(answer.is_err());
            assert!(posts(&fixture).is_empty(), "nothing is asked for");
        }
        cloud.detach();
    }
    Ok(())
}
