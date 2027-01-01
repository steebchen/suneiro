//! The browser sign-in. A plain request to the port plays the browser.
use super::*;
use reqwest::Url;
use tokio::net::TcpStream;

const TOKEN: &str = "/v1/desktop-auth/token";
const REVOKE: &str = "/_ploy/auth/token/revoke";

fn metadata(desktop: Value) -> Value {
    json!({"schemaVersion":1,"authentication":{"mode":"bearer","ployAuth":{"path":"/_ploy/auth","signup":true},"desktop":desktop}})
}
fn desktop() -> Value {
    json!({"clientId":"suneiro-desktop","authorizePath":"/v1/desktop-auth/authorize","tokenPath":TOKEN})
}
fn login() -> Value {
    json!({"accessToken": access_token("browser-access", 3600), "refreshToken": "browser-refresh", "subject": "user-1", "email": "ada@example.com"})
}
/// A deployment with the browser sign-in; `token` answers the exchange.
async fn deployment(token: impl Fn(&Request) -> Reply + Send + Sync + 'static) -> Server {
    server(move |r| match r.path.as_str() {
        "/.well-known/phantom" => {
            assert!(!r.headers.contains_key("authorization"));
            Reply::ok(metadata(desktop()))
        }
        TOKEN => token(r),
        REVOKE => Reply::ok(json!({"success": true})),
        "/v1/capabilities" => Reply::ok(capabilities()),
        "/v1/tasks?limit=100" => Reply::ok(json!({"tasks": []})),
        _ => Reply::error(404),
    })
    .await
}
fn asked(fixture: &Server, path: &str) -> usize {
    let requests = fixture.requests.lock();
    requests.iter().filter(|r| r.path == path).count()
}
fn query(url: &str) -> HashMap<String, String> {
    Url::parse(url)
        .unwrap()
        .query_pairs()
        .into_owned()
        .collect()
}
fn host(url: &str) -> String {
    let redirect = Url::parse(&query(url)["redirect_uri"]).unwrap();
    assert_eq!(redirect.path(), "/callback");
    format!("127.0.0.1:{}", redirect.port().unwrap())
}
async fn knock(host: &str, request: &str) -> String {
    let Ok(mut stream) = TcpStream::connect(host).await else {
        return "closed".into();
    };
    let _ = stream.write_all(request.as_bytes()).await;
    let mut reply = String::new();
    let _ = stream.read_to_string(&mut reply).await;
    reply
}
fn get(host: &str, target: &str) -> String {
    format!("GET {target} HTTP/1.1\r\nHost: {host}\r\n\r\n")
}
/// Connect while this sign-in owns the port. A fresh connect after it ends can
/// reach an unrelated listener that the OS assigned the same ephemeral port.
struct LateBrowser(TcpStream, String);
impl LateBrowser {
    async fn connect(url: &str) -> Result<Self> {
        let host = host(url);
        let state = &query(url)["state"];
        let request = get(&host, &format!("/callback?code=late&state={state}"));
        Ok(Self(TcpStream::connect(host).await?, request))
    }

    async fn assert_closed(mut self) -> Result<()> {
        let result = tokio::time::timeout(Duration::from_secs(2), async {
            self.0.write_all(self.1.as_bytes()).await?;
            self.0.read(&mut [0u8; 1]).await
        })
        .await
        .context("late callback was left open")?;
        match result {
            Ok(0) => Ok(()), // EOF after accept
            Ok(_) => bail!("the old sign-in answered a late callback"),
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::ConnectionReset
                        | std::io::ErrorKind::BrokenPipe
                        | std::io::ErrorKind::ConnectionAborted
                ) =>
            {
                Ok(())
            }
            Err(e) => Err(e.into()),
        }
    }
}

#[tokio::test]
async fn a_reused_port_cannot_answer_for_the_cancelled_sign_in() -> Result<()> {
    let bind = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let address = bind.local_addr()?;
    let url = format!("http://{address}/?redirect_uri=http://{address}/callback&state=test");
    let late = LateBrowser::connect(&url).await?;
    drop(bind);
    // Force the old probe's race: the address is listening again, but the
    // original connection must still be closed. No code goes to the new owner.
    let other = tokio::net::TcpListener::bind(address).await?;
    late.assert_closed().await?;
    drop(other);
    Ok(())
}

