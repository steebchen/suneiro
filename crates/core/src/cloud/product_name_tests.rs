//! The product is Suneiro Cloud: no text or branch that a customer sees has the name of the service behind it.
use super::*;

/// As `http.rs` wrote them until 0.12.1. Chats keep them, so everything that reads an error knows both forms.
const OLD_REFUSED: &str = "Suneiro Cloud needs an active plan; choose one to run cloud tasks (Phantom plan_required, HTTP 402); the command was not accepted.";
const NEW_REFUSED: &str = "Suneiro Cloud needs an active plan; choose one to run cloud tasks (Suneiro Cloud plan_required, HTTP 402); the command was not accepted.";

fn unnamed(text: &str) {
    for name in ["phantom", "ploy ", "boat"] {
        assert!(!text.to_lowercase().contains(name), "{text}");
    }
}

#[tokio::test]
async fn no_refusal_names_the_service_behind_suneiro_cloud() -> Result<()> {
    let answer = Arc::new(Mutex::new((500, "")));
    let next = answer.clone();
    let fixture = server(move |r| {
        if r.path == "/v1/capabilities" {
            return Reply::ok(capabilities());
        }
        let (status, code) = *next.lock();
        Reply {
            status,
            body: json!({"error":{"code":code,"message":"server text about Phantom"}}),
            drop: false,
        }
    })
    .await;
    let (_dir, _store, cloud, _, _) = setup(&fixture.endpoint);
    cloud.auth.connect_key("tenant-secret").await?;
    let codes = http::ADMISSION_REJECTIONS
        .iter()
        .map(|code| (429, *code, *code))
        .chain([
            (
                409,
                "execution_allocation_ending",
                "execution_allocation_ending",
            ),
            (
                410,
                "execution_allocation_expired",
                "execution_allocation_expired",
            ),
            (409, "workspace_busy", "workspace_busy"),
            (401, "unauthorized", "unauthorized"),
            (400, "unsupported_model", "unsupported_model"),
            // One that the app doesn't know.
            (409, "turn_active", "http_error"),
        ]);
    for (status, code, named) in codes {
        *answer.lock() = (status, code);
        let error = cloud.read("/v1/anything", None).await.unwrap_err();
        let text = error.to_string();
        unnamed(&text);
        // Support and the app's own matchers find the code and the status.
        assert!(text.contains("Suneiro Cloud"), "{text}");
        assert!(text.contains(&format!("{named}, HTTP {status})")), "{text}");
        let admission = http::ADMISSION_REJECTIONS.contains(&code);
        assert_eq!(
            http::definite_rejection(&error),
            admission || status != 429,
            "{text}"
        );
    }
    Ok(())
}

#[test]
fn a_definite_no_is_known_in_the_old_and_the_new_words() {
    let definite = |text: &str| http::definite_rejection(&anyhow::anyhow!(text.to_owned()));
    for text in [OLD_REFUSED, NEW_REFUSED] {
        assert!(definite(text), "{text}");
    }
    for code in http::ADMISSION_REJECTIONS {
        for name in ["Phantom", "Suneiro Cloud"] {
            let text = format!("No ({name} {code}, HTTP 429); the command was not accepted.");
            assert!(definite(&text), "{text}");
        }
    }
    for status in 400..=599 {
        // 408, 425 and 429 say nothing about the command, and neither does an error of the server.
        let expected = status < 500 && ![408, 425, 429].contains(&status);
        for text in [
            format!("Phantom http_error (HTTP {status}); command was not retried"),
            format!("Suneiro Cloud refused this (http_error, HTTP {status}); it was not retried."),
            format!("Phantom execution_allocation_ending (HTTP {status}); Ending. Command was not retried."),
            format!("Suneiro Cloud refused this (execution_allocation_ending, HTTP {status}); Ending. It was not retried."),
        ] {
            assert_eq!(definite(&text), expected, "{text}");
        }
    }
    assert!(!definite("The connection was lost"));
}

#[test]
fn the_limit_on_account_changes_is_known_in_the_old_and_the_new_words() {
    let limited = |text: String| http::account_changes_limited(&anyhow::anyhow!(text));
    for name in ["Phantom", "Suneiro Cloud"] {
        assert!(
            limited(format!(
                "Try again later ({name} account_changes_rate_limited, HTTP 429); the command was not accepted."
            )),
            "{name}"
        );
        assert!(!limited(format!(
            "Try again later ({name} daily_limit, HTTP 429)"
        )));
    }
    assert!(!limited("account_changes_rate_limited".into()));
}

