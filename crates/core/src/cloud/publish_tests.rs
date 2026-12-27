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
    p.cloud
        .workspace_operation(&p.workspace, pr_request())
        .await?;
    for post in p.posts() {
        assert!(!post.raw_body.to_lowercase().contains("phantom"));
        assert!(post.body.get("branch").is_none());
    }
    for branch in [format!("phantom/task-{}", p.task), "main".into()] {
        let mut other = opened(&p.task);
        other["branch"] = json!(branch);
        *p.answer.lock() = json!({ "result": other });
        assert!(p
            .cloud
            .workspace_operation(&p.workspace, pr_request())
            .await
            .is_err());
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
            .workspace_operation(&p.workspace, pr_request())
            .await
            .is_err());
    }
    assert_eq!(p.posts().len(), sent);
    p.cloud.detach();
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