/// What the browser brings back.
async fn answer(url: &str, with: &str) -> String {
    let (host, state) = (host(url), query(url)["state"].clone());
    knock(
        &host,
        &get(&host, &format!("/callback?{with}&state={state}")),
    )
    .await
}
fn finishing(
    cloud: &Arc<Cloud>,
    page: &SignInPage,
) -> tokio::task::JoinHandle<Result<CloudAccount>> {
    let (cloud, id) = (cloud.clone(), page.id.clone());
    tokio::spawn(async move { cloud.finish_sign_in(&id).await })
}
async fn until(what: &str, done: impl Fn() -> bool) {
    for _ in 0..200 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("{what} never came");
}
fn error(result: Result<CloudAccount>) -> String {
    format!("{:#}", result.map(|_| ()).unwrap_err())
}

#[tokio::test]
async fn the_browser_brings_the_login_back_and_the_port_closes() -> Result<()> {
    let fixture = deployment(|_| Reply::ok(login())).await;
    let (_dir, store, cloud, vault, _) = setup(&fixture.endpoint);
    let page = cloud.begin_sign_in(false).await?;
    let late_browser = LateBrowser::connect(&page.url).await?;
    assert!(page
        .url
        .starts_with(&format!("{}/v1/desktop-auth/authorize?", fixture.endpoint)));
    let sent = query(&page.url);
    let mut names: Vec<_> = sent.keys().map(String::as_str).collect();
    names.sort_unstable();
    assert_eq!(
        names,
        [
            "client_id",
            "code_challenge",
            "code_challenge_method",
            "redirect_uri",
            "response_type",
            "state"
        ]
    );
    assert_eq!(
        [
            &sent["client_id"],
            &sent["response_type"],
            &sent["code_challenge_method"]
        ],
        ["suneiro-desktop", "code", "S256"]
    );
    let waiting = finishing(&cloud, &page);
    let reply = answer(&page.url, "code=the-code").await;
    assert!(reply.starts_with("HTTP/1.1 200 OK"), "{reply}");
    assert!(reply.contains("Return to Suneiro to finish signing in. You can close this tab."));
    for header in [
        "Cache-Control: no-store",
        "Referrer-Policy: no-referrer",
        "Content-Security-Policy: default-src 'none'",
    ] {
        assert!(reply.contains(header), "{header}");
    }
    assert!(!reply.contains("the-code") && !reply.contains(&sent["state"]));
    let account = waiting.await??;
    assert!(account.connected);
    assert_eq!(account.subject.as_deref(), Some("ada@example.com"));
    let exchange = {
        let requests = fixture.requests.lock();
        let mut exchanges = requests.iter().filter(|r| r.path == TOKEN);
        let first = exchanges.next().unwrap().clone();
        assert!(exchanges.next().is_none());
        first
    };
    assert_eq!(exchange.method, "POST");
    assert!(!exchange.headers.contains_key("origin"));
    let verifier = exchange.body["code_verifier"].as_str().unwrap();
    assert_eq!(auth::digest(verifier), sent["code_challenge"]);
    assert_eq!(
        exchange.body,
        json!({"grant_type":"authorization_code","client_id":"suneiro-desktop","redirect_uri":sent["redirect_uri"],"code":"the-code","code_verifier":verifier})
    );
    late_browser.assert_closed().await?;
    let kept = vault.values.lock().values().next().unwrap().clone();
    let kept: Value = serde_json::from_str(&kept)?;
    assert_eq!(
        [&kept["subject"], &kept["refresh"], &kept["email"]],
        ["user-1", "browser-refresh", "ada@example.com"]
    );
    let settings: String =
        store
            .conn
            .lock()
            .query_row("SELECT group_concat(value) FROM settings", [], |r| r.get(0))?;
    for secret in [
        "the-code",
        verifier,
        &sent["state"],
        "browser-refresh",
        "browser-access",
    ] {
        assert!(!settings.contains(secret), "{secret}");
    }
    cloud.sign_out()?;
    assert!(vault.values.lock().is_empty());
    until("the revoke", || asked(&fixture, REVOKE) == 1).await;
    Ok(())
}

#[tokio::test]
async fn a_new_account_starts_on_the_sign_up_page() -> Result<()> {
    let fixture = deployment(|_| Reply::error(500)).await;
    let (_dir, _store, cloud, ..) = setup(&fixture.endpoint);
    assert_eq!(
        query(&cloud.begin_sign_in(true).await?.url)["screen"],
        "sign-up"
    );
    Ok(())
}