#[tokio::test]
async fn a_key_is_refused_in_suneiros_name() -> Result<()> {
    let fixture = server(|_| Reply::error(403)).await;
    let (_dir, _store, cloud, _, _) = setup(&fixture.endpoint);
    let mut said = Vec::new();
    for key in ["", "tenant\nsecret", "tenant-secret"] {
        let error = cloud.auth.connect_key(key).await.unwrap_err().to_string();
        unnamed(&error);
        said.push(error);
    }
    assert_eq!(
        said,
        [
            "A tenant-scoped Suneiro Cloud key is required",
            "A tenant-scoped Suneiro Cloud key is required",
            "Suneiro Cloud rejected this key (HTTP 403)",
        ]
    );
    Ok(())
}

/// Imports one task that was started elsewhere, whose source is `source`, and returns what the list then has.
async fn imported(source: Value) -> Result<Workspace> {
    let task = uuid::Uuid::new_v4().to_string();
    let remote = task.clone();
    let fixture = server(move |r| {
        let mut task = fixture_task(&remote, "idle", 0);
        for (key, value) in source.as_object().unwrap() {
            task["source"][key] = value.clone();
        }
        match r.path.as_str() {
            "/v1/capabilities" => Reply::ok(capabilities()),
            "/v1/tasks?limit=100" => Reply::ok(json!({"tasks":[task]})),
            path if path == format!("/v1/tasks/{remote}") => Reply::ok(snapshot(task)),
            path if path.contains("/events?after=") => {
                Reply::ok(json!({"events":[],"lastSeq":0,"hasMore":false}))
            }
            _ => Reply::error(404),
        }
    })
    .await;
    let (dir, store, cloud, _, _) = setup(&fixture.endpoint);
    let path = dir.path().join("checkout");
    std::fs::create_dir(&path)?;
    crate::git::git(&path, &["init"]).await?;
    crate::git::git(
        &path,
        &["remote", "add", "origin", "https://github.com/org/repo.git"],
    )
    .await?;
    store.add_repo(&crate::Repo {
        id: "repo".into(),
        name: "Repo".into(),
        path: path.to_string_lossy().into(),
        default_branch: "trunk".into(),
    })?;
    cloud.connect_key("tenant-secret").await?;
    cloud.import_tasks().await?;
    let workspace = store.workspaces()?.remove(0);
    assert_eq!(
        store.cloud_link(&workspace.id)?.task_id.as_deref(),
        Some(task.as_str())
    );
    cloud.detach();
    Ok(workspace)
}

#[tokio::test]
async fn a_task_from_elsewhere_is_on_the_repositorys_own_branch() -> Result<()> {
    for (source, branch) in [
        (json!({}), "trunk"),
        (json!({"branch":"feature/login"}), "feature/login"),
        (json!({"branch":"--force"}), "trunk"),
        (json!({"branch":"a/../b"}), "trunk"),
        (json!({"branch":7}), "trunk"),
    ] {
        let workspace = imported(source.clone()).await?;
        assert_eq!(workspace.branch, branch, "{source}");
        assert_eq!(workspace.base_branch, "trunk");
        assert!(workspace.is_cloud());
    }
    Ok(())
}

