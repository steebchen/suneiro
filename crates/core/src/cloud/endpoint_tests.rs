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
    })
}
fn listed(store: &Store) -> Result<Vec<String>> {
    let ids: Vec<String> = store.workspaces()?.into_iter().map(|w| w.id).collect();
    let all: Vec<String> = store.all_workspaces()?.into_iter().map(|w| w.id).collect();
    assert_eq!(ids.len(), all.len());
    Ok(ids)
}
/// What v0.12.0 leaves behind: a staging session and a cached staging chat.
fn staging_install(saved_config: bool) -> Result<(tempfile::TempDir, Arc<Store>, Arc<Vault>)> {
    let dir = tempfile::tempdir()?;
    let store = Arc::new(Store::open(&dir.path().join("cloud.sqlite"))?);
    let vault = Arc::new(Vault::default());
    let staging = serde_json::to_string(&CloudConfig {
        endpoint: STAGING_CLOUD_ENDPOINT.into(),
    })?;
    let key = namespace(STAGING_CLOUD_ENDPOINT);
    vault.save(
        &key,
        &json!({"access":"staging-access","refresh":"staging-refresh","expires":u64::MAX,"subject":"staging-user"}).to_string(),
    )?;
    store.set_setting("cloud_default_endpoint", DEFAULT_CLOUD_ENDPOINT)?;
    store.set_setting("cloud_config", &staging)?;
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

#[tokio::test]
async fn a_staging_user_is_signed_out_once_and_starts_clean_on_production() -> Result<()> {
    for saved_config in [false, true] {
        let (_dir, store, vault) = staging_install(saved_config)?;
        let (cloud, events) = open(&store, &vault)?;
        let account = cloud.account();
        assert_eq!(account.endpoint, "https://api.cloud.suneiro.com");
        assert!(!account.connected && account.subject.is_none() && account.error.is_none());
        assert!(account.notice.is_some_and(|n| n.contains("signed out")));
        assert!(
            vault.values.lock().is_empty(),
            "the staging session is gone"
        );
        // Old cloud chats and their questions are not listed; local work is.
        assert_eq!(listed(&store)?, ["local"]);
        assert!(store.inbox()?.is_empty());
        assert!(cloud.connect("session").await.is_err());
        assert!(events.lock().is_empty());
        // The cache itself is kept, and nothing repeats on the next start.
        assert_eq!(store.cloud_link("workspace")?.workspace_id, "workspace");
        drop(cloud);
        let reads = vault.reads.load(Ordering::SeqCst);
        let (cloud, _) = open(&store, &vault)?;
        assert!(
            cloud.account().notice.is_some(),
            "explained until signed in"
        );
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
    }
    Ok(())
}

#[test]
fn a_new_install_and_a_signed_out_one_get_no_notice() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let store = Arc::new(Store::open(&dir.path().join("new.sqlite"))?);
    let vault = Arc::new(Vault::default());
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