#[tokio::test]
async fn nothing_but_the_right_answer_ends_the_wait() -> Result<()> {
    let fixture = deployment(|_| Reply::ok(login())).await;
    let (_dir, _store, cloud, ..) = setup(&fixture.endpoint);
    let page = cloud.begin_sign_in(false).await?;
    let waiting = finishing(&cloud, &page);
    let (host, state) = (host(&page.url), query(&page.url)["state"].clone());
    // Opened ahead, as browsers do, and never used.
    let _idle = TcpStream::connect(&host).await?;
    let right = format!("/callback?code=x&state={state}");
    let endless = format!(
        "GET {right} HTTP/1.1\r\nHost: {host}\r\nX: {}",
        "x".repeat(20_000)
    );
    for (request, status) in [
        (get(&host, "/favicon.ico"), "404"),
        (get(&host, &format!("/other?code=x&state={state}")), "404"),
        (get(&host, "/callback?code=x&state=wrong"), "400"),
        (get(&host, "/callback?code=x"), "400"),
        (get(&host, &format!("{right}&state={state}")), "400"),
        (get(&host, &format!("/callback?state={state}")), "400"),
        (
            get(
                &host,
                &format!("/callback?code={}&state={state}", "c".repeat(8193)),
            ),
            "400",
        ),
        (get(&host, &format!("{right}&code=y")), "400"),
        (get(&host, &format!("{right}&error=a&error=b")), "400"),
        (get("evil.example", &right), "400"),
        (get(&host, &right).replace("GET", "POST"), "400"),
        (endless, "400"),
    ] {
        let reply = knock(&host, &request).await;
        // The end of an endless request may be a reset connection.
        assert!(
            reply.starts_with(&format!("HTTP/1.1 {status} "))
                || (request.len() > 9000 && reply.is_empty()),
            "{}: {reply}",
            request.lines().next().unwrap()
        );
        assert!(!waiting.is_finished());
    }
    assert_eq!(asked(&fixture, TOKEN), 0);
    // As long as a code may get, with the cookies of other programs on this address.
    let code = "c".repeat(8192);
    let long = get(&host, &format!("/callback?code={code}&state={state}")).replace(
        "\r\n\r\n",
        &format!("\r\nCookie: {}\r\n\r\n", "x".repeat(6000)),
    );
    assert!(knock(&host, &long).await.starts_with("HTTP/1.1 200 OK"));
    assert!(waiting.await??.connected);
    let requests = fixture.requests.lock();
    let exchange = requests.iter().find(|r| r.path == TOKEN).unwrap();
    assert_eq!(exchange.body["code"], code);
    Ok(())
}

#[tokio::test]
async fn two_right_answers_make_one_exchange() -> Result<()> {
    let fixture = deployment(|_| Reply::ok(login())).await;
    let (_dir, _store, cloud, ..) = setup(&fixture.endpoint);
    let page = cloud.begin_sign_in(false).await?;
    let waiting = finishing(&cloud, &page);
    tokio::join!(answer(&page.url, "code=one"), answer(&page.url, "code=two"));
    assert!(waiting.await??.connected);
    assert_eq!(asked(&fixture, TOKEN), 1);
    assert!(cloud.finish_sign_in(&page.id).await.is_err());
    Ok(())
}

#[tokio::test]
async fn a_cancel_or_a_long_wait_asks_nothing_and_closes_the_port() -> Result<()> {
    let fixture = deployment(|_| Reply::ok(login())).await;
    let (_dir, _store, cloud, vault, _) = setup(&fixture.endpoint);

    let page = cloud.begin_sign_in(false).await?;
    let late_browser = LateBrowser::connect(&page.url).await?;
    let waiting = finishing(&cloud, &page);
    let reply = answer(&page.url, "error=access_denied").await;
    assert!(
        reply.contains("Sign-in was cancelled. You can close this tab."),
        "{reply}"
    );
    assert_eq!(error(waiting.await?), "Sign-in was cancelled.");
    late_browser.assert_closed().await?;

    let page = cloud.begin_sign_in(false).await?;
    let late_browser = LateBrowser::connect(&page.url).await?;
    let waiting = finishing(&cloud, &page);
    cloud.cancel_sign_in("another");
    assert!(!waiting.is_finished());
    cloud.cancel_sign_in(&page.id);
    assert_eq!(error(waiting.await?), "Sign-in was cancelled.");
    late_browser.assert_closed().await?;

    let page = cloud.begin_sign_in(false).await?;
    let late_browser = LateBrowser::connect(&page.url).await?;
    let late = cloud
        .finish_within(&page.id, Duration::from_millis(50))
        .await;
    assert_eq!(
        error(late),
        "Sign-in took too long. Click Sign in to try again."
    );
    late_browser.assert_closed().await?;

    assert_eq!(asked(&fixture, TOKEN), 0);
    assert!(vault.values.lock().is_empty() && !cloud.account().connected);
    Ok(())
}