#[test]
fn a_stored_cloud_task_loses_the_made_up_branch_and_nothing_else_does() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let store = Store::open(&dir.path().join("cloud.sqlite"))?;
    store.add_repo(&crate::Repo {
        id: "repo".into(),
        name: "app".into(),
        path: "/tmp/app".into(),
        default_branch: "trunk".into(),
    })?;
    let cloud = "phantom://w";
    let rows = [
        // Written by the app until 0.12.1 for a task that was started elsewhere.
        (cloud, "phantom/1a2b3c4d", "trunk"),
        (cloud, "phantom/1a2b3c4", "phantom/1a2b3c4"),
        (cloud, "phantom/1a2b3c4d5", "phantom/1a2b3c4d5"),
        (cloud, "phantom/1A2B3C4D", "phantom/1A2B3C4D"),
        (cloud, "phantom/opera-go", "phantom/opera-go"),
        (
            cloud,
            "feature/phantom/1a2b3c4d",
            "feature/phantom/1a2b3c4d",
        ),
        (cloud, "feature", "feature"),
        // A real branch on this Mac.
        ("/tmp/w", "phantom/1a2b3c4d", "phantom/1a2b3c4d"),
    ];
    for (i, (path, branch, _)) in rows.iter().enumerate() {
        store.add_workspace(&Workspace {
            id: format!("w{i}"),
            repo_id: "repo".into(),
            name: "Task".into(),
            branch: (*branch).into(),
            base_branch: "trunk".into(),
            path: (*path).into(),
            status: if i % 2 == 0 { "ready" } else { "archived" }.into(),
            created_at: 0,
            title: String::new(),
            archived_at: None,
            delete_at: None,
            unread: false,
        })?;
    }
    let all = store.all_workspaces()?;
    for (i, (_, stored, shown)) in rows.iter().enumerate() {
        let id = format!("w{i}");
        assert_eq!(store.workspace(&id)?.branch, *shown, "{stored}");
        let listed = all.iter().find(|w| w.id == id).unwrap();
        assert_eq!(listed.branch, *shown, "{stored}");
    }
    assert_eq!(
        store
            .workspaces()?
            .iter()
            .find(|w| w.id == "w0")
            .unwrap()
            .branch,
        "trunk"
    );
    let raw: String =
        store
            .conn
            .lock()
            .query_row("SELECT branch FROM workspaces WHERE id='w0'", [], |r| {
                r.get(0)
            })?;
    assert_eq!(raw, "phantom/1a2b3c4d", "the row itself stays");
    Ok(())
}

#[tokio::test]
async fn a_push_may_come_back_under_either_name_of_the_tasks_own_branch() -> Result<()> {
    let task = uuid::Uuid::new_v4().to_string();
    let remote = task.clone();
    let command = uuid::Uuid::new_v4().to_string();
    let cmd = command.clone();
    let pushed = Arc::new(Mutex::new(String::new()));
    let named = pushed.clone();
    let fixture = server(move |r| {
        if r.path == "/v1/capabilities" {
            let mut caps = capabilities();
            caps["features"] = json!({"workspaceCommands":true,"gitPublish":true});
            caps["auth"]["capabilities"] = json!(["tasks:read","git:publish"]);
            caps["repositories"][0]["permissions"] = json!(["read","publish"]);
            return Reply::ok(caps);
        }
        if r.path == "/v1/tasks?limit=100" {
            return Reply::ok(json!({"tasks":[]}));
        }
        if r.method == "POST" && r.path.ends_with("/workspace") {
            return Reply::ok(json!({"task":fixture_task(&remote,"idle",0),"commandId":cmd}));
        }
        if r.path.ends_with(&format!("/commands/{cmd}")) {
            return Reply::ok(json!({"command":{"id":cmd,"taskId":remote,"kind":"workspace","status":"completed","result":{"result":{"operation":"push","revision":"a".repeat(40),"branch":*named.lock()}}}}));
        }
        Reply::error(404)
    })
    .await;
    let (_dir, store, cloud, _, _) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-secret").await?;
    let (workspace, _) = attach(&store, &cloud, Some(&task));
    let request = json!({"operation":"push","expectedRevision":"a".repeat(40),"expectedContentHash":"c".repeat(64),"confirm":true});
    let other = uuid::Uuid::new_v4();
    for (branch, taken) in [
        (format!("phantom/task-{task}"), true),
        (format!("suneiro/task-{task}"), true),
        (format!("suneiro/task-{other}"), false),
        (format!("phantom/task-{other}"), false),
        ("main".into(), false),
        (String::new(), false),
    ] {
        *pushed.lock() = branch.clone();
        let result = cloud
            .workspace_operation(&workspace.id, request.clone())
            .await;
        assert_eq!(result.is_ok(), taken, "{branch}: {result:?}");
    }
    // Neither name can be what a pull request goes into, and no other branch can be chosen.
    let sent = fixture.requests.lock().len();
    for bad in [
        json!({"operation":"pr","title":"Change","base":format!("phantom/task-{task}")}),
        json!({"operation":"pr","title":"Change","base":format!("suneiro/task-{task}")}),
        json!({"operation":"push","branch":format!("suneiro/task-{other}")}),
        json!({"operation":"push","branch":"main"}),
    ] {
        let mut asked = request.clone();
        for (key, value) in bad.as_object().unwrap() {
            asked[key] = value.clone();
        }
        let error = cloud
            .workspace_operation(&workspace.id, asked)
            .await
            .unwrap_err();
        unnamed(&error.to_string());
    }
    let posted = fixture.requests.lock()[sent..]
        .iter()
        .filter(|r| r.method == "POST")
        .count();
    assert_eq!(posted, 0);
    cloud.detach();
    Ok(())
}

