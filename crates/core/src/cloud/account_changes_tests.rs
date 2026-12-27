//! 429 `account_changes_rate_limited`: too many repositories added or connections changed.
use super::*;

const URL: &str = "https://github.com/org/repo";

/// What the app gets for `time`, such as "in 3 minutes".
fn refusal(time: &str) -> String {
    format!("You've added repositories or changed connections too often. Try again {time} (Suneiro Cloud account_changes_rate_limited, HTTP 429); the command was not accepted.")
}

/// A signed-in owner whose account changes are refused with these `error.details`;
/// `Value::Null` lets them through.
async fn limited() -> Result<(Server, Fixture, Arc<Mutex<Value>>)> {
    let details = Arc::new(Mutex::new(Value::Null));
    let origin = Arc::new(Mutex::new(String::new()));
    let (refuse, broker) = (details.clone(), origin.clone());
    let fixture = server(move |r| {
        if r.path == "/v1/capabilities" {
            let mut caps = capabilities();
            caps["features"] = json!({"publicRepositories":true,"repositoryConnections":true,"providerConnections":true});
            caps["auth"]["nativeOwner"] = json!(true);
            caps["auth"]["capabilities"] = json!(["tasks:read", "repositories:write"]);
            caps["repositoryAccess"] = json!({"publicRegistration":true,"connect":{"available":true,"origin":broker.lock().clone()}});
            return Reply::ok(caps);
        }
        if r.method != "POST" {
            return Reply::error(404);
        }
        let details = refuse.lock().clone();
        if !details.is_null() {
            return Reply {
                status: 429,
                body: json!({"error":{"code":"account_changes_rate_limited","message":"server text is not shown","details":details}}),
                drop: false,
            };
        }
        let id = uuid::Uuid::new_v4();
        let ticket = base64::Engine::encode(
            &base64::engine::general_purpose::URL_SAFE_NO_PAD,
            [5u8; 32],
        );
        Reply::ok(json!({"consentId":id,"consentUrl":format!("{}/repository-broker/consent/{id}?ticket={ticket}", broker.lock()),"expiresAt":crate::store::now()+300_000}))
    })
    .await;
    *origin.lock() = fixture.endpoint.clone();
    let (dir, store, cloud, _, _) = setup(&fixture.endpoint);
    let vault = Arc::new(Vault::default());
    let namespace = auth::digest(&format!("ploy-auth\n{}", cloud.config().endpoint));
    drop(cloud);
    vault.save(&namespace, &json!({"access":"native-access","refresh":"native-refresh","expires":u64::MAX,"subject":"native-owner"}).to_string())?;
    let (cloud, events) = open(&store, &vault)?;
    Ok((fixture, (dir, store, cloud, vault, events), details))
}

#[tokio::test]
async fn the_limit_on_account_changes_says_when_to_try_again() -> Result<()> {
    let (_server, (_dir, _store, cloud, _, _), details) = limited().await?;
    for (sent, time) in [
        (json!({"retryAfterSeconds":0}), "in 1 minute"),
        (json!({"retryAfterSeconds":1}), "in 1 minute"),
        (json!({"retryAfterSeconds":60}), "in 1 minute"),
        (json!({"retryAfterSeconds":61}), "in 2 minutes"),
        (json!({"retryAfterSeconds":3600}), "in 60 minutes"),
        (json!({}), "later"),
        (json!("soon"), "later"),
        (json!({"retryAfterSeconds":null}), "later"),
        (json!({"retryAfterSeconds":"90 <b>"}), "later"),
        (json!({"retryAfterSeconds":-90}), "later"),
        (json!({"retryAfterSeconds":90.5}), "later"),
        (json!({"retryAfterSeconds":[90]}), "later"),
        (json!({"retryAfterSeconds":86_401}), "later"),
        (json!({"retryAfterSeconds":u64::MAX}), "later"),
    ] {
        *details.lock() = sent.clone();
        let error = cloud.register_public_repository(URL).await.unwrap_err();
        // As the Tauri layer reports it.
        assert_eq!(format!("{error:#}"), refusal(time), "{sent}");
    }
    cloud.detach();
    Ok(())
}

#[tokio::test]
async fn every_account_change_reports_the_limit_without_calling_it_unconfirmed() -> Result<()> {
    let (_server, (_dir, _store, cloud, _, _), details) = limited().await?;
    *details.lock() = json!({"retryAfterSeconds":150});
    let read = || vec!["read".to_owned()];
    for error in [
        cloud.register_public_repository(URL).await.unwrap_err(),
        cloud
            .begin_repository_connection(read(), None)
            .await
            .unwrap_err(),
        cloud
            .connect_provider("claude", "anthropic", "provider-key")
            .await
            .unwrap_err(),
    ] {
        assert_eq!(format!("{error:#}"), refusal("in 3 minutes"));
    }
    // The server did nothing, so no consent is left to check.
    assert!(cloud.pending_repository_connection()?.is_null());

    // A consent from before the refusal is still the one to check.
    *details.lock() = Value::Null;
    let started = cloud.begin_repository_connection(read(), None).await?;
    *details.lock() = json!({"retryAfterSeconds":150});
    assert!(cloud
        .begin_repository_connection(read(), None)
        .await
        .is_err());
    let kept = cloud.pending_repository_connection()?;
    assert_eq!(kept["status"], "pending");
    assert_eq!(kept["consentId"], started["consentId"]);
    cloud.detach();
    Ok(())
}