/// What else can happen meanwhile, each time to the one sign-in that is under way.
async fn overtake(cloud: &Arc<Cloud>, page: &SignInPage, how: &str) -> Result<()> {
    match how {
        "a cancel" => cloud.cancel_sign_in(&page.id),
        "a sign-out" => cloud.sign_out()?,
        "another deployment" => cloud.save_config(&CloudConfig {
            endpoint: "http://127.0.0.1:9".into(),
        })?,
        _ => drop(cloud.begin_sign_in(false).await?),
    }
    Ok(())
}
// The deployment holds its answer back without stopping the others.
#[tokio::test(flavor = "multi_thread")]
async fn an_overtaken_sign_in_never_keeps_a_login() -> Result<()> {
    for how in [
        "a cancel",
        "a sign-out",
        "another deployment",
        "a second sign-in",
    ] {
        // While the browser is open.
        let fixture = deployment(|_| Reply::ok(login())).await;
        let (_dir, _store, cloud, vault, _) = setup(&fixture.endpoint);
        let page = cloud.begin_sign_in(false).await?;
        let late_browser = LateBrowser::connect(&page.url).await?;
        let waiting = finishing(&cloud, &page);
        overtake(&cloud, &page, how).await?;
        assert_eq!(error(waiting.await?), "Sign-in was cancelled.", "{how}");
        late_browser.assert_closed().await?;
        assert_eq!(asked(&fixture, TOKEN), 0, "{how}");
        assert!(vault.values.lock().is_empty(), "{how}");

        // While the code is being exchanged.
        let (go, receiver) = std::sync::mpsc::channel::<()>();
        let held = Mutex::new(receiver);
        let fixture = deployment(move |_| {
            // Let Tokio service discovery for a second sign-in while this reply waits.
            tokio::task::block_in_place(|| {
                held.lock().recv_timeout(Duration::from_secs(10)).unwrap();
            });
            Reply::ok(login())
        })
        .await;
        let (_dir, _store, cloud, vault, _) = setup(&fixture.endpoint);
        let page = cloud.begin_sign_in(false).await?;
        let waiting = finishing(&cloud, &page);
        answer(&page.url, "code=right").await;
        until("the exchange", || asked(&fixture, TOKEN) == 1).await;
        // A second sign-in reads discovery from the same deployment.
        overtake(&cloud, &page, how).await?;
        go.send(())?;
        assert_eq!(error(waiting.await?), "Sign-in was cancelled.", "{how}");
        assert!(
            vault.values.lock().is_empty() && !cloud.account().connected,
            "{how}"
        );
        until("the revoke", || asked(&fixture, REVOKE) == 1).await;
        assert_eq!(
            fixture
                .requests
                .lock()
                .iter()
                .find(|r| r.path == REVOKE)
                .unwrap()
                .body["token"],
            "browser-refresh"
        );
    }
    Ok(())
}

#[tokio::test]
async fn a_failed_exchange_is_asked_once_and_leaves_nothing() -> Result<()> {
    let (unfinished, unavailable) = (
        "Sign-in didn't finish. Click Sign in to try again.",
        "Suneiro Cloud is temporarily unavailable. Try again in a moment.",
    );
    let without = |field: &str| {
        let mut login = login();
        login.as_object_mut().unwrap().remove(field);
        login
    };
    let mut malformed = login();
    malformed["accessToken"] = json!("not-a-jwt");
    let ok = |body: Value| (200, body, false);
    for ((status, body, drop), message, revoked) in [
        (
            (
                400,
                json!({"error":"invalid_grant","detail":"the-code"}),
                false,
            ),
            unfinished,
            0,
        ),
        ((503, Value::Null, false), unavailable, 0),
        ((200, Value::Null, true), unfinished, 0),
        (ok(json!({})), unfinished, 0),
        (ok(without("refreshToken")), unfinished, 0),
        (ok(without("accessToken")), unfinished, 1),
        (ok(without("subject")), unfinished, 1),
        (ok(malformed), unfinished, 1),
    ] {
        let label = format!("{status} {body} {drop}");
        let fixture = deployment(move |_| Reply {
            status,
            body: body.clone(),
            drop,
        })
        .await;
        let (_dir, _store, cloud, vault, _) = setup(&fixture.endpoint);
        let page = cloud.begin_sign_in(false).await?;
        let waiting = finishing(&cloud, &page);
        answer(&page.url, "code=the-code").await;
        assert_eq!(error(waiting.await?), message, "{label}");
        assert_eq!(asked(&fixture, TOKEN), 1, "{label}");
        assert!(
            vault.values.lock().is_empty() && !cloud.account().connected,
            "{label}"
        );
        if revoked > 0 {
            until("the revoke", || asked(&fixture, REVOKE) == revoked).await;
        }
    }
    Ok(())
}

