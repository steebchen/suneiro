//! Staging and production never share a session, a task list or a cached chat.
use super::*;

fn namespace(endpoint: &str) -> String {
    auth::digest(&format!("ploy-auth\n{endpoint}"))
}
fn local_workspace(store: &Store) -> Result<()> {
    store.add_workspace(&Workspace {
        id: "local".into(),
        repo_id: "repo".into(),
        name: "Local".into(),
        branch: "main".into(),
        base_branch: "main".into(),
        path: "/nonexistent/local".into(),
        status: "ready".into(),
        created_at: 1,
        title: String::new(),
        archived_at: None,
        unread: false,
    })?;
    store.add_session(&Session {
        id: "local-chat".into(),
        workspace_id: "local".into(),
        agent_id: "claude".into(),
        acp_session_id: Some("claude-session".into()),
        title: "Fix the login".into(),
        created_at: 1,
        model: None,
        effort: None,
        parent_session_id: None,
    })?;
    store.append_event(
        "local-chat",
        json!({"type":"userMessage","sessionId":"local-chat","text":"Fix the login"}),
    );
    Ok(())
}
/// The repository, the chat and its message, as stored.
fn local_work(store: &Store) -> Result<Value> {
    // Events are stored in the background, about 50 ms after they were appended.
    let mut events = store.events("local-chat")?;
    for _ in 0..500 {
        if !events.is_empty() {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
        events = store.events("local-chat")?;
    }
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["text"], "Fix the login");
    Ok(json!({
        "repos": store.repos()?,
        "workspace": store.workspace("local")?,
        "sessions": store.sessions("local")?,
        "events": events,
    }))
}
/// One text for everybody who used an account on staging: true with and without
/// a production account, and whether or not they were still signed in.
fn assert_moved(cloud: &Cloud) {
    let account = cloud.account();
    assert_eq!(account.endpoint, "https://api.cloud.suneiro.com");
    assert!(!account.connected && account.subject.is_none() && account.error.is_none());
    let notice = account.notice.expect("explains the move");
    assert!(
        notice.contains("Sign in with your app.suneiro.com account, or create one."),
        "{notice}"
    );
    assert!(!notice.contains("you were signed out"), "{notice}");
}
fn listed(store: &Store) -> Result<Vec<String>> {
    let ids: Vec<String> = store.workspaces()?.into_iter().map(|w| w.id).collect();
    let all: Vec<String> = store.all_workspaces()?.into_iter().map(|w| w.id).collect();
    assert_eq!(ids.len(), all.len());
    Ok(ids)
}
/// What v0.12.0 leaves behind on staging: a session and a cached chat.
fn staging_install(saved_config: bool) -> Result<(tempfile::TempDir, Arc<Store>, Arc<Vault>)> {
    old_install(STAGING_CLOUD_ENDPOINT, saved_config)
}
/// What v0.12.0 leaves behind on `endpoint`: a session and a cached chat, next to local work.
fn old_install(
    endpoint: &str,
    saved_config: bool,
) -> Result<(tempfile::TempDir, Arc<Store>, Arc<Vault>)> {
    let dir = tempfile::tempdir()?;
    let store = Arc::new(Store::open(&dir.path().join("cloud.sqlite"))?);
    let vault = Arc::new(Vault::default());
    let config = serde_json::to_string(&CloudConfig {
        endpoint: endpoint.into(),
    })?;
    let key = namespace(endpoint);
    vault.save(
        &key,
        &json!({"access":"staging-access","refresh":"staging-refresh","expires":u64::MAX,"subject":"staging-user"}).to_string(),
    )?;
    store.set_setting("cloud_default_endpoint", DEFAULT_CLOUD_ENDPOINT)?;
    store.set_setting("cloud_config", &config)?;
    store.set_setting("cloud_auth_namespace", &key)?;
    let (cloud, _) = open(&store, &vault)?;
    let task = uuid::Uuid::new_v4().to_string();
    attach(&store, &cloud, Some(&task));
    local_workspace(&store)?;
    drop(cloud);
    // Tables and settings this version added did not exist there.
    let conn = store.conn.lock();
    conn.execute("DELETE FROM cloud_accounts", [])?;
    conn.execute(
        "DELETE FROM settings WHERE key IN ('cloud_default_endpoint','cloud_endpoint')",
        [],
    )?;
    if !saved_config {
        conn.execute("DELETE FROM settings WHERE key='cloud_config'", [])?;
    }
    conn.execute("INSERT INTO supervision_inbox(id,session_id,workspace_id,repo_id,kind,message,created_at,resolved) VALUES('q','session','workspace','repo','question','Old staging question',0,0)", [])?;
    drop(conn);
    Ok((dir, store, vault))
}
/// What v0.12.0 leaves behind without a session or a Cloud chat.
fn account_marker(value: &str) -> Result<(tempfile::TempDir, Arc<Store>, Arc<Vault>)> {
    let dir = tempfile::tempdir()?;
    let store = Arc::new(Store::open(&dir.path().join("cloud.sqlite"))?);
    store.set_setting("cloud_auth_namespace", value)?;
    Ok((dir, store, Arc::new(Vault::default())))
}