/// A push and a pull request, for which nobody chose a branch, against a cloud that takes only `<name>/task-<id>`.
async fn publish_where_the_cloud_takes_only(name: &str) -> Result<()> {
    let task = uuid::Uuid::new_v4().to_string();
    let own = format!("{name}/task-{task}");
    let (remote, branch) = (task.clone(), own.clone());
    let done = Arc::new(Mutex::new(HashMap::<String, Value>::new()));
    let commands = done.clone();
    let fixture = server(move |r| {
        if r.path == "/v1/capabilities" {
            let mut caps = capabilities();
            caps["features"] = json!({"workspaceCommands":true,"gitPublish":true});
            caps["auth"]["capabilities"] = json!(["tasks:read","git:publish"]);
            caps["repositories"][0]["permissions"] = json!(["read","publish"]);
            return Reply::ok(caps);
        }
        if r.path == "/v1/tasks?limit=100" {
            return Reply::ok(json!({"tasks":[]}));
        }
        if r.method == "POST" && r.path.ends_with("/workspace") {
            // `normalizePublishPayload` in the cloud's repositories.ts: also `null` is another name.
            if r.body.get("branch").is_some_and(|b| *b != json!(branch)) {
                return Reply {
                    status: 403,
                    body: json!({"error":{"code":"branch_scope_mismatch","message":"Publish only the generated task branch"}}),
                    drop: false,
                };
            }
            let id = uuid::Uuid::new_v4().to_string();
            let mut result = json!({"operation":r.body["operation"],"revision":r.body["expectedRevision"],"branch":branch});
            if r.body["operation"] == "pr" {
                result["url"] = json!("https://github.com/org/repo/pull/7");
                result["number"] = json!(7);
            }
            commands.lock().insert(id.clone(), json!({"command":{"id":id,"taskId":remote,"kind":"workspace","status":"completed","result":{"result":result}}}));
            return Reply::ok(json!({"task":fixture_task(&remote,"idle",0),"commandId":id}));
        }
        let id = r.path.rsplit('/').next().unwrap_or_default();
        match commands.lock().get(id) {
            Some(command) => Reply::ok(command.clone()),
            None => Reply::error(404),
        }
    })
    .await;
    let (_dir, store, cloud, _, _) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-secret").await?;
    let (workspace, _) = attach(&store, &cloud, Some(&task));
    let bound = json!({"expectedRevision":"a".repeat(40),"expectedContentHash":"c".repeat(64),"confirm":true});
    let with = |more: Value| {
        let mut request = bound.clone();
        for (key, value) in more.as_object().unwrap() {
            request[key] = value.clone();
        }
        request
    };
    for request in [
        json!({"operation":"push"}),
        // The same again, and as a caller that says it has none.
        json!({"operation":"push"}),
        json!({"operation":"push","branch":null}),
        json!({"operation":"pr","title":"Change","base":"main"}),
    ] {
        let result = cloud
            .workspace_operation(&workspace.id, with(request.clone()))
            .await
            .with_context(|| format!("{name}: {request}"))?;
        assert_eq!(result["branch"], json!(own), "{name}: {request}");
    }
    for r in fixture.requests.lock().iter() {
        assert!(r.body.get("branch").is_none(), "{name}: {}", r.raw_body);
    }
    // The fixture is as strict as the cloud: the other name is refused there.
    let other = if name == "phantom" { "suneiro" } else { "phantom" };
    let refused = cloud
        .workspace_operation(
            &workspace.id,
            with(json!({"operation":"push","branch":format!("{other}/task-{task}")})),
        )
        .await
        .unwrap_err();
    assert_eq!(refused.to_string(), "Suneiro Cloud refused this (http_error, HTTP 403); it was not retried.");
    cloud.detach();
    Ok(())
}

/// As Phantom's `main`.
#[tokio::test]
async fn a_push_and_a_pull_request_where_the_cloud_takes_only_the_old_name() -> Result<()> {
    publish_where_the_cloud_takes_only("phantom").await
}
/// As from steebchen/phantom#138.
#[tokio::test]
async fn a_push_and_a_pull_request_where_the_cloud_takes_only_the_new_name() -> Result<()> {
    publish_where_the_cloud_takes_only("suneiro").await
}