#[cfg(target_os = "macos")]
#[tokio::test]
#[ignore = "disposable GitHub-hosted macOS runner only"]
async fn native_vault_reloads_browser_login() -> Result<()> {
    assert!(std::env::var("GITHUB_ACTIONS").as_deref() == Ok("true"));
    assert!(std::env::var("RUNNER_ENVIRONMENT").as_deref() == Ok("github-hosted"));
    assert!(std::env::var("GITHUB_EVENT_NAME").as_deref() == Ok("workflow_dispatch"));
    let credentials = login();
    let expected = credentials["accessToken"].as_str().unwrap().to_owned();
    let fixture = deployment(move |_| Reply::ok(credentials.clone())).await;
    let (_dir, store, _, _, _) = setup(&fixture.endpoint);
    let open = || {
        let emitter = Emitter {
            store: store.clone(),
            sink: Arc::new(|_| {}),
        };
        Cloud::new(store.clone(), emitter, Admissions::default())
    };
    let cloud = open()?;
    assert!(cloud.account().endpoint == fixture.endpoint && !cloud.account().connected);
    let page = cloud.begin_sign_in(false).await?;
    let waiting = finishing(&cloud, &page);
    let reply = answer(&page.url, "code=fixture").await;
    assert!(reply.starts_with("HTTP/1.1 200 OK"));
    let account = waiting.await??;
    assert!(account.connected && account.subject.as_deref() == Some("ada@example.com"));
    drop(cloud);
    let reopened = open()?;
    let loaded = reopened.account();
    assert!(loaded.endpoint == fixture.endpoint && loaded.connected);
    assert!(loaded.subject == account.subject);
    assert!(reopened.auth.token().await? == expected);
    assert_eq!(asked(&fixture, TOKEN), 1);
    Ok(())
}

struct Locked;
impl TokenVault for Locked {
    fn load(&self, _: &str) -> Result<Option<String>> {
        Ok(None)
    }
    fn save(&self, _: &str, _: &str) -> Result<()> {
        bail!("Could not save cloud credentials in OS credential store")
    }
    fn remove(&self, _: &str) -> Result<()> {
        Ok(())
    }
}
#[tokio::test]
async fn a_login_that_the_keychain_refuses_is_ended_at_the_deployment() -> Result<()> {
    let fixture = deployment(|_| Reply::ok(login())).await;
    let (_dir, store, ..) = setup(&fixture.endpoint);
    let emitter = Emitter {
        store: store.clone(),
        sink: Arc::new(|_| {}),
    };
    let cloud = Cloud::with_vault(store, emitter, Admissions::default(), Arc::new(Locked))?;
    let page = cloud.begin_sign_in(false).await?;
    let waiting = finishing(&cloud, &page);
    answer(&page.url, "code=right").await;
    assert_eq!(
        error(waiting.await?),
        "Could not save cloud credentials in OS credential store"
    );
    assert!(!cloud.account().connected);
    until("the revoke", || asked(&fixture, REVOKE) == 1).await;
    Ok(())
}

#[tokio::test]
async fn only_the_known_addresses_of_the_deployment_are_used() -> Result<()> {
    let other = |field: &str, value: &str| {
        let mut desktop = desktop();
        desktop[field] = json!(value);
        desktop
    };
    for desktop in [
        Value::Null,
        other("clientId", "another"),
        other("authorizePath", "/v1/web-auth/authorize"),
        other(
            "authorizePath",
            "https://evil.example/v1/desktop-auth/authorize",
        ),
        other("tokenPath", "https://evil.example/v1/desktop-auth/token"),
    ] {
        let fixture = server(move |r| match r.path.as_str() {
            "/.well-known/phantom" => Reply::ok(metadata(desktop.clone())),
            _ => Reply::error(404),
        })
        .await;
        let (_dir, _store, cloud, vault, _) = setup(&fixture.endpoint);
        // Everything else works with a deployment that doesn't offer it.
        cloud.bootstrap().await?;
        let refused = cloud.begin_sign_in(false).await.map(|_| ()).unwrap_err();
        assert_eq!(
            refused.to_string(),
            "Suneiro Cloud can't sign you in through the browser yet. Try again later."
        );
        assert!(cloud.browser_sign_in.lock().is_none(), "no port is open");
        assert!(vault.values.lock().is_empty());
    }
    Ok(())
}