/// v0.12.0 marks the endpoint before the password is checked, so staging's
/// "Wrong email or password." leaves the marker of an account that never signed in.
#[test]
fn a_production_account_refused_by_staging_is_asked_to_sign_in() -> Result<()> {
    let (_dir, store, vault) = account_marker(&namespace(STAGING_CLOUD_ENDPOINT))?;
    for _ in 0..2 {
        let (cloud, _) = open(&store, &vault)?;
        assert_moved(&cloud);
    }
    assert_eq!(vault.reads.load(Ordering::SeqCst), 0);
    Ok(())
}

/// Signing out of staging leaves an empty marker; that password fails on production.
#[test]
fn someone_signed_out_of_staging_reads_that_accounts_moved() -> Result<()> {
    let (_dir, store, vault) = account_marker("")?;
    for _ in 0..2 {
        let (cloud, _) = open(&store, &vault)?;
        assert_moved(&cloud);
    }
    assert_eq!(vault.reads.load(Ordering::SeqCst), 0);
    Ok(())
}

#[tokio::test]
async fn a_staging_user_is_signed_out_once_and_starts_clean_on_production() -> Result<()> {
    for saved_config in [false, true] {
        let (_dir, store, vault) = staging_install(saved_config)?;
        let local = local_work(&store)?;
        let (cloud, events) = open(&store, &vault)?;
        assert_moved(&cloud);
        assert!(
            vault.values.lock().is_empty(),
            "the staging session is gone"
        );
        // Old cloud chats and their questions are not listed; local work is.
        assert_eq!(listed(&store)?, ["local"]);
        assert!(store.inbox()?.is_empty());
        assert!(cloud.connect("session").await.is_err());
        assert!(events.lock().is_empty());
        assert_eq!(local_work(&store)?, local, "local work is untouched");
        // The cache itself is kept, and nothing repeats on the next start.
        assert_eq!(store.cloud_link("workspace")?.workspace_id, "workspace");
        drop(cloud);
        let reads = vault.reads.load(Ordering::SeqCst);
        let (cloud, _) = open(&store, &vault)?;
        assert_moved(&cloud);
        assert_eq!(vault.reads.load(Ordering::SeqCst), reads);

        // Choosing staging on purpose afterwards sticks, and shows its chats again.
        cloud.save_config(&CloudConfig {
            endpoint: STAGING_CLOUD_ENDPOINT.into(),
        })?;
        assert!(cloud.account().notice.is_none());
        assert_eq!(
            listed(&store)?,
            ["local"],
            "unknown until that account signs in"
        );
        drop(cloud);
        let key = namespace(STAGING_CLOUD_ENDPOINT);
        vault.save(
            &key,
            &json!({"access":"a","refresh":"r","expires":u64::MAX,"subject":"staging-user"})
                .to_string(),
        )?;
        store.set_setting("cloud_auth_namespace", &key)?;
        let (cloud, _) = open(&store, &vault)?;
        assert_eq!(cloud.config().endpoint, STAGING_CLOUD_ENDPOINT);
        assert!(cloud.account().connected);
        assert_eq!(listed(&store)?, ["local", "workspace"]);
        assert_eq!(store.inbox()?.len(), 1);
        assert_eq!(local_work(&store)?, local);
    }
    Ok(())
}

#[test]
fn an_own_address_keeps_its_session_and_chats() -> Result<()> {
    let own = "https://phantom.example.com";
    let (_dir, store, vault) = old_install(own, true)?;
    let session = vault.values.lock().clone();
    for _ in 0..2 {
        let (cloud, events) = open(&store, &vault)?;
        let account = cloud.account();
        assert_eq!(account.endpoint, own);
        assert!(account.connected && account.notice.is_none());
        assert_eq!(account.subject.as_deref(), Some("staging-user"));
        assert_eq!(listed(&store)?, ["local", "workspace"]);
        assert_eq!(store.sessions("workspace")?.len(), 1);
        assert!(events.lock().is_empty());
    }
    assert_eq!(*vault.values.lock(), session);
    Ok(())
}

#[test]
fn a_new_install_gets_no_notice_and_no_credential_store_access() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let store = Arc::new(Store::open(&dir.path().join("new.sqlite"))?);
    let vault = Arc::new(Vault::default());
    let (cloud, _) = open(&store, &vault)?;
    assert!(cloud.account().notice.is_none());
    drop(cloud);
    let (cloud, _) = open(&store, &vault)?;
    assert!(cloud.account().notice.is_none());
    assert_eq!(vault.reads.load(Ordering::SeqCst), 0);
    Ok(())
}

#[tokio::test]
async fn switching_deployments_never_mixes_tasks_or_sessions() -> Result<()> {
    let empty = |r: &Request| {
        if r.path == "/v1/capabilities" {
            Reply::ok(capabilities())
        } else if r.path == "/v1/tasks?limit=100" {
            Reply::ok(json!({"tasks":[]}))
        } else {
            Reply::error(404)
        }
    };
    let (first, second) = (server(empty).await, server(empty).await);
    let (_dir, store, cloud, vault, events) = setup(&first.endpoint);
    cloud.connect_key("first-secret").await?;
    let task = uuid::Uuid::new_v4().to_string();
    attach(&store, &cloud, Some(&task));
    local_workspace(&store)?;
    assert_eq!(listed(&store)?, ["local", "workspace"]);
    // Signing out keeps this deployment's cached chats readable, as before.
    cloud.sign_out()?;
    assert_eq!(listed(&store)?, ["local", "workspace"]);

    cloud.save_config(&CloudConfig {
        endpoint: second.endpoint.clone(),
    })?;
    assert_eq!(listed(&store)?, ["local"]);
    assert!(events.lock().iter().any(|e| e["type"] == "workspaceStatus"
        && e["workspaceId"] == "workspace"
        && e["status"] == "archived"));
    assert_eq!(store.workspace("workspace")?.status, "ready");
    cloud.connect_key("second-secret").await?;
    assert_eq!(
        listed(&store)?,
        ["local"],
        "same tenant and key names, other deployment"
    );
    assert!(cloud.connect("session").await.is_err());
    for request in second.requests.lock().iter() {
        assert!(!request.path.contains(&task));
        assert_eq!(request.headers["authorization"], "Bearer second-secret");
    }
    assert!(vault
        .values
        .lock()
        .contains_key(&namespace(&second.endpoint)));

    events.lock().clear();
    cloud.save_config(&CloudConfig {
        endpoint: first.endpoint.clone(),
    })?;
    assert_eq!(listed(&store)?, ["local", "workspace"]);
    let seen: Vec<_> = events.lock().iter().map(|e| e["type"].clone()).collect();
    assert!(seen.contains(&json!("workspaceAdded")) && seen.contains(&json!("sessionAdded")));
    Ok(())
}
