use super::*;
#[path = "account_changes_tests.rs"]
mod account_changes_tests;
#[path = "archive_tests.rs"]
mod archive_tests;
#[path = "endpoint_tests.rs"]
mod endpoint_tests;
#[path = "machine_tests.rs"]
mod machine_tests;
#[path = "publish_tests.rs"]
mod publish_tests;
#[path = "product_name_tests.rs"]
mod product_name_tests;
#[path = "queue_tests.rs"]
mod queue_tests;
#[path = "saved_tests.rs"]
mod saved_tests;
#[path = "send_tests.rs"]
mod send_tests;
include!("recovery_tests.rs");
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[derive(Default)]
struct Vault {
    values: Mutex<HashMap<String, String>>,
    reads: AtomicUsize,
}
impl TokenVault for Vault {
    fn load(&self, key: &str) -> Result<Option<String>> {
        self.reads.fetch_add(1, Ordering::SeqCst);
        Ok(self.values.lock().get(key).cloned())
    }
    fn save(&self, key: &str, value: &str) -> Result<()> {
        self.values.lock().insert(key.into(), value.into());
        Ok(())
    }
    fn remove(&self, key: &str) -> Result<()> {
        self.values.lock().remove(key);
        Ok(())
    }
}
#[derive(Clone)]
struct Request {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    body: Value,
    raw_body: String,
}
struct Reply {
    status: u16,
    body: Value,
    drop: bool,
}
impl Reply {
    fn ok(body: Value) -> Self {
        Self {
            status: 200,
            body,
            drop: false,
        }
    }
    fn error(status: u16) -> Self {
        Self {
            status,
            body: json!({"error":{"code":"fixture_error"}}),
            drop: false,
        }
    }
}
struct Server {
    endpoint: String,
    requests: Arc<Mutex<Vec<Request>>>,
    task: tokio::task::JoinHandle<()>,
}
impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}
async fn server(route: impl Fn(&Request) -> Reply + Send + Sync + 'static) -> Server {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let requests = Arc::new(Mutex::new(Vec::new()));
    let all = requests.clone();
    let route = Arc::new(route);
    let task = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                return;
            };
            let route = route.clone();
            let all = all.clone();
            tokio::spawn(async move {
                let mut raw = Vec::new();
                while raw.len() < 32768 && !raw.ends_with(b"\r\n\r\n") {
                    let mut b = [0; 1];
                    if stream.read(&mut b).await.unwrap_or(0) == 0 {
                        return;
                    }
                    raw.push(b[0]);
                }
                let header = String::from_utf8_lossy(&raw);
                let mut lines = header.lines();
                let first = lines.next().unwrap_or("");
                let mut first = first.split_whitespace();
                let method = first.next().unwrap_or("").to_owned();
                let path = first.next().unwrap_or("").to_owned();
                let headers: HashMap<String, String> = lines
                    .filter_map(|l| {
                        l.split_once(':')
                            .map(|(k, v)| (k.to_ascii_lowercase(), v.trim().into()))
                    })
                    .collect();
                let len = headers
                    .get("content-length")
                    .and_then(|s| s.parse::<usize>().ok())
                    .unwrap_or(0);
                if len > 2_100_000 {
                    return;
                }
                let mut body = vec![0; len];
                if stream.read_exact(&mut body).await.is_err() {
                    return;
                }
                let raw_body = String::from_utf8_lossy(&body).into_owned();
                let request = Request {
                    method,
                    path,
                    headers,
                    body: serde_json::from_slice(&body).unwrap_or(Value::Null),
                    raw_body,
                };
                all.lock().push(request.clone());
                let reply = route(&request);
                if reply.drop {
                    return;
                }
                let binary = reply.body["$binary"].as_str();
                let body = if let Some(data) = binary {
                    base64::Engine::decode(&base64::engine::general_purpose::STANDARD, data)
                        .unwrap()
                } else {
                    serde_json::to_vec(&reply.body).unwrap()
                };
                let mime = reply.body["$mime"].as_str().unwrap_or("application/json");
                let hash = reply.body["$sha256"]
                    .as_str()
                    .map(|h| format!("X-Attachment-Sha256: {h}\r\n"))
                    .unwrap_or_default();
                let head=format!("HTTP/1.1 {} Fixture\r\nContent-Type: {mime}\r\n{hash}Content-Length: {}\r\nConnection: close\r\n\r\n",reply.status,body.len());
                let _ = stream.write_all(head.as_bytes()).await;
                let _ = stream.write_all(&body).await;
            });
        }
    });
    Server {
        endpoint,
        requests,
        task,
    }
}
fn capabilities() -> Value {
    json!({"schemaVersion":1,"agents":[{"family":"opencode","available":true,"models":["fixture/model"],"credentialMode":"fixture"}],"repositories":[{"id":"authorized-repo","url":"https://github.com/org/repo.git","label":"Repo"}],"features":{},"auth":{"mode":"bearer","tenantId":"tenant","keyId":"key-id","capabilities":["tasks:read","tasks:create","tasks:write"]}})
}
fn draft_capabilities() -> Value {
    let mut caps = capabilities();
    caps["features"]["imageUploads"] = json!(true);
    caps["agents"][0]["images"] = json!(true);
    caps["agents"].as_array_mut().unwrap().push(json!({"family":"claude","available":true,"models":["claude-haiku-cheap-fixture"],"credentialMode":"fixture","images":false}));
    caps
}
fn fixture_task(id: &str, status: &str, last_seq: u64) -> Value {
    json!({"id":id,"source":{"repositoryId":"authorized-repo","revision":"a".repeat(40)},"agent":{"family":"opencode","model":"fixture/model","plan":false},"status":status,"lastSeq":last_seq,"pendingRequests":[],"configOptions":[]})
}
/// A task of a cloud that offers pull requests.
fn published_task(id: &str, status: &str, last_seq: u64) -> Value {
    let mut task = fixture_task(id, status, last_seq);
    task["publish"] = json!({"branch":format!("suneiro/task-{id}"),"available":true});
    task
}
fn snapshot(task: Value) -> Value {
    json!({"lastSeq":task["lastSeq"],"pendingRequests":task["pendingRequests"],"task":task})
}
type Fixture = (
    tempfile::TempDir,
    Arc<Store>,
    Arc<Cloud>,
    Arc<Vault>,
    Arc<Mutex<Vec<Value>>>,
);
fn setup(endpoint: &str) -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(Store::open(&dir.path().join("cloud.sqlite")).unwrap());
    store
        .set_setting(
            "cloud_config",
            &serde_json::to_string(&CloudConfig {
                endpoint: endpoint.into(),
            })
            .unwrap(),
        )
        .unwrap();
    let events = Arc::new(Mutex::new(Vec::new()));
    let out = events.clone();
    let sink: crate::Sink = Arc::new(move |e| out.lock().push(serde_json::to_value(e).unwrap()));
    let vault = Arc::new(Vault::default());
    let emitter = Emitter {
        store: store.clone(),
        sink,
    };
    let cloud =
        Cloud::with_vault(store.clone(), emitter, Admissions::default(), vault.clone()).unwrap();
    (dir, store, cloud, vault, events)
}
/// Opens the cloud layer on an existing database, like an app start.
#[allow(clippy::type_complexity)]
fn open(store: &Arc<Store>, vault: &Arc<Vault>) -> Result<(Arc<Cloud>, Arc<Mutex<Vec<Value>>>)> {
    let events = Arc::new(Mutex::new(Vec::new()));
    let out = events.clone();
    let emitter = Emitter {
        store: store.clone(),
        sink: Arc::new(move |e| out.lock().push(serde_json::to_value(e).unwrap())),
    };
    let cloud = Cloud::with_vault(store.clone(), emitter, Admissions::default(), vault.clone())?;
    Ok((cloud, events))
}
fn attach(store: &Store, cloud: &Cloud, task_id: Option<&str>) -> (Workspace, Session) {
    let repo = crate::Repo {
        id: "repo".into(),
        name: "Repo".into(),
        path: "/nonexistent/cloud-fixture".into(),
        default_branch: "main".into(),
    };
    store.add_repo(&repo).unwrap();
    let workspace = Workspace {
        id: "workspace".into(),
        repo_id: repo.id,
        name: "Cloud".into(),
        branch: "main".into(),
        base_branch: "main".into(),
        path: "phantom://workspace".into(),
        status: "ready".into(),
        created_at: 0,
        title: String::new(),
        archived_at: None,
        delete_at: None,
        unread: false,
    };
    let session = Session {
        id: "session".into(),
        workspace_id: workspace.id.clone(),
        agent_id: "opencode".into(),
        acp_session_id: None,
        title: String::new(),
        created_at: 0,
        model: Some("fixture/model".into()),
        effort: None,
        parent_session_id: None,
    };
    let link = Link {
        workspace_id: workspace.id.clone(),
        session_id: Some(session.id.clone()),
        task_id: task_id.map(str::to_owned),
        fingerprint: cloud.auth.fingerprint().unwrap(),
        repository_id: "authorized-repo".into(),
        remote_url: "github.com/org/repo".into(),
        revision: "a".repeat(40),
        cursor: 0,
        projection: json!({}),
    };
    store
        .cloud_create(&workspace, &link, Some(&session))
        .unwrap();
    (workspace, session)
}
#[test]
fn disabled_cloud_never_reads_vault() {
    let vault = Arc::new(Vault::default());
    let auth = auth::Auth::new(
        http::client().unwrap(),
        CloudConfig {
            endpoint: String::new(),
        },
        vault.clone(),
    );
    assert_eq!(vault.reads.load(Ordering::SeqCst), 0);
    assert!(!auth.account().configured);
    assert!(!auth.account().connected);
    assert!(auth.account().error.is_none());
}
#[tokio::test]
async fn uncertain_create_reconciles_without_prompt_replay_and_survives_restart() -> Result<()> {
    let id = uuid::Uuid::new_v4().to_string();
    let remote = id.clone();
    let created = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let observed = created.clone();
    let asked = AtomicUsize::new(0);
    let fixture=server(move|r| {
        if r.path=="/v1/capabilities" {return Reply::ok(capabilities());}
        if r.path=="/v1/tasks?limit=100" {return Reply::ok(json!({"tasks":if observed.load(Ordering::SeqCst) {vec![fixture_task(&remote,"idle",3)]} else {vec![]}}));}
        if r.method=="POST" && r.path=="/v1/tasks" {observed.store(true,Ordering::SeqCst);return Reply{status:200,body:Value::Null,drop:true};}
        // The cloud can't say at once whether it has the prompt.
        if r.path.starts_with("/v1/operations/") && asked.fetch_add(1,Ordering::SeqCst)==0 {return Reply::error(503);}
        if r.path.starts_with("/v1/operations/") {return Reply::ok(json!({"result":{"task":fixture_task(&remote,"idle",3),"commandId":"command"}}));}
        if r.path==format!("/v1/tasks/{remote}/events?after=0") {
            let events=vec![
                json!({"schemaVersion":1,"id":"e1","taskId":remote,"seq":1,"turnId":null,"ts":"2026-10-30T12:00:00.123Z","type":"user_message","payload":{"text":"do work"}}),
                json!({"schemaVersion":1,"id":"e2","taskId":remote,"seq":2,"turnId":null,"ts":"2026-10-30T12:00:00.124Z","type":"acp","payload":{"sessionId":"remote-session","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"done"}}}}),
                json!({"schemaVersion":1,"id":"e3","taskId":remote,"seq":3,"turnId":null,"ts":"2026-10-30T12:00:00.125Z","type":"turn_completed","payload":{"stopReason":"end_turn"}}),
            ];return Reply::ok(json!({"events":events,"lastSeq":3,"hasMore":false}));
        }
        if r.path==format!("/v1/tasks/{remote}/events?after=3") {return Reply::ok(json!({"events":[],"lastSeq":3,"hasMore":false}));}
        if r.path==format!("/v1/tasks/{remote}") {return Reply::ok(snapshot(fixture_task(&remote,"idle",3)));}
        Reply::error(404)
    }).await;
    let (dir, store, cloud, vault, events) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-secret").await?;
    let (_, session) = attach(&store, &cloud, None);
    let error = cloud
        .prompt(&session.id, "do work".into(), vec![])
        .await
        .unwrap_err();
    assert!(error.to_string().contains("uncertain"));
    assert!(cloud.is_running(&session.id));
    cloud.import_tasks().await?;
    assert!(!cloud.is_running(&session.id));
    assert_eq!(
        store.cloud_link("workspace")?.task_id.as_deref(),
        Some(id.as_str())
    );
    let history = cloud.events(&session.id)?;
    assert_eq!(history.len(), 3);
    assert_eq!(history[0]["text"], "do work");
    assert_eq!(history[0]["ts"], 1793361600123i64);
    assert_eq!(history[1]["update"]["content"]["text"], "done");
    assert_eq!(history[2]["cloudSeq"], 3);
    assert!(
        store.events(&session.id)?.is_empty(),
        "remote events must not enter the async local transcript writer"
    );
    cloud.connect(&session.id).await?;
    assert_eq!(cloud.events(&session.id)?.len(), 3);
    assert_eq!(
        events
            .lock()
            .iter()
            .filter(|e| e["type"] == "cloudEvent")
            .count(),
        3
    );
    let requests = fixture.requests.lock().clone();
    assert_eq!(
        requests
            .iter()
            .filter(|r| r.method == "POST" && r.path == "/v1/tasks")
            .count(),
        1
    );
    let create = requests
        .iter()
        .find(|r| r.method == "POST" && r.path == "/v1/tasks")
        .unwrap();
    assert!(uuid::Uuid::parse_str(&create.headers["idempotency-key"]).is_ok());
    assert_eq!(create.body["source"]["revision"], "a".repeat(40));
    assert!(!create.raw_body.contains("/nonexistent"));
    cloud.detach();
    drop(cloud);
    drop(store);
    let reopened = Arc::new(Store::open(&dir.path().join("cloud.sqlite"))?);
    let emitter = Emitter {
        store: reopened.clone(),
        sink: Arc::new(|_| {}),
    };
    let restored = Cloud::with_vault(
        reopened.clone(),
        emitter,
        Admissions::default(),
        vault.clone(),
    )?;
    assert!(restored.account().connected);
    assert_eq!(restored.events(&session.id)?.len(), 3);
    restored.connect(&session.id).await?;
    restored.detach();
    restored.sign_out()?;
    assert!(vault.values.lock().is_empty());
    assert!(restored.cancel(&session.id).await.is_err());
    assert_eq!(restored.events(&session.id)?.len(), 3);
    let values: String =
        reopened
            .conn
            .lock()
            .query_row("SELECT group_concat(value) FROM settings", [], |r| r.get(0))?;
    assert!(!values.contains("tenant-secret"));
    Ok(())
}
#[tokio::test]
async fn questions_use_current_version_permissions_are_explicit_and_failures_do_not_replay(
) -> Result<()> {
    let id = uuid::Uuid::new_v4().to_string();
    let remote = id.clone();
    let fixture=server(move|r|{
        if r.path=="/v1/capabilities" {return Reply::ok(capabilities());}
        if r.path=="/v1/tasks?limit=100" {return Reply::ok(json!({"tasks":[]}));}
        if r.path==format!("/v1/tasks/{remote}") {let mut task=fixture_task(&remote,"waiting_for_input",0);task["pendingRequests"]=json!([
            {"id":"q/1","kind":"question","version":7,"schema":{"type":"object"},"message":"Choose?","acpRequest":{}},
            {"id":"p1","kind":"permission","version":3,"options":[{"optionId":"allow","name":"Allow","kind":"allow_once"}],"acpRequest":{"toolCall":{"title":"Run"}}}
        ]);return Reply::ok(snapshot(task));}
        if r.path==format!("/v1/tasks/{remote}/questions/q%2F1/answer") {assert_eq!(r.body["expectedVersion"],7);return Reply::ok(json!({"task":fixture_task(&remote,"running",0),"commandId":"answer"}));}
        if r.path==format!("/v1/tasks/{remote}/permissions/p1/answer") {assert_eq!(r.body["expectedVersion"],3);assert_eq!(r.body["response"]["outcome"]["outcome"],"cancelled");return Reply::ok(json!({"task":fixture_task(&remote,"running",0),"commandId":"permission"}));}
        if r.path.ends_with("/config") {return Reply::error(400);}
        Reply::error(404)
    }).await;
    let (_, store, cloud, _, _) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-secret").await?;
    let (_, session) = attach(&store, &cloud, Some(&id));
    cloud
        .answer_question(
            &session.id,
            "q/1",
            json!({"action":"accept","content":{"choice":"A"}}),
        )
        .await?;
    assert!(cloud
        .respond_permission(&session.id, "p1", Some("invented".into()))
        .await
        .is_err());
    cloud.respond_permission(&session.id, "p1", None).await?;
    assert!(cloud
        .answer_question(&session.id, "old-question", json!({"action":"accept"}))
        .await
        .is_err());
    assert!(cloud
        .set_config(&session.id, "model", json!("fixture/model"))
        .await
        .is_err());
    assert_eq!(
        store.session(&session.id)?.model.as_deref(),
        Some("fixture/model")
    );
    assert_eq!(
        fixture
            .requests
            .lock()
            .iter()
            .filter(|r| r.path.ends_with("/config"))
            .count(),
        1
    );
    assert_eq!(
        fixture
            .requests
            .lock()
            .iter()
            .filter(|r| r.path.ends_with("/permissions/p1/answer"))
            .count(),
        1
    );
    cloud.detach();
    Ok(())
}
/// A Ploy Auth access token fixture: a JWT whose `exp` is `ttl` seconds away.
fn access_token(name: &str, ttl: u64) -> String {
    use base64::Engine;
    let exp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
        + ttl;
    let claims = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .encode(json!({"sub": name, "exp": exp}).to_string());
    format!("eyJhbGciOiJIUzI1NiJ9.{claims}.{name}")
}
fn ploy_session(access: &str, refresh: &str) -> Value {
    json!({"accessToken": access, "accessExpiresAt": "2030-01-01T00:00:00.000Z", "refreshToken": refresh, "refreshExpiresAt": "2030-01-08T00:00:00.000Z"})
}
#[tokio::test]
async fn password_sign_in_and_serialized_rotating_refresh() -> Result<()> {
    let refreshes = Arc::new(AtomicUsize::new(0));
    let count = refreshes.clone();
    let (first, second) = (access_token("a1", 30), access_token("a2", 3600));
    let (a1, a2) = (first.clone(), second.clone());
    let fixture = server(move |r| {
        if r.path == "/_ploy/auth/signin" {
            assert_eq!(r.body["email"], "ada@example.com");
            assert_eq!(r.body["password"], "correct horse battery");
            assert_eq!(r.body["transport"], "token");
            assert!(!r.headers.contains_key("origin"), "token transport is refused with an Origin header");
            return Reply::ok(json!({"user": {"id": "user-1", "email": "ada@example.com", "emailVerified": true}, "session": ploy_session(&a1, "r1")}));
        }
        if r.path == "/_ploy/auth/token" {
            assert_eq!(r.body["grant_type"], "refresh_token");
            assert_eq!(r.body["refresh_token"], "r1");
            count.fetch_add(1, Ordering::SeqCst);
            return Reply::ok(json!({"session": ploy_session(&a2, "r2")}));
        }
        if r.path == "/_ploy/auth/token/revoke" {
            assert_eq!(r.body["token"], "r2");
            return Reply::ok(json!({"success": true}));
        }
        Reply::error(404)
    })
    .await;
    let vault = Arc::new(Vault::default());
    let auth = Arc::new(auth::Auth::new(
        http::client()?,
        CloudConfig {
            endpoint: fixture.endpoint.clone(),
        },
        vault.clone(),
    ));
    auth.sign_in(" ada@example.com ", "correct horse battery")
        .await?;
    assert!(auth.account().connected);
    assert_eq!(auth.account().subject.as_deref(), Some("ada@example.com"));
    let stored = vault.values.lock().values().next().unwrap().clone();
    assert!(
        !stored.contains("correct horse battery"),
        "passwords never enter the vault"
    );
    let (a, b) = tokio::join!(auth.token(), auth.token());
    assert_eq!(a?, second);
    assert_eq!(b?, second);
    assert_eq!(refreshes.load(Ordering::SeqCst), 1);
    let stored = vault.values.lock().values().next().unwrap().clone();
    assert!(stored.contains("r2"));
    assert!(!stored.contains("\"r1\""));
    assert_ne!(first, second);
    auth.sign_out()?;
    assert!(vault.values.lock().is_empty());
    assert!(!auth.account().connected);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(fixture
        .requests
        .lock()
        .iter()
        .any(|r| r.path == "/_ploy/auth/token/revoke"));
    Ok(())
}
#[tokio::test]
async fn lost_refresh_ack_is_consumed_once_even_after_restart() -> Result<()> {
    let refreshes = Arc::new(AtomicUsize::new(0));
    let count = refreshes.clone();
    let fixture = server(move |r| {
        if r.path == "/_ploy/auth/token" {
            count.fetch_add(1, Ordering::SeqCst);
            return Reply {
                status: 200,
                body: Value::Null,
                drop: true,
            };
        }
        Reply::error(404)
    })
    .await;
    let config = CloudConfig {
        endpoint: fixture.endpoint.clone(),
    };
    let vault = Arc::new(Vault::default());
    let namespace = auth::digest(&format!("ploy-auth\n{}", config.endpoint));
    vault.save(&namespace,&json!({"access":"expired-access","refresh":"single-use-refresh","expires":0,"subject":"subject"}).to_string())?;
    let auth = auth::Auth::new(http::client()?, config.clone(), vault.clone());
    assert!(auth.token().await.is_err());
    assert!(auth.token().await.is_err());
    let restarted = auth::Auth::new(http::client()?, config, vault.clone());
    assert!(restarted.token().await.is_err());
    assert_eq!(
        refreshes.load(Ordering::SeqCst),
        1,
        "an uncertain rotating refresh must never be automatically replayed"
    );
    assert!(vault.values.lock().is_empty());
    assert!(!auth.account().connected);
    assert!(!restarted.account().connected);
    Ok(())
}
#[tokio::test]
async fn refused_or_malformed_sign_in_never_enters_vault() -> Result<()> {
    let fixture = server(|r| {
        if r.path != "/_ploy/auth/signin" {
            return Reply::error(404);
        }
        match r.body["email"].as_str().unwrap_or("") {
            "wrong@example.com" => Reply {
                status: 401,
                body: json!({"error": "Invalid credentials", "code": "invalid_credentials"}),
                drop: false,
            },
            "new@example.com" => Reply {
                status: 403,
                body: json!({"error": "Verify", "code": "email_not_verified"}),
                drop: false,
            },
            "nosession@example.com" => {
                Reply::ok(json!({"user": {"id": "user-1", "email": "nosession@example.com"}}))
            }
            _ => Reply::ok(
                json!({"user": {"id": "user-1"}, "session": ploy_session("not-a-jwt", "r1")}),
            ),
        }
    })
    .await;
    let vault = Arc::new(Vault::default());
    let auth = auth::Auth::new(
        http::client()?,
        CloudConfig {
            endpoint: fixture.endpoint.clone(),
        },
        vault.clone(),
    );
    let wrong = auth
        .sign_in("wrong@example.com", "pw")
        .await
        .unwrap_err()
        .to_string();
    assert!(wrong.contains("Wrong email or password"), "{wrong}");
    let unverified = auth
        .sign_in("new@example.com", "pw")
        .await
        .unwrap_err()
        .to_string();
    assert!(unverified.contains("Verify your email"), "{unverified}");
    assert!(auth.sign_in("nosession@example.com", "pw").await.is_err());
    assert!(auth.sign_in("bad-token@example.com", "pw").await.is_err());
    assert!(auth.sign_in("not-an-email", "pw").await.is_err());
    assert!(auth.sign_in("ada@example.com", "").await.is_err());
    assert_eq!(
        fixture.requests.lock().len(),
        4,
        "invalid input never reaches the server"
    );
    assert!(vault.values.lock().is_empty());
    assert!(!auth.account().connected);
    Ok(())
}
#[tokio::test]
async fn accepted_prompt_is_successful_even_when_event_reader_goes_offline() -> Result<()> {
    let id = uuid::Uuid::new_v4().to_string();
    let remote = id.clone();
    let fixture = server(move |r| {
        if r.path == "/v1/capabilities" {
            return Reply::ok(capabilities());
        }
        if r.path == "/v1/tasks?limit=100" {
            return Reply::ok(json!({"tasks":[]}));
        }
        if r.method == "POST" && r.path == "/v1/tasks" {
            return Reply::ok(
                json!({"task":fixture_task(&remote,"queued",0),"commandId":"command"}),
            );
        }
        Reply::error(503)
    })
    .await;
    let (_dir, store, cloud, _, events) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-secret").await?;
    let (_, session) = attach(&store, &cloud, None);
    cloud
        .prompt(&session.id, "accepted work".into(), vec![])
        .await?;
    assert_eq!(
        store.cloud_link("workspace")?.task_id.as_deref(),
        Some(id.as_str())
    );
    assert!(cloud.is_running(&session.id));
    assert!(events
        .lock()
        .iter()
        .any(|e| e["type"] == "cloudConnection" && e["connected"] == false));
    assert_eq!(
        fixture
            .requests
            .lock()
            .iter()
            .filter(|r| r.method == "POST")
            .count(),
        1
    );
    cloud.detach();
    Ok(())
}

#[tokio::test]
async fn existing_cloud_reads_and_cleanup_survive_invite_denial_after_restart() -> Result<()> {
    for denied_status in [200, 403, 503] {
        let task = uuid::Uuid::new_v4().to_string();
        let remote = task.clone();
        let denied = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let gate = denied.clone();
        let fixture = server(move |request| {
            if request.path == "/v1/capabilities" {
                if gate.load(Ordering::SeqCst) && denied_status != 200 {
                    return Reply::error(denied_status);
                }
                let mut caps = capabilities();
                caps["features"] = json!({"imageUploads":true,"steering":true});
                return Reply::ok(caps);
            }
            if request.path == "/v1/tasks?limit=100" {
                return Reply::ok(json!({"tasks":[]}));
            }
            if request.path == format!("/v1/tasks/{remote}/events?after=0") {
                return Reply::ok(json!({"events":[],"lastSeq":0,"hasMore":false}));
            }
            if request.path == format!("/v1/tasks/{remote}") {
                let mut task = fixture_task(&remote, "idle", 0);
                task["runtimeCapabilities"] =
                    json!({"images":true,"steering":true,"steeringMode":"session_steering"});
                return Reply::ok(snapshot(task));
            }
            if request.method == "POST"
                && [
                    format!("/v1/tasks/{remote}/cancel"),
                    format!("/v1/tasks/{remote}/archive"),
                ]
                .contains(&request.path)
            {
                let status = if request.path.ends_with("/archive") {
                    "archived"
                } else {
                    "idle"
                };
                return Reply::ok(json!({"task":fixture_task(&remote, status, 0)}));
            }
            Reply::error(404)
        })
        .await;
        let (_dir, store, cloud, vault, _) = setup(&fixture.endpoint);
        cloud.connect_key("tenant-secret").await?;
        let (workspace, session) = attach(&store, &cloud, Some(&task));
        cloud.detach();
        denied.store(true, Ordering::SeqCst);
        fixture.requests.lock().clear();
        let events = Arc::new(Mutex::new(Vec::new()));
        let received = events.clone();
        let restored = Cloud::with_vault(
            store.clone(),
            Emitter {
                store: store.clone(),
                sink: Arc::new(move |event| {
                    received.lock().push(serde_json::to_value(event).unwrap())
                }),
            },
            Admissions::default(),
            vault,
        )?;
        restored.connect(&session.id).await?;
        restored.cancel(&session.id).await?;
        restored.archive(&workspace.id).await?;
        restored.detach();
        assert!(events
            .lock()
            .iter()
            .any(|event| event["type"] == "cloudConnection" && event["connected"] == true));
        assert!(events
            .lock()
            .iter()
            .any(|event| event["type"] == "sessionCapabilities"
                && event["capabilities"]["images"] == (denied_status == 200)
                && event["capabilities"]["steering"] == (denied_status == 200)));
        assert_eq!(
            fixture
                .requests
                .lock()
                .iter()
                .filter(|request| request.method == "POST")
                .count(),
            2
        );
    }
    Ok(())
}
#[tokio::test]
async fn cloud_draft_connect_still_requires_current_invite_admission() -> Result<()> {
    let denied = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let gate = denied.clone();
    let fixture = server(move |request| {
        if request.path == "/v1/capabilities" {
            return if gate.load(Ordering::SeqCst) {
                Reply::error(403)
            } else {
                Reply::ok(capabilities())
            };
        }
        if request.path == "/v1/tasks?limit=100" {
            return Reply::ok(json!({"tasks":[]}));
        }
        Reply::error(404)
    })
    .await;
    let (_dir, store, cloud, _, _) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-secret").await?;
    let (_, session) = attach(&store, &cloud, None);
    denied.store(true, Ordering::SeqCst);
    fixture.requests.lock().clear();
    assert!(cloud.connect(&session.id).await.is_err());
    cloud.detach();
    assert!(fixture
        .requests
        .lock()
        .iter()
        .any(|request| request.path == "/v1/capabilities"));
    assert!(!fixture
        .requests
        .lock()
        .iter()
        .any(|request| request.method != "GET"));
    Ok(())
}
#[tokio::test]
async fn offline_restart_materializes_cached_question_before_first_network_failure() -> Result<()> {
    let task = uuid::Uuid::new_v4().to_string();
    let remote = task.clone();
    let offline = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let fail = offline.clone();
    let fixture=server(move|r|{
        if fail.load(Ordering::SeqCst) {return Reply::error(503);}
        if r.path=="/v1/capabilities" {return Reply::ok(capabilities());}
        if r.path=="/v1/tasks?limit=100" {return Reply::ok(json!({"tasks":[]}));}
        if r.path.contains("/events?after=") {return Reply::ok(json!({"events":[],"lastSeq":0,"hasMore":false}));}
        if r.path==format!("/v1/tasks/{remote}") {let mut task=fixture_task(&remote,"waiting_for_input",0);task["pendingRequests"]=json!([{"id":"cached-question","kind":"question","version":3,"schema":{"type":"object"},"message":"Still waiting?","acpRequest":{}}]);return Reply::ok(snapshot(task));}
        Reply::error(404)
    }).await;
    let (dir, store, cloud, vault, _) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-secret").await?;
    let (_, session) = attach(&store, &cloud, Some(&task));
    cloud.connect(&session.id).await?;
    let cached = store.cloud_link("workspace")?;
    cloud.detach();
    drop(cloud);
    drop(store);
    offline.store(true, Ordering::SeqCst);
    let reopened = Arc::new(Store::open(&dir.path().join("cloud.sqlite"))?);
    let events = Arc::new(Mutex::new(Vec::new()));
    let received = events.clone();
    let emitter = Emitter {
        store: reopened.clone(),
        sink: Arc::new(move |event| received.lock().push(serde_json::to_value(event).unwrap())),
    };
    let restored = Cloud::with_vault(reopened.clone(), emitter, Admissions::default(), vault)?;
    assert!(restored.connect(&session.id).await.is_err());
    {
        let events = events.lock();
        assert!(
            events
                .iter()
                .any(|e| e["type"] == "sessionState" && e["state"] == "running"),
            "cached active state must be emitted before any network result"
        );
        assert!(events
            .iter()
            .any(|e| e["type"] == "question" && e["requestId"] == "cached-question"));
        assert!(
            events
                .iter()
                .any(|e| e["type"] == "cloudConnection" && e["connected"] == false),
            "initial failure must immediately mark only the reader offline"
        );
        assert!(!events.iter().any(|e| e["type"] == "questionResolved"
            || e["type"] == "sessionState" && e["state"] == "error"));
    }
    let after = reopened.cloud_link("workspace")?;
    assert_eq!(after.cursor, cached.cursor);
    assert_eq!(after.projection, cached.projection);
    assert!(restored.is_running(&session.id));
    offline.store(false, Ordering::SeqCst);
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if events
                .lock()
                .iter()
                .any(|e| e["type"] == "cloudConnection" && e["connected"] == true)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await?;
    assert!(!fixture.requests.lock().iter().any(|r| r.method != "GET"));
    let config = restored.config();
    let other_vault = Arc::new(Vault::default());
    let namespace = auth::digest(&format!("ploy-auth\n{}", config.endpoint));
    other_vault.save(&namespace,&json!({"access":"other-account-key","refresh":null,"expires":u64::MAX,"subject":"different-account"}).to_string())?;
    let rejected = Arc::new(Mutex::new(Vec::new()));
    let denied = rejected.clone();
    let other = Cloud::with_vault(
        reopened.clone(),
        Emitter {
            store: reopened.clone(),
            sink: Arc::new(move |e| denied.lock().push(serde_json::to_value(e).unwrap())),
        },
        Admissions::default(),
        other_vault,
    )?;
    assert!(other.connect(&session.id).await.is_err());
    assert!(
        rejected.lock().is_empty(),
        "cached projection must not be materialized for another account"
    );
    other.detach();
    restored.detach();
    Ok(())
}
#[tokio::test]
async fn offline_reader_never_marks_cloud_execution_failed_or_resolves_questions() -> Result<()> {
    let task = uuid::Uuid::new_v4().to_string();
    let remote = task.clone();
    let offline = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let fail = offline.clone();
    let fixture=server(move|r|{
        if r.path=="/v1/capabilities" {return Reply::ok(capabilities());}
        if r.path=="/v1/tasks?limit=100" {return Reply::ok(json!({"tasks":[]}));}
        if fail.load(Ordering::SeqCst) {return Reply::error(503);}
        if r.path.contains("/events?after=") {return Reply::ok(json!({"events":[],"lastSeq":0,"hasMore":false}));}
        if r.path==format!("/v1/tasks/{remote}") {let mut task=fixture_task(&remote,"waiting_for_input",0);task["pendingRequests"]=json!([{"id":"q1","kind":"question","version":1,"schema":{"type":"object"},"message":"Choose?","acpRequest":{}}]);return Reply::ok(snapshot(task));}
        Reply::error(404)
    }).await;
    let (_dir, store, cloud, _, events) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-secret").await?;
    let (_, session) = attach(&store, &cloud, Some(&task));
    cloud.connect(&session.id).await?;
    assert!(cloud.is_running(&session.id));
    offline.store(true, Ordering::SeqCst);
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if events
                .lock()
                .iter()
                .any(|e| e["type"] == "cloudConnection" && e["connected"] == false)
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await?;
    assert!(!events
        .lock()
        .iter()
        .any(|e| e["type"] == "sessionState" && e["state"] == "error"));
    assert!(!events
        .lock()
        .iter()
        .any(|e| e["type"] == "questionResolved"));
    assert_eq!(
        store.cloud_link("workspace")?.projection["pendingRequests"][0]["id"],
        "q1"
    );
    assert!(cloud.is_running(&session.id));
    offline.store(false, Ordering::SeqCst);
    cloud.connect(&session.id).await?;
    assert!(events
        .lock()
        .iter()
        .rev()
        .any(|e| e["type"] == "cloudConnection" && e["connected"] == true));
    cloud.detach();
    Ok(())
}
#[tokio::test]
async fn refused_session_ends_the_reader_until_a_reconnect_and_signs_nobody_out() -> Result<()> {
    let task = uuid::Uuid::new_v4().to_string();
    let remote = task.clone();
    let status = Arc::new(std::sync::atomic::AtomicU16::new(200));
    let reply = status.clone();
    let fixture = server(move |r| {
        if r.path == "/v1/capabilities" {
            return Reply::ok(capabilities());
        }
        if r.path == "/v1/tasks?limit=100" {
            return Reply::ok(json!({"tasks":[]}));
        }
        match reply.load(Ordering::SeqCst) {
            200 if r.path.contains("/events?after=") => {
                Reply::ok(json!({"events":[],"lastSeq":0,"hasMore":false}))
            }
            200 => Reply::ok(snapshot(fixture_task(&remote, "running", 0))),
            refused => Reply::error(refused),
        }
    })
    .await;
    let (_dir, store, cloud, _, events) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-secret").await?;
    let (_, session) = attach(&store, &cloud, Some(&task));
    let interrupted = || async {
        while cloud.connections.lock().get("session") != Some(&false) {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
        cloud.watchers.lock()["session"].is_finished()
    };
    for (code, ended) in [(503, false), (401, true)] {
        status.store(200, Ordering::SeqCst);
        cloud.connect(&session.id).await?;
        assert!(!cloud.watchers.lock()["session"].is_finished());
        status.store(code, Ordering::SeqCst);
        let finished = tokio::time::timeout(Duration::from_secs(10), interrupted()).await?;
        assert_eq!(finished, ended, "HTTP {code}");
        assert!(cloud.account().connected, "HTTP {code}");
    }
    status.store(200, Ordering::SeqCst);
    cloud.connect(&session.id).await?;
    assert!(!cloud.watchers.lock()["session"].is_finished());
    assert!(!events
        .lock()
        .iter()
        .any(|e| e["type"] == "cloudAccount" && e["account"]["connected"] == false));
    cloud.detach();
    Ok(())
}
#[test]
fn repository_identity_is_transport_normalized_not_path_or_secret_tolerant() {
    assert_eq!(
        repository_url("git@github.com:org/repo.git"),
        repository_url("https://github.com/org/repo")
    );
    for url in [
        "/local/repo",
        "file:///repo",
        "https://token@github.com/org/repo",
        "https://github.com/org/repo?key=secret",
        "ssh://git:password@github.com/org/repo",
        "https://github.com/org/../repo",
    ] {
        assert!(repository_url(url).is_none(), "{url}");
    }
}

#[tokio::test]
async fn provider_secret_is_ephemeral_and_capability_gated() -> Result<()> {
    let fixture = server(|request| {
        if request.path == "/v1/capabilities" {
            let mut caps = capabilities(); caps["features"]["providerConnections"] = json!(true); return Reply::ok(caps);
        }
        if request.path == "/v1/tasks?limit=100" { return Reply::ok(json!({"tasks":[]})); }
        if request.path == "/v1/connections/opencode/authorize" {
            assert_eq!(request.body["secret"], "provider-secret-not-for-sqlite");
            assert_eq!(request.body["consent"], true);
            assert_eq!(request.body["authMode"], "api_key");
            assert!(request.headers.contains_key("idempotency-key"));
            return Reply::ok(json!({"connection":{"id":"provider-1","family":"opencode","provider":"openai","version":1,"status":"active"}}));
        }
        if request.path == "/v1/connections/opencode" { return Reply::error(409); }
        Reply::error(404)
    }).await;
    let (_dir, store, cloud, vault, events) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-secret").await?;
    cloud
        .connect_provider("opencode", "openai", "provider-secret-not-for-sqlite")
        .await?;
    assert!(cloud.disconnect_provider("opencode").await.is_err());
    assert!(cloud
        .connect_provider("claude", "openai", "provider-secret-not-for-sqlite")
        .await
        .is_err());
    {
        let db = store.conn.lock();
        let commands: i64 =
            db.query_row("SELECT COUNT(*) FROM cloud_commands", [], |r| r.get(0))?;
        assert_eq!(commands, 0);
        let settings: String =
            db.query_row("SELECT group_concat(value) FROM settings", [], |r| r.get(0))?;
        assert!(!settings.contains("provider-secret-not-for-sqlite"));
    }

    assert!(
        !serde_json::to_string(&*vault.values.lock())?.contains("provider-secret-not-for-sqlite")
    );
    assert!(!serde_json::to_string(&*events.lock())?.contains("provider-secret-not-for-sqlite"));
    cloud.detach();
    let disabled = server(|r| {
        if r.path == "/v1/capabilities" {
            Reply::ok(capabilities())
        } else if r.path == "/v1/tasks?limit=100" {
            Reply::ok(json!({"tasks":[]}))
        } else {
            Reply::error(404)
        }
    })
    .await;
    let (_dir, _, cloud, _, _) = setup(&disabled.endpoint);
    cloud.connect_key("tenant-secret").await?;
    assert!(cloud
        .connect_provider("opencode", "openai", "should-not-send")
        .await
        .is_err());
    assert!(!disabled
        .requests
        .lock()
        .iter()
        .any(|r| r.raw_body.contains("should-not-send")));
    cloud.detach();
    Ok(())
}

#[tokio::test]
async fn local_repo_removal_cleans_cloud_cache_without_cancelling_remote() -> Result<()> {
    let fixture = server(|r| {
        if r.path == "/v1/capabilities" {
            Reply::ok(capabilities())
        } else if r.path == "/v1/tasks?limit=100" {
            Reply::ok(json!({"tasks":[]}))
        } else {
            Reply::error(404)
        }
    })
    .await;
    let (_dir, store, cloud, _, _) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-secret").await?;
    let task = uuid::Uuid::new_v4().to_string();
    let (workspace, session) = attach(&store, &cloud, Some(&task));
    let link = store.cloud_link(&workspace.id)?;
    let event = RemoteEvent {
        schema_version: 1,
        id: "e1".into(),
        task_id: task,
        seq: 1,
        turn_id: None,
        ts: "2026-10-30T12:00:00.000Z".into(),
        kind: "user_message".into(),
        payload: json!({"text":"kept remote"}),
    };
    store.cloud_cache_page(&link, std::slice::from_ref(&event))?;
    store.cloud_command(&workspace.id, "message", &json!({"prompt":"uncertain"}))?;
    let repo = crate::Repo {
        id: "other-repo".into(),
        name: "Other".into(),
        path: "/other-nonexistent".into(),
        default_branch: "main".into(),
    };
    store.add_repo(&repo)?;
    let mut other = workspace.clone();
    other.id = "other-workspace".into();
    other.repo_id = repo.id;
    other.path = "phantom://other-workspace".into();
    let mut other_session = session.clone();
    other_session.id = "other-session".into();
    other_session.workspace_id = other.id.clone();
    let mut other_link = link.clone();
    other_link.workspace_id = other.id.clone();
    other_link.session_id = Some(other_session.id.clone());
    other_link.task_id = Some(uuid::Uuid::new_v4().to_string());
    store.cloud_create(&other, &other_link, Some(&other_session))?;
    let mut other_event = event;
    other_event.task_id = other_link.task_id.clone().unwrap();
    store.cloud_cache_page(&other_link, &[other_event])?;
    store.remove_repo("repo")?;
    assert!(store.cloud_link(&workspace.id).is_err());
    assert!(cloud.events(&session.id).is_err());
    assert_eq!(cloud.events(&other_session.id)?.len(), 1);
    let db = store.conn.lock();
    for table in ["cloud_links", "cloud_events", "cloud_commands"] {
        let count: i64 = db.query_row(
            &format!("SELECT COUNT(*) FROM {table} WHERE workspace_id=?1"),
            [&workspace.id],
            |r| r.get(0),
        )?;
        assert_eq!(count, 0);
    }
    assert!(!fixture.requests.lock().iter().any(|r| r.method != "GET"));
    cloud.detach();
    Ok(())
}
#[cfg(unix)]
#[tokio::test]
async fn cloud_source_requires_clean_pushed_commit_and_supports_remote_only_branches() -> Result<()>
{
    use std::os::unix::fs::PermissionsExt;
    let private = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let restricted = private.clone();
    let fixture = server(move |r| {
        if r.path == "/v1/capabilities" {
            let mut caps = capabilities();
            caps["repositories"][0]["url"] = json!("ssh://git@fixture/org/repo.git");
            if restricted.load(Ordering::SeqCst) {
                caps["repositories"][0]["visibility"] = json!("private");
                caps["repositories"][0]["permissions"] = json!(["read"]);
                caps["features"]["privateRepositories"] = json!(true);
                caps["auth"]["nativeOwner"] = json!(false);
            }
            return Reply::ok(caps);
        }
        if r.path == "/v1/tasks?limit=100" {
            return Reply::ok(json!({"tasks":[]}));
        }
        Reply::error(404)
    })
    .await;
    let (dir, store, cloud, _, events) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-secret").await?;
    let local = dir.path().join("local");
    std::fs::create_dir(&local)?;
    git::git(&local, &["init", "-b", "main"]).await?;
    git::git(&local, &["config", "commit.gpgsign", "false"]).await?;
    git::git(&local, &["config", "user.email", "fixture@example.invalid"]).await?;
    git::git(&local, &["config", "user.name", "Fixture"]).await?;
    std::fs::write(local.join("README.md"), "committed")?;
    git::git(&local, &["add", "README.md"]).await?;
    git::git(&local, &["commit", "-m", "fixture"]).await?;
    let origin = dir.path().join("origin.git");
    git::git(
        dir.path(),
        &[
            "clone",
            "--bare",
            local.to_str().unwrap(),
            origin.to_str().unwrap(),
        ],
    )
    .await?;
    let helper = dir.path().join("fixture-ssh");
    let escaped = origin.to_str().unwrap().replace('\'', "'\\''");
    std::fs::write(
        &helper,
        format!("#!/bin/sh\nexec git-upload-pack '{escaped}'\n"),
    )?;
    std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o700))?;
    git::git(
        &local,
        &["config", "core.sshCommand", helper.to_str().unwrap()],
    )
    .await?;
    git::git(&local, &["config", "ssh.variant", "ssh"]).await?;
    git::git(
        &local,
        &["remote", "add", "origin", "ssh://git@fixture/org/repo.git"],
    )
    .await?;
    store.add_repo(&crate::Repo {
        id: "repo".into(),
        name: "Repo".into(),
        path: local.to_str().unwrap().into(),
        default_branch: "main".into(),
    })?;
    let workspace = cloud.create_workspace("repo", None, None).await?;
    let sessions = store.sessions(&workspace.id)?;
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].agent_id, "opencode");
    assert_eq!(sessions[0].model.as_deref(), Some("fixture/model"));
    assert!(workspace.path.starts_with("phantom://"));
    assert!(store.cloud_link(&workspace.id)?.task_id.is_none());
    cloud.connect(&sessions[0].id).await?;
    assert!(events.lock().iter().any(|e| e["type"] == "sessionConfig"
        && e["configOptions"][0]["currentValue"] == "fixture/model"));
    let sha = git::git(&local, &["rev-parse", "HEAD"])
        .await?
        .trim()
        .to_owned();
    git::git(&origin, &["update-ref", "refs/heads/remote-only", &sha]).await?;
    let remote = cloud
        .create_workspace("repo", Some("remote-only"), None)
        .await?;
    assert_eq!(store.cloud_link(&remote.id)?.revision, sha);
    private.store(true, Ordering::SeqCst);
    let before = store.workspaces()?.len();
    assert!(cloud.create_workspace("repo", None, None).await.is_err());
    assert_eq!(store.workspaces()?.len(), before);
    private.store(false, Ordering::SeqCst);
    std::fs::write(local.join("untracked.txt"), "not uploaded")?;
    let dirty = cloud
        .create_workspace("repo", None, None)
        .await
        .unwrap_err();
    assert!(dirty.to_string().contains("does not upload local changes"));
    std::fs::remove_file(local.join("untracked.txt"))?;
    std::fs::write(local.join("README.md"), "unpushed")?;
    git::git(&local, &["add", "README.md"]).await?;
    git::git(&local, &["commit", "-m", "unpushed"]).await?;
    let unpushed = cloud
        .create_workspace("repo", None, None)
        .await
        .unwrap_err();
    assert!(unpushed.to_string().contains("push it first"));
    assert!(!fixture.requests.lock().iter().any(|r| r.method != "GET"));
    cloud.detach();
    Ok(())
}
#[tokio::test]
async fn workspace_restore_is_manifest_bound_cas_guarded_and_observed_without_replay() -> Result<()>
{
    let task = uuid::Uuid::new_v4().to_string();
    let remote = task.clone();
    let commands = Arc::new(Mutex::new(HashMap::<String, Value>::new()));
    let saved = commands.clone();
    let fixture=server(move|r|{
        if r.path=="/v1/capabilities" {let mut caps=capabilities();caps["features"]=json!({"workspaceCommands":true,"workspaceReview":true,"checkpoints":true,"checkpointRestore":true});caps["auth"]["capabilities"]=json!(["tasks:read","tasks:create","tasks:write","workspace:write"]);return Reply::ok(caps);}
        if r.path=="/v1/tasks?limit=100" {return Reply::ok(json!({"tasks":[]}));}
        if r.path==format!("/v1/tasks/{remote}/checkpoints") {return Reply::ok(json!({"checkpoints":[{"version":1,"sha":"b".repeat(40),"tree":"f".repeat(40),"revision":"a".repeat(40),"contentHash":"c".repeat(64),"createdAt":"2026-10-31T00:00:00Z","files":[]}]}));}
        if r.method=="POST" && r.path==format!("/v1/tasks/{remote}/workspace") {
            assert!(uuid::Uuid::parse_str(&r.headers["idempotency-key"]).is_ok());let operation=r.body["operation"].as_str().unwrap();let mut result=json!({"operation":operation,"revision":"a".repeat(40),"contentHash":"c".repeat(64),"files":[],"diff":""});
            if operation=="restore_checkpoint" {assert_eq!(r.body["checkpoint"],"b".repeat(40));assert_eq!(r.body["expectedRevision"],"a".repeat(40));assert_eq!(r.body["expectedContentHash"],"c".repeat(64));assert_eq!(r.body["confirm"],true);result["undoCheckpoint"]=json!({"version":1,"sha":"d".repeat(40)});}
            let id=uuid::Uuid::new_v4().to_string();saved.lock().insert(id.clone(),json!({"id":id,"taskId":remote,"kind":"workspace","status":"completed","payload":r.body,"result":{"result":result}}));return Reply::ok(json!({"task":fixture_task(&remote,"idle",0),"commandId":id}));
        }
        if let Some(id)=r.path.strip_prefix(&format!("/v1/tasks/{remote}/commands/")) {return saved.lock().get(id).cloned().map(|command|Reply::ok(json!({"command":command}))).unwrap_or_else(||Reply::error(404));}
        if r.path.contains("/events?after=") {return Reply::ok(json!({"events":[],"lastSeq":0,"hasMore":false}));}
        if r.path==format!("/v1/tasks/{remote}") {return Reply::ok(snapshot(fixture_task(&remote,"idle",0)));}
        Reply::error(404)
    }).await;
    let (_dir, store, cloud, _, _) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-secret").await?;
    let (workspace, _) = attach(&store, &cloud, Some(&task));
    let reviewed = cloud.workspace_state(&workspace.id).await?;
    assert_eq!(
        cloud
            .restore_checkpoint_at(
                &workspace.id,
                &"b".repeat(40),
                reviewed["revision"].as_str().unwrap(),
                reviewed["contentHash"].as_str().unwrap()
            )
            .await?,
        "d".repeat(40)
    );
    assert!(cloud
        .restore_checkpoint(&workspace.id, &"e".repeat(40))
        .await
        .is_err());
    assert!(cloud
        .revert_file(&workspace.id, "../outside")
        .await
        .is_err());
    assert!(cloud
        .workspace_operation(
            &workspace.id,
            json!({"operation":"commit","message":"unsafe without pins"})
        )
        .await
        .is_err());
    assert!(cloud
        .workspace_operation(
            &workspace.id,
            json!({"operation":"list","shell":"not allowed"})
        )
        .await
        .is_err());
    let posts: Vec<_> = fixture
        .requests
        .lock()
        .iter()
        .filter(|r| r.method == "POST")
        .cloned()
        .collect();
    assert_eq!(posts.len(), 2);
    assert_eq!(posts[0].body["operation"], "review");
    assert_eq!(posts[1].body["operation"], "restore_checkpoint");
    assert_eq!(store.cloud_link(&workspace.id)?.cursor, 0);
    cloud.detach();
    Ok(())
}

#[tokio::test]
async fn uncertain_workspace_ack_only_reconciles_via_read_only_ledger() -> Result<()> {
    let task = uuid::Uuid::new_v4().to_string();
    let remote = task.clone();
    let command = uuid::Uuid::new_v4().to_string();
    let remote_command = command.clone();
    let fixture=server(move|r|{
        if r.path=="/v1/capabilities" {let mut caps=capabilities();caps["features"]=json!({"workspaceCommands":true,"checkpoints":true});caps["auth"]["capabilities"]=json!(["tasks:read","workspace:write"]);return Reply::ok(caps);}
        if r.path=="/v1/tasks?limit=100" {return Reply::ok(json!({"tasks":[]}));}
        if r.method=="POST" && r.path.ends_with("/workspace") {return Reply{status:200,body:Value::Null,drop:true};}
        if r.path.starts_with("/v1/operations/") {return Reply::ok(json!({"result":{"task":fixture_task(&remote,"idle",0),"commandId":remote_command}}));}
        if r.path.ends_with(&format!("/commands/{remote_command}")) {return Reply::ok(json!({"command":{"id":remote_command,"taskId":remote,"kind":"workspace","status":"completed","result":{"result":{"operation":"checkpoint","checkpoint":{"version":1,"sha":"b".repeat(40)}}}}}));}
        if r.path.contains("/events?after=") {return Reply::ok(json!({"events":[],"lastSeq":0,"hasMore":false}));}
        if r.path==format!("/v1/tasks/{remote}") {return Reply::ok(snapshot(fixture_task(&remote,"idle",0)));}Reply::error(404)
    }).await;
    let (_dir, store, cloud, _, _) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-secret").await?;
    let (workspace, session) = attach(&store, &cloud, Some(&task));
    assert!(cloud.checkpoint(&workspace.id).await.is_err());
    cloud.connect(&session.id).await?;
    assert_eq!(
        cloud.command(&workspace.id, &command).await?["status"],
        "completed"
    );
    assert_eq!(
        fixture
            .requests
            .lock()
            .iter()
            .filter(|r| r.method == "POST")
            .count(),
        1
    );
    cloud.detach();
    Ok(())
}
#[tokio::test]
async fn images_are_explicit_bounded_atomic_and_manifest_verified() -> Result<()> {
    use base64::Engine;
    use sha2::Digest;
    let bytes = b"\x89PNG\r\n\x1a\nfixture-image".to_vec();
    let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);
    let hash: String = sha2::Sha256::digest(&bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let task = uuid::Uuid::new_v4().to_string();
    let attachment = uuid::Uuid::new_v4().to_string();
    let remote = task.clone();
    let image = attachment.clone();
    let image_hash = hash.clone();
    let image_data = encoded.clone();
    let size = bytes.len();
    let tampered = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let corrupt = tampered.clone();
    let fixture=server(move|r|{
        if r.path=="/v1/capabilities" {let mut caps=capabilities();caps["features"]["imageUploads"]=json!(true);caps["agents"][0]["images"]=json!(true);return Reply::ok(caps);}
        if r.path=="/v1/tasks?limit=100" {return Reply::ok(json!({"tasks":[]}));}
        if r.method=="POST" && r.path=="/v1/tasks" {assert_eq!(r.body["prompt"],"");assert_eq!(r.body["attachments"][0]["data"],image_data);assert_eq!(r.body["attachments"][0]["mimeType"],"image/png");return Reply::ok(json!({"task":fixture_task(&remote,"idle",1),"commandId":uuid::Uuid::new_v4().to_string()}));}
        if r.method=="POST" && r.path==format!("/v1/tasks/{remote}/attachments") {assert_eq!(r.body["data"],image_data);return Reply::ok(json!({"attachment":{"id":image,"name":"image.png","mimeType":"image/png","size":size,"sha256":image_hash,"createdAt":"2026-10-31T00:00:00Z"}}));}
        if r.method=="POST" && r.path==format!("/v1/tasks/{remote}/messages") {assert_eq!(r.body["attachmentIds"][0],image);assert!(r.body.get("attachments").is_none());return Reply::ok(json!({"task":fixture_task(&remote,"idle",1),"commandId":uuid::Uuid::new_v4().to_string()}));}
        if r.path==format!("/v1/tasks/{remote}/events?after=0") {return Reply::ok(json!({"events":[{"schemaVersion":1,"id":"image-event","taskId":remote,"seq":1,"turnId":null,"ts":"2026-10-31T00:00:00Z","type":"user_message","payload":{"text":"","attachments":[{"id":image,"name":"image.png","mimeType":"image/png","size":size,"sha256":image_hash,"createdAt":"2026-10-31T00:00:00Z"}]}}],"lastSeq":1,"hasMore":false}));}
        if r.path.contains("/events?after=") {return Reply::ok(json!({"events":[],"lastSeq":1,"hasMore":false}));}
        if r.path==format!("/v1/tasks/{remote}") {let mut task=fixture_task(&remote,"idle",1);task["runtimeCapabilities"]=json!({"images":true,"steering":false});return Reply::ok(snapshot(task));}
        if r.path==format!("/v1/tasks/{remote}/attachments/{image}") {return Reply::ok(json!({"$binary":if corrupt.load(Ordering::SeqCst){"dGFtcGVyZWQ="}else{&image_data},"$mime":"image/png","$sha256":image_hash}));}Reply::error(404)
    }).await;
    let (dir, store, cloud, _, _) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-secret").await?;
    let (_, session) = attach(&store, &cloud, None);
    let root = dir.path().join("attachments");
    std::fs::create_dir(&root)?;
    std::fs::write(root.join("image.png"), &bytes)?;
    cloud.configure_attachments(root.clone())?;
    cloud
        .prompt(
            &session.id,
            String::new(),
            vec![root.join("image.png").to_str().unwrap().into()],
        )
        .await?;
    let location = format!("phantom-attachment://{}/{attachment}", session.id);
    assert_eq!(cloud.events(&session.id)?[0]["images"][0], location);
    assert_eq!(
        cloud.attachment_data(&location).await?,
        format!("data:image/png;base64,{encoded}")
    );
    cloud
        .prompt(
            &session.id,
            "image follow-up".into(),
            vec![root.join("image.png").to_str().unwrap().into()],
        )
        .await?;
    tampered.store(true, Ordering::SeqCst);
    assert!(cloud.attachment_data(&location).await.is_err());
    let outside = dir.path().join("outside.png");
    std::fs::write(&outside, &bytes)?;
    assert!(cloud
        .prompt(
            &session.id,
            "explicit but not imported".into(),
            vec![outside.to_str().unwrap().into()]
        )
        .await
        .is_err());
    std::fs::write(root.join("huge.png"), vec![0; 1024 * 1024 + 1])?;
    assert!(cloud
        .prompt(
            &session.id,
            "oversized".into(),
            vec![root.join("huge.png").to_str().unwrap().into()]
        )
        .await
        .is_err());
    let request: String = store.conn.lock().query_row(
        "SELECT request FROM cloud_commands WHERE kind='create'",
        [],
        |r| r.get(0),
    )?;
    assert!(!request.contains(&encoded));
    assert!(!request.contains(dir.path().to_str().unwrap()));
    assert!(request.contains(&hash));
    assert_eq!(
        fixture
            .requests
            .lock()
            .iter()
            .filter(|r| r.method == "POST")
            .count(),
        3
    );
    assert!(!fixture
        .requests
        .lock()
        .iter()
        .any(|r| r.raw_body.contains(dir.path().to_str().unwrap())));
    cloud.detach();
    Ok(())
}

#[tokio::test]
async fn steering_requires_actual_session_extension_and_never_replays_prompt_required() -> Result<()>
{
    let task = uuid::Uuid::new_v4().to_string();
    let remote = task.clone();
    let live = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let supported = live.clone();
    let outcome = Arc::new(Mutex::new(String::from("injected")));
    let result = outcome.clone();
    let command = uuid::Uuid::new_v4().to_string();
    let remote_command = command.clone();
    let fixture=server(move|r|{
        if r.path=="/v1/capabilities" {let mut caps=capabilities();caps["features"]["steering"]=json!(true);return Reply::ok(caps);}
        if r.path=="/v1/tasks?limit=100" {return Reply::ok(json!({"tasks":[]}));}
        if r.path==format!("/v1/tasks/{remote}") {let mut task=fixture_task(&remote,"running",0);task["runtimeCapabilities"]=json!({"images":false,"steering":supported.load(Ordering::SeqCst),"steeringMode":if supported.load(Ordering::SeqCst){"session_steering"}else{"prompt_queueing"}});return Reply::ok(snapshot(task));}
        if r.method=="POST" && r.path==format!("/v1/tasks/{remote}/steer") {assert!(r.body.get("attachmentIds").is_none());return Reply::ok(json!({"task":fixture_task(&remote,"running",0),"commandId":remote_command}));}
        if r.path==format!("/v1/tasks/{remote}/commands/{remote_command}") {return Reply::ok(json!({"command":{"id":remote_command,"taskId":remote,"kind":"steer","status":"completed","result":{"outcome":result.lock().clone()}}}));}Reply::error(404)
    }).await;
    let (_dir, store, cloud, _, _) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-secret").await?;
    let (_, session) = attach(&store, &cloud, Some(&task));
    assert!(cloud
        .steer(&session.id, "not supported".into(), vec![])
        .await
        .is_err());
    live.store(true, Ordering::SeqCst);
    assert_eq!(
        cloud
            .steer(&session.id, "now inject".into(), vec![])
            .await?,
        "injected"
    );
    *outcome.lock() = "promptRequired".into();
    assert!(cloud
        .steer(&session.id, "race".into(), vec![])
        .await
        .unwrap_err()
        .to_string()
        .contains("explicit follow-up"));
    assert!(cloud
        .steer(
            &session.id,
            "images unsupported live".into(),
            vec!["not-read.png".into()]
        )
        .await
        .is_err());
    assert_eq!(
        fixture
            .requests
            .lock()
            .iter()
            .filter(|r| r.method == "POST")
            .count(),
        2
    );
    assert!(!fixture
        .requests
        .lock()
        .iter()
        .any(|r| r.path.ends_with("/messages") || r.path == "/v1/tasks"));
    cloud.detach();
    Ok(())
}

#[tokio::test]
async fn related_workspaces_atomically_pin_unpublished_committed_parent_snapshot() -> Result<()> {
    let task = uuid::Uuid::new_v4().to_string();
    let remote = task.clone();
    let source_snapshot = uuid::Uuid::new_v4().to_string();
    let frozen = source_snapshot.clone();
    let commands = Arc::new(Mutex::new(HashMap::<String, Value>::new()));
    let saved = commands.clone();
    let fixture=server(move|r|{
        if r.path=="/v1/capabilities" {let mut caps=capabilities();caps["features"]=json!({"workspaceCommands":true,"relatedTasks":true,"sourceSnapshots":true});caps["auth"]["capabilities"]=json!(["tasks:read","tasks:create","tasks:write","workspace:write"]);return Reply::ok(caps);}
        if r.path=="/v1/tasks?limit=100" {return Reply::ok(json!({"tasks":[]}));}
        if r.method=="POST" && r.path.ends_with("/workspace") {let operation=r.body["operation"].as_str().unwrap();let id=uuid::Uuid::new_v4().to_string();let mut result=json!({"operation":operation,"revision":"e".repeat(40),"contentHash":"c".repeat(64),"files":[]});if operation=="source_snapshot" {assert_eq!(r.body["expectedRevision"],"e".repeat(40));result["sourceSnapshot"]=json!({"version":1,"id":frozen,"tenantId":"tenant","repositoryId":"authorized-repo","parentTaskId":remote,"revision":"e".repeat(40),"sha256":"d".repeat(64),"size":100,"expiresAt":crate::store::now()+3600000});}saved.lock().insert(id.clone(),json!({"id":id,"taskId":remote,"kind":"workspace","status":"completed","result":{"result":result}}));return Reply::ok(json!({"task":fixture_task(&remote,"idle",0),"commandId":id}));}
        if let Some(id)=r.path.strip_prefix(&format!("/v1/tasks/{remote}/commands/")) {return saved.lock().get(id).cloned().map(|command|Reply::ok(json!({"command":command}))).unwrap_or_else(||Reply::error(404));}
        if r.path.contains("/events?after=") {return Reply::ok(json!({"events":[],"lastSeq":0,"hasMore":false}));}
        if r.path==format!("/v1/tasks/{remote}") {return Reply::ok(snapshot(fixture_task(&remote,"idle",0)));}Reply::error(404)
    }).await;
    let (_dir, store, cloud, _, events) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-secret").await?;
    let (_, parent) = attach(&store, &cloud, Some(&task));
    let child = cloud
        .create_related_workspace(&parent.id, "child", None, None, None, 1)
        .await?;
    let sessions = store.sessions(&child.id)?;
    assert_eq!(sessions.len(), 1);
    assert_eq!(
        sessions[0].parent_session_id.as_deref(),
        Some(parent.id.as_str())
    );
    assert_eq!(store.cloud_link(&child.id)?.revision, "e".repeat(40));
    assert_eq!(
        store.cloud_source_ids(&child.id)?,
        (Some(task.clone()), Some(source_snapshot.clone()))
    );
    let before = store.workspaces()?.len();
    assert!(cloud
        .create_related_workspace(&sessions[0].id, "child", None, None, None, 1)
        .await
        .is_err());
    assert_eq!(store.workspaces()?.len(), before);
    // A pick is for that one task: the related one has the account's default.
    cloud.pick_machine(&sessions[0].id, Some("large")).await?;
    let sibling = cloud
        .create_related_workspace(&sessions[0].id, "sibling", None, None, None, 1)
        .await?;
    let related = &store.sessions(&sibling.id)?[0].id;
    assert_eq!(store.setting(&format!("cloud_size:{related}"))?, None);
    assert_eq!(
        store.sessions(&sibling.id)?[0].parent_session_id.as_deref(),
        Some(parent.id.as_str())
    );
    assert_eq!(
        store.cloud_source_ids(&sibling.id)?,
        (Some(task), Some(source_snapshot))
    );
    assert!(events
        .lock()
        .iter()
        .any(|e| e["type"] == "workspaceAdded" && e["workspace"]["id"] == child.id));
    assert_eq!(
        fixture
            .requests
            .lock()
            .iter()
            .filter(|r| r.method == "POST")
            .count(),
        2
    );
    cloud.detach();
    Ok(())
}
#[tokio::test]
async fn publish_transport_requires_explicit_scope_pins_and_repository_bound_pr_url() -> Result<()>
{
    let task = uuid::Uuid::new_v4().to_string();
    let remote = task.clone();
    let command = uuid::Uuid::new_v4().to_string();
    let cmd = command.clone();
    let approved = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let available = approved.clone();
    let granted = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let permissions = granted.clone();
    let fixture=server(move|r|{
        if r.path=="/v1/capabilities" {let mut caps=capabilities();caps["features"]=json!({"workspaceCommands":true,"gitPublish":available.load(Ordering::SeqCst)});caps["auth"]["capabilities"]=json!(["tasks:read","git:publish"]);caps["repositories"][0]["permissions"]=if permissions.load(Ordering::SeqCst){json!(["read","publish"])}else{json!(["read"])};return Reply::ok(caps);}
        if r.path=="/v1/tasks?limit=100" {return Reply::ok(json!({"tasks":[]}));}
        if r.method=="POST" && r.path.ends_with("/workspace") {assert_eq!(r.body["operation"],"pr");assert_eq!(r.body["expectedRevision"],"a".repeat(40));assert_eq!(r.body["confirm"],true);assert!(r.body.get("branch").is_none());return Reply::ok(json!({"task":fixture_task(&remote,"idle",0),"commandId":cmd}));}
        if r.path.ends_with(&format!("/commands/{cmd}")) {return Reply::ok(json!({"command":{"id":cmd,"taskId":remote,"kind":"workspace","status":"completed","result":{"result":{"operation":"pr","revision":"a".repeat(40),"branch":format!("phantom/task-{remote}"),"url":"https://github.com/org/repo/pull/7","number":7}}}}));}Reply::error(404)
    }).await;
    let (_dir, store, cloud, _, _) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-secret").await?;
    let (workspace, _) = attach(&store, &cloud, Some(&task));
    let request = json!({"operation":"pr","base":"main","title":"Reviewed change","body":"Explicit test request","expectedRevision":"a".repeat(40),"expectedContentHash":"c".repeat(64),"confirm":true});
    assert!(cloud
        .workspace_operation(&workspace.id, request.clone())
        .await
        .is_err());
    approved.store(true, Ordering::SeqCst);
    assert!(cloud
        .workspace_operation(&workspace.id, request.clone())
        .await
        .is_err());
    granted.store(true, Ordering::SeqCst);
    // Default, chosen or self-targeted branches are refused before any request is sent.
    for (key, value) in [
        ("branch", "main".to_string()),
        ("branch", "phantom/reviewed".to_string()),
        ("base", format!("phantom/task-{task}")),
    ] {
        let mut bad = request.clone();
        bad[key] = json!(value);
        assert!(cloud.workspace_operation(&workspace.id, bad).await.is_err());
    }
    let mut unconfirmed = request.clone();
    unconfirmed["confirm"] = json!(false);
    assert!(cloud
        .workspace_operation(&workspace.id, unconfirmed)
        .await
        .is_err());
    let result = cloud.workspace_operation(&workspace.id, request).await?;
    assert_eq!(result["url"], "https://github.com/org/repo/pull/7");
    assert_eq!(
        fixture
            .requests
            .lock()
            .iter()
            .filter(|r| r.method == "POST")
            .count(),
        1
    );
    cloud.detach();
    Ok(())
}

#[test]
fn deployment_defaults_never_opt_in_or_read_vault_without_consent() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let store = Arc::new(Store::open(&dir.path().join("defaults.sqlite"))?);
    let vault = Arc::new(Vault::default());
    let cloud = Cloud::with_vault(
        store.clone(),
        Emitter {
            store: store.clone(),
            sink: Arc::new(|_| {}),
        },
        Admissions::default(),
        vault.clone(),
    )?;
    assert_eq!(cloud.config(), CloudConfig::default());
    assert_eq!(vault.reads.load(Ordering::SeqCst), 0);
    assert!(!cloud.account().connected);
    assert!(store.setting("cloud_auth_namespace")?.is_none());
    assert_eq!(
        cloud.config().endpoint,
        crate::cloud::DEFAULT_CLOUD_ENDPOINT
    );
    Ok(())
}

#[tokio::test]
async fn checkpoint_events_persist_normalized_restore_and_undo_without_duplicates() -> Result<()> {
    let fixture = server(|r| {
        if r.path == "/v1/capabilities" {
            Reply::ok(capabilities())
        } else if r.path == "/v1/tasks?limit=100" {
            Reply::ok(json!({"tasks":[]}))
        } else {
            Reply::error(404)
        }
    })
    .await;
    let (_dir, store, cloud, _, _) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-secret").await?;
    let task = uuid::Uuid::new_v4().to_string();
    let (_, session) = attach(&store, &cloud, Some(&task));
    let link = store.cloud_link("workspace")?;
    let event = |seq, kind: &str, payload: Value| RemoteEvent {
        schema_version: 1,
        id: format!("checkpoint-{seq}"),
        task_id: task.clone(),
        seq,
        turn_id: None,
        ts: "2026-10-31T00:00:00Z".into(),
        kind: kind.into(),
        payload,
    };
    let events = [
        event(
            1,
            "checkpoint",
            json!({"commandId":"command","checkpoint":{"version":1,"sha":"b".repeat(40)}}),
        ),
        event(
            2,
            "checkpoint_restored",
            json!({"commandId":"restore","checkpoint":"b".repeat(40),"undoCheckpoint":{"version":1,"sha":"d".repeat(40)},"revision":"a".repeat(40),"contentHash":"c".repeat(64)}),
        ),
    ];
    store.cloud_cache_page(&link, &events)?;
    assert!(store.cloud_cache_page(&link, &events)?.is_empty());
    let history = cloud.events(&session.id)?;
    assert_eq!(history[0]["type"], "checkpoint");
    assert_eq!(history[1]["type"], "checkpointRestored");
    assert_eq!(history[1]["undo"], "d".repeat(40));
    assert_eq!(history[1]["cloudSeq"], 2);
    assert_eq!(
        store.cloud_link("workspace")?.projection["task"]["checkpoints"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    cloud.detach();
    Ok(())
}
#[tokio::test]
async fn public_repository_registration_requires_native_consent_and_never_expands_api_keys(
) -> Result<()> {
    let fixture=server(|r|{
        if r.path=="/v1/capabilities" {let mut caps=capabilities();caps["features"]["publicRepositories"]=json!(true);let owner=r.headers.get("authorization").is_some_and(|h|h=="Bearer native-access");caps["auth"]["nativeOwner"]=json!(owner);caps["repositoryAccess"]=json!({"publicRegistration":owner});caps["auth"]["capabilities"]=json!(["tasks:read","repositories:write"]);return Reply::ok(caps);}
        if r.path=="/v1/tasks?limit=100" {return Reply::ok(json!({"tasks":[]}));}
        if r.method=="POST" && r.path=="/v1/repositories/public" {assert_eq!(r.body,json!({"url":"https://github.com/org/repo"}));return Reply::ok(json!({"repository":{"id":"github_12345","url":"https://github.com/org/repo","label":"org/repo","visibility":"public"}}));}Reply::error(404)
    }).await;
    let (_dir, store, cloud, _, _) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-key").await?;
    assert!(cloud
        .register_public_repository("https://github.com/org/repo")
        .await
        .is_err());
    assert!(!fixture.requests.lock().iter().any(|r| r.method == "POST"));
    let config = cloud.config();
    let vault = Arc::new(Vault::default());
    let namespace = auth::digest(&format!("ploy-auth\n{}", config.endpoint));
    vault.save(&namespace,&json!({"access":"native-access","refresh":"native-refresh","expires":u64::MAX,"subject":"native-user"}).to_string())?;
    let native = Cloud::with_vault(
        store.clone(),
        Emitter {
            store: store.clone(),
            sink: Arc::new(|_| {}),
        },
        Admissions::default(),
        vault,
    )?;
    assert!(native
        .register_public_repository("https://secret@github.com/org/repo")
        .await
        .is_err());
    assert!(native
        .register_public_repository("https://github.com/org/repo?token=secret")
        .await
        .is_err());
    assert!(native
        .register_public_repository("ssh://git@github.com/org/repo")
        .await
        .is_err());
    assert_eq!(
        native
            .register_public_repository("https://github.com/org/repo.git")
            .await?["repository"]["id"],
        "github_12345"
    );
    native
        .register_public_repository("https://github.com/org/repo")
        .await?;
    let posts: Vec<_> = fixture
        .requests
        .lock()
        .iter()
        .filter(|r| r.method == "POST")
        .cloned()
        .collect();
    assert_eq!(posts.len(), 2);
    assert_eq!(
        posts[0].headers["idempotency-key"],
        posts[1].headers["idempotency-key"]
    );
    assert!(posts
        .iter()
        .all(|r| !r.raw_body.contains("native-access") && !r.raw_body.contains("native-refresh")));
    native.detach();
    cloud.detach();
    Ok(())
}
#[tokio::test]
async fn sign_up_needs_ploy_auth_discovery_and_email_verification_before_sign_in() -> Result<()> {
    let verified = Arc::new(AtomicUsize::new(0));
    let state = verified.clone();
    let access = access_token("account-access", 3600);
    let token = access.clone();
    let fixture = server(move |r| {
        if r.path == "/.well-known/phantom" {
            assert!(!r.headers.contains_key("authorization"));
            return Reply::ok(json!({"schemaVersion":1,"authentication":{"mode":"bearer","ployAuth":{"path":"/_ploy/auth","signup":true}}}));
        }
        if r.path == "/_ploy/auth/signup" {
            assert_eq!(r.body["email"], "new@example.com");
            assert!(r.body.get("transport").is_none());
            return Reply::ok(json!({"user":{"id":"user-new","email":"new@example.com","emailVerified":false},"emailVerificationRequired":true}));
        }
        if r.path == "/_ploy/auth/email/verify/request" {
            return Reply::ok(json!({"success": true}));
        }
        if r.path == "/_ploy/auth/signin" {
            if state.load(Ordering::SeqCst) == 0 {
                return Reply { status: 403, body: json!({"code":"email_not_verified"}), drop: false };
            }
            return Reply::ok(json!({"user":{"id":"user-new","email":"new@example.com","emailVerified":true},"session":ploy_session(&token,"account-refresh")}));
        }
        if r.path == "/v1/capabilities" {
            return Reply::ok(capabilities());
        }
        if r.path == "/v1/tasks?limit=100" {
            return Reply::ok(json!({"tasks":[]}));
        }
        Reply::error(404)
    })
    .await;
    let (_dir, store, cloud, vault, _) = setup(&fixture.endpoint);
    cloud.bootstrap().await?;
    assert_eq!(
        cloud.sign_up("new@example.com", "a long password").await?,
        auth::SignUp::VerifyEmail
    );
    assert!(!cloud.account().connected);
    cloud.resend_verification("new@example.com").await?;
    let early = cloud
        .sign_in("new@example.com", "a long password")
        .await
        .unwrap_err()
        .to_string();
    assert!(early.contains("Verify your email"), "{early}");
    verified.store(1, Ordering::SeqCst);
    let account = cloud.sign_in("new@example.com", "a long password").await?;
    assert!(account.connected);
    assert_eq!(account.subject.as_deref(), Some("new@example.com"));
    assert_eq!(
        cloud.account_page("/forgot-password")?,
        format!("{}/_ploy/auth/forgot-password", fixture.endpoint)
    );
    let settings: String =
        store
            .conn
            .lock()
            .query_row("SELECT group_concat(value) FROM settings", [], |r| r.get(0))?;
    assert!(!settings.contains("account-refresh") && !settings.contains(&access));
    assert!(!settings.contains("a long password"));
    assert!(vault
        .values
        .lock()
        .values()
        .any(|v| v.contains("account-refresh")));
    cloud.sign_out()?;
    Ok(())
}
#[tokio::test]
async fn deployments_without_ploy_auth_are_refused_before_any_password_is_sent() -> Result<()> {
    let fixture = server(|r| {
        if r.path == "/.well-known/phantom" {
            return Reply::ok(json!({"schemaVersion":1,"authentication":{"mode":"bearer"}}));
        }
        Reply::error(404)
    })
    .await;
    let (_dir, _store, cloud, vault, _) = setup(&fixture.endpoint);
    assert!(cloud.sign_in("ada@example.com", "pw").await.is_err());
    assert!(cloud.sign_up("ada@example.com", "pw").await.is_err());
    assert!(fixture
        .requests
        .lock()
        .iter()
        .all(|r| r.path == "/.well-known/phantom"));
    assert!(vault.values.lock().is_empty());
    Ok(())
}
#[tokio::test]
async fn native_repository_consent_is_explicit_ticket_redacted_and_publish_separate() -> Result<()>
{
    use base64::Engine;
    let consent = uuid::Uuid::new_v4().to_string();
    let id = consent.clone();
    let ticket = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode([12u8; 32]);
    let browser_ticket = ticket.clone();
    let broker_origin = Arc::new(Mutex::new(String::new()));
    let approved_origin = broker_origin.clone();
    let hostile = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let untrusted = hostile.clone();
    let omit_permissions = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let omit = omit_permissions.clone();
    let fixture=server(move|r|{
  if r.path=="/v1/capabilities" {let mut caps=capabilities();caps["features"]=json!({"privateRepositories":false,"repositoryConnections":true,"gitPublish":true});caps["repositoryAccess"]=json!({"connect":{"available":true,"origin":approved_origin.lock().clone()}});caps["auth"]["capabilities"]=json!(["tasks:read","repositories:write","git:publish"]);caps["auth"]["nativeOwner"]=json!(r.headers.get("authorization").is_some_and(|h|h=="Bearer native-broker-access"));return Reply::ok(caps);}
  if r.path=="/v1/tasks?limit=100" {return Reply::ok(json!({"tasks":[]}));}
  if r.method=="POST" && r.path=="/v1/repositories/connect" {assert_eq!(r.headers["authorization"],"Bearer native-broker-access");assert!(r.body["permissions"].as_array().is_some_and(|p|p[0]=="read"));assert_eq!(r.body["ttlSeconds"],86400);let origin=if untrusted.load(Ordering::SeqCst){"https://evil.example".into()}else{approved_origin.lock().clone()};return Reply::ok(json!({"consentId":id,"consentUrl":format!("{origin}/repository-broker/consent/{id}?ticket={browser_ticket}"),"expiresAt":crate::store::now()+300000}));}
  if r.path==format!("/v1/repositories/connect/{id}") {let mut repository=json!({"id":"approved-private-repo","url":"https://github.com/org/private-repo","label":"org/private-repo","visibility":"private"});if !omit.load(Ordering::SeqCst){repository["permissions"]=json!(["read"]);}return Reply::ok(json!({"status":"active","selection":{"repository":repository,"binding":{"secret":"internal-binding-must-not-escape"}},"credential":"internal-runtime-token"}));}Reply::error(404)
 }).await;
    *broker_origin.lock() = fixture.endpoint.clone();
    let (_dir, store, manual, _, _) = setup(&fixture.endpoint);
    manual.connect_key("limited-api-key").await?;
    assert!(manual
        .begin_repository_connection(vec!["read".into()], Some(86400))
        .await
        .is_err());
    let config = manual.config();
    let vault = Arc::new(Vault::default());
    let namespace = auth::digest(&format!("ploy-auth\n{}", config.endpoint));
    vault.save(&namespace,&json!({"access":"native-broker-access","refresh":"native-broker-refresh","expires":u64::MAX,"subject":"native-owner"}).to_string())?;
    let events = Arc::new(Mutex::new(Vec::new()));
    let out = events.clone();
    let cloud = Cloud::with_vault(
        store.clone(),
        Emitter {
            store: store.clone(),
            sink: Arc::new(move |e| out.lock().push(serde_json::to_value(e).unwrap())),
        },
        Admissions::default(),
        vault.clone(),
    )?;
    let result = cloud
        .begin_repository_connection(vec!["read".into()], Some(86400))
        .await?;
    assert_eq!(result["consentId"], consent);
    assert_eq!(result["ticketExpiresAt"], result["expiresAt"]);
    assert_eq!(result["requestedGrantTtlSeconds"], 86400);
    assert!(result["ticketExpiresAt"].as_i64().unwrap() < crate::store::now() + 360000);
    let status = cloud.repository_connection(&consent).await?;
    assert_eq!(
        status["selection"]["repository"]["permissions"],
        json!(["read"])
    );
    assert!(status["selection"].get("binding").is_none());
    assert!(status.get("credential").is_none());
    omit_permissions.store(true, Ordering::SeqCst);
    assert_eq!(
        cloud.repository_connection(&consent).await?["selection"]["repository"]["permissions"],
        json!([])
    );
    assert!(cloud
        .begin_repository_connection(vec!["publish".into()], Some(86400))
        .await
        .is_err());
    assert!(cloud
        .begin_repository_connection(vec!["read".into()], Some(1))
        .await
        .is_err());
    hostile.store(true, Ordering::SeqCst);
    let error = cloud
        .begin_repository_connection(vec!["read".into(), "publish".into()], Some(86400))
        .await
        .unwrap_err();
    assert!(!format!("{error:#}").contains(&ticket));
    let sql: String =
        store
            .conn
            .lock()
            .query_row("SELECT group_concat(value) FROM settings", [], |r| r.get(0))?;
    for secret in [
        &ticket,
        "?ticket=",
        "native-broker-access",
        "native-broker-refresh",
        "internal-binding-must-not-escape",
    ] {
        assert!(!sql.contains(secret), "secret reached SQLite");
        assert!(!serde_json::to_string(&*events.lock())?.contains(secret));
    }
    assert!(!serde_json::to_string(&*vault.values.lock())?.contains(&ticket));
    let rows: i64 =
        store
            .conn
            .lock()
            .query_row("SELECT COUNT(*) FROM cloud_commands", [], |r| r.get(0))?;
    assert_eq!(rows, 0);
    assert!(fixture
        .requests
        .lock()
        .iter()
        .filter(|r| r.method == "POST")
        .all(|r| !r.raw_body.contains("native-broker-access")
            && !r.raw_body.contains("native-broker-refresh")));
    manual.detach();
    cloud.detach();
    Ok(())
}

#[tokio::test]
async fn unreachable_repository_offers_its_github_url_without_guessing_visibility() -> Result<()> {
    let broker = Arc::new(Mutex::new(Value::Null));
    let connect = broker.clone();
    let fixture = server(move |r| {
        if r.path == "/v1/capabilities" {
            let mut caps = capabilities();
            let connect = connect.lock().clone();
            caps["auth"]["nativeOwner"] = json!(true);
            caps["features"]["repositoryConnections"] = connect["available"].clone();
            caps["repositoryAccess"] = json!({"publicRegistration":true,"connect":connect});
            caps["repositories"] = json!([{"id":"private-repo","url":"https://github.com/org/secret","visibility":"private","permissions":["read"]}]);
            return Reply::ok(caps);
        }
        if r.path == "/v1/tasks?limit=100" {
            return Reply::ok(json!({"tasks":[]}));
        }
        Reply::error(404)
    })
    .await;
    let (dir, store, cloud, _, _) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-key").await?;
    let path = dir.path().join("checkout");
    std::fs::create_dir(&path)?;
    crate::git::git(&path, &["init"]).await?;
    crate::git::git(
        &path,
        &["remote", "add", "origin", "https://example.com/x/y"],
    )
    .await?;
    store.add_repo(&crate::Repo {
        id: "repo".into(),
        name: "Repo".into(),
        path: path.to_string_lossy().into(),
        default_branch: "main".into(),
    })?;
    let unavailable = "Private repositories can't be connected on this service yet.";
    let needs_access = "Suneiro Cloud needs access to this repository on GitHub.";
    let url = json!("https://github.com/org/app");
    for (available, status, reason) in [
        (false, "unavailable", unavailable),
        (true, "authorizationRequired", needs_access),
    ] {
        *broker.lock() = json!({"available":available,"origin":"https://broker.example"});
        for remote in ["git@github.com:org/app.git", "https://github.com/org/app"] {
            crate::git::git(&path, &["remote", "set-url", "origin", remote]).await?;
            let access = cloud.repository_access("repo").await?;
            assert_eq!(access["status"], status);
            assert_eq!(access["reason"], reason);
            assert_eq!(access["repositoryUrl"], url, "{remote}");
        }
    }
    // Neither a repository the service lists as private nor another host can be registered as public.
    *broker.lock() = json!({"available":false});
    for remote in ["git@github.com:org/secret.git", "https://example.com/x/y"] {
        crate::git::git(&path, &["remote", "set-url", "origin", remote]).await?;
        let access = cloud.repository_access("repo").await?;
        assert_eq!(access["status"], "unavailable");
        assert_eq!(access["repositoryUrl"], Value::Null, "{remote}");
    }
    assert!(!fixture.requests.lock().iter().any(|r| r.method == "POST"));
    cloud.detach();
    Ok(())
}

#[tokio::test]
async fn lost_repository_consent_ack_never_replays_after_restart() -> Result<()> {
    let posts = Arc::new(AtomicUsize::new(0));
    let count = posts.clone();
    let origin = Arc::new(Mutex::new(String::new()));
    let broker = origin.clone();
    let fixture = server(move |r| {
        if r.path == "/v1/capabilities" {
            let mut caps = capabilities();
            caps["features"]["repositoryConnections"] = json!(true);
            caps["auth"]["nativeOwner"] = json!(true);
            caps["repositoryAccess"] =
                json!({"connect":{"available":true,"origin":broker.lock().clone()}});
            caps["auth"]["capabilities"] = json!(["tasks:read", "repositories:write"]);
            return Reply::ok(caps);
        }
        if r.method == "POST" && r.path == "/v1/repositories/connect" {
            count.fetch_add(1, Ordering::SeqCst);
            return Reply {
                status: 200,
                body: Value::Null,
                drop: true,
            };
        }
        Reply::error(404)
    })
    .await;
    *origin.lock() = fixture.endpoint.clone();
    let (dir, store, cloud, _, _) = setup(&fixture.endpoint);
    let config = cloud.config();
    drop(cloud);
    let vault = Arc::new(Vault::default());
    let namespace = auth::digest(&format!("ploy-auth\n{}", config.endpoint));
    vault.save(&namespace,&json!({"access":"native-access","refresh":"native-refresh","expires":u64::MAX,"subject":"native-owner"}).to_string())?;
    let cloud = Cloud::with_vault(
        store.clone(),
        Emitter {
            store: store.clone(),
            sink: Arc::new(|_| {}),
        },
        Admissions::default(),
        vault.clone(),
    )?;
    assert!(cloud
        .begin_repository_connection(vec!["read".into()], None)
        .await
        .is_err());
    assert_eq!(
        cloud.pending_repository_connection()?["status"],
        "unconfirmed"
    );
    cloud.detach();
    drop(cloud);
    drop(store);
    let store = Arc::new(Store::open(&dir.path().join("cloud.sqlite"))?);
    let reopened = Cloud::with_vault(
        store.clone(),
        Emitter {
            store: store.clone(),
            sink: Arc::new(|_| {}),
        },
        Admissions::default(),
        vault,
    )?;
    reopened.capabilities().await?;
    assert_eq!(
        reopened.pending_repository_connection()?["status"],
        "unconfirmed"
    );
    assert_eq!(posts.load(Ordering::SeqCst), 1);
    reopened.detach();
    Ok(())
}
#[tokio::test]
async fn repository_authority_comes_from_server_native_owner_not_local_refresh_or_identity_hints(
) -> Result<()> {
    use base64::Engine;
    let origin = Arc::new(Mutex::new(String::new()));
    let trusted = origin.clone();
    let id = uuid::Uuid::new_v4().to_string();
    let ticket = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode([5u8; 32]);
    let fixture=server(move|r|{
  if r.path=="/v1/capabilities" {let mut caps=capabilities();caps["features"]=json!({"publicRepositories":true,"repositoryConnections":true,"privateRepositories":true});caps["auth"]["nativeOwner"]=json!(false);caps["auth"]["keyId"]=json!("native_lookalike_identity");caps["auth"]["identity"]=json!({"issuer":"https://identity.example","subject":"claimed-native"});caps["auth"]["capabilities"]=json!(["tasks:read","repositories:write"]);caps["repositoryAccess"]=json!({"publicRegistration":true,"connect":{"available":true,"origin":trusted.lock().clone()}});return Reply::ok(caps);}
  if r.path=="/v1/repositories/public" {return Reply::ok(json!({"repository":{"id":"github_12345","url":"https://github.com/org/repo","visibility":"public"}}));}
  if r.path=="/v1/repositories/connect" {return Reply::ok(json!({"consentId":id,"consentUrl":format!("{}/repository-broker/consent/{id}?ticket={ticket}",trusted.lock()),"expiresAt":crate::store::now()+300000}));}Reply::error(403)
 }).await;
    *origin.lock() = fixture.endpoint.clone();
    let (_dir, store, initial, _, _) = setup(&fixture.endpoint);
    let config = initial.config();
    drop(initial);
    let vault = Arc::new(Vault::default());
    let namespace = auth::digest(&format!("ploy-auth\n{}", config.endpoint));
    vault.save(&namespace,&json!({"access":"native-looking-service-key","refresh":"locally-present-refresh","expires":u64::MAX,"subject":"claimed-native"}).to_string())?;
    let cloud = Cloud::with_vault(
        store.clone(),
        Emitter {
            store: store.clone(),
            sink: Arc::new(|_| {}),
        },
        Admissions::default(),
        vault,
    )?;
    let registered = cloud
        .register_public_repository("https://github.com/org/repo")
        .await;
    let connected = cloud
        .begin_repository_connection(vec!["read".into()], None)
        .await;
    assert!(registered.is_err() && connected.is_err(),"auth.nativeOwner=false must deny eligibility regardless of local refresh storage or native-looking key/identity");
    assert!(!fixture.requests.lock().iter().any(|r| r.method == "POST"));
    cloud.detach();
    Ok(())
}
#[tokio::test]
async fn cloud_draft_cross_family_change_preserves_identity_hierarchy_and_first_prompt_choice(
) -> Result<()> {
    let task = uuid::Uuid::new_v4().to_string();
    let remote = task.clone();
    let fixture = server(move |r| {
        if r.path == "/v1/capabilities" {
            return Reply::ok(draft_capabilities());
        }
        if r.path == "/v1/tasks?limit=100" {
            return Reply::ok(json!({"tasks":[]}));
        }
        if r.method == "POST" && r.path == "/v1/tasks" {
            assert_eq!(r.body["agent"]["family"], "claude");
            assert_eq!(r.body["agent"]["model"], "claude-haiku-cheap-fixture");
            assert!(r.body["agent"].get("effort").is_none());
            let mut task = fixture_task(&remote, "idle", 0);
            task["agent"] = r.body["agent"].clone();
            return Reply::ok(json!({"task":task,"commandId":uuid::Uuid::new_v4().to_string()}));
        }
        if r.path.contains("/events?after=") {
            return Reply::ok(json!({"events":[],"lastSeq":0,"hasMore":false}));
        }
        if r.path == format!("/v1/tasks/{remote}") {
            let mut task = fixture_task(&remote, "idle", 0);
            task["agent"] =
                json!({"family":"claude","model":"claude-haiku-cheap-fixture","plan":false});
            return Reply::ok(snapshot(task));
        }
        Reply::error(404)
    })
    .await;
    let (_dir, store, cloud, vault, events) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-key").await?;
    let (workspace, session) = attach(&store, &cloud, None);
    let link = store.cloud_link(&workspace.id)?;
    let mut ancestor_workspace = workspace.clone();
    ancestor_workspace.id = "ancestor-workspace".into();
    ancestor_workspace.path = "phantom://ancestor-workspace".into();
    let mut ancestor = session.clone();
    ancestor.id = "ancestor".into();
    ancestor.workspace_id = ancestor_workspace.id.clone();
    let mut ancestor_link = link.clone();
    ancestor_link.workspace_id = ancestor_workspace.id.clone();
    ancestor_link.session_id = Some(ancestor.id.clone());
    store.cloud_create(&ancestor_workspace, &ancestor_link, Some(&ancestor))?;
    store.conn.lock().execute("UPDATE sessions SET parent_session_id=?2,title='Keep custom name',effort='old-family-effort' WHERE id=?1",rusqlite::params![session.id,ancestor.id])?;
    let mut child_workspace = workspace.clone();
    child_workspace.id = "child-workspace".into();
    child_workspace.path = "phantom://child-workspace".into();
    let mut child = session.clone();
    child.id = "child".into();
    child.workspace_id = child_workspace.id.clone();
    child.parent_session_id = Some(session.id.clone());
    let mut child_link = link.clone();
    child_link.workspace_id = child_workspace.id.clone();
    child_link.session_id = Some(child.id.clone());
    store.cloud_create_related(
        &child_workspace,
        &child_link,
        &child,
        &cache::RelatedBinding {
            source_session_id: &session.id,
            relation: "child",
            max_depth: 4,
            parent_task_id: None,
            source_snapshot_id: None,
        },
    )?;
    let count = store.workspaces()?.len();
    let reads = vault.reads.load(Ordering::SeqCst);
    let saved = vault.values.lock().clone();
    events.lock().clear();
    let changed = cloud
        .configure_draft(
            &session.id,
            "claude",
            Some("claude-haiku-cheap-fixture".into()),
            None,
        )
        .await?;
    assert_eq!(changed.id, session.id);
    assert_eq!(changed.workspace_id, workspace.id);
    assert_eq!(
        changed.parent_session_id.as_deref(),
        Some(ancestor.id.as_str())
    );
    assert_eq!(changed.title, "Keep custom name");
    assert_eq!(changed.created_at, session.created_at);
    assert!(changed.effort.is_none() && changed.acp_session_id.is_none());
    assert_eq!(
        store.session(&child.id)?.parent_session_id,
        child.parent_session_id
    );
    assert_eq!(store.workspaces()?.len(), count);
    assert!(store.cloud_link(&workspace.id)?.task_id.is_none());
    {
        let recorded = events.lock();
        let kinds: Vec<_> = recorded.iter().filter_map(|e| e["type"].as_str()).collect();
        assert_eq!(
            kinds,
            vec!["sessionChanged", "sessionConfig", "sessionCapabilities"]
        );
        assert_eq!(
            recorded[1]["configOptions"][0]["currentValue"],
            "claude-haiku-cheap-fixture"
        );
        assert_eq!(recorded[2]["capabilities"]["images"], false);
    }
    assert!(cloud
        .configure_draft(&session.id, "claude", Some("not-advertised".into()), None)
        .await
        .is_err());
    assert!(cloud
        .configure_draft(&session.id, "opencode", None, None)
        .await
        .is_err());
    assert!(cloud
        .configure_draft(
            &session.id,
            "claude",
            Some("claude-haiku-cheap-fixture".into()),
            Some("high".into())
        )
        .await
        .is_err());
    assert_eq!(store.session(&session.id)?.agent_id, "claude");
    assert!(!fixture.requests.lock().iter().any(|r| r.method != "GET"));
    cloud
        .prompt(&session.id, "Explicit first prompt".into(), vec![])
        .await?;
    assert_eq!(
        store.cloud_link(&workspace.id)?.task_id.as_deref(),
        Some(task.as_str())
    );
    assert!(cloud
        .configure_draft(&session.id, "opencode", Some("fixture/model".into()), None)
        .await
        .is_err());
    assert_eq!(
        fixture
            .requests
            .lock()
            .iter()
            .filter(|r| r.method == "POST")
            .count(),
        1
    );
    assert_eq!(vault.reads.load(Ordering::SeqCst), reads);
    assert_eq!(*vault.values.lock(), saved);
    cloud.detach();
    Ok(())
}

#[tokio::test]
async fn cloud_draft_conditions_deny_saved_history_archives_pending_and_shared_admission(
) -> Result<()> {
    let fixture = server(|r| {
        if r.path == "/v1/capabilities" {
            Reply::ok(draft_capabilities())
        } else if r.path == "/v1/tasks?limit=100" {
            Reply::ok(json!({"tasks":[]}))
        } else {
            Reply::error(404)
        }
    })
    .await;
    let (_dir, store, cloud, _, events) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-key").await?;
    let (workspace, session) = attach(&store, &cloud, None);
    let link = store.cloud_link(&workspace.id)?;
    events.lock().clear();
    for condition in [
        "acp",
        "archived",
        "history",
        "pending",
        "admission",
        "rejected",
    ] {
        let mut w = workspace.clone();
        w.id = format!("workspace-{condition}");
        w.path = format!("phantom://{}", w.id);
        let mut s = session.clone();
        s.id = format!("session-{condition}");
        s.workspace_id = w.id.clone();
        let mut l = link.clone();
        l.workspace_id = w.id.clone();
        l.session_id = Some(s.id.clone());
        store.cloud_create(&w, &l, Some(&s))?;
        let mut permit = None;
        match condition {
            "acp" => store.set_acp_session_id(&s.id, "saved-conversation")?,
            "archived" => store.set_workspace_status(&w.id, "archived")?,
            "history" => {
                store.conn.lock().execute("INSERT INTO cloud_events(workspace_id,seq,event_id,raw,normalized) VALUES(?1,1,'saved','{}','{}')",[&w.id])?;
            }
            "pending" => {
                store.cloud_command(&w.id, "message", &json!({"prompt":"pending"}))?;
            }
            "admission" => {
                permit = Some(cloud.admissions.admit(&store, &s.id, &w.repo_id)?);
                assert!(!cloud.is_running(&s.id));
            }
            "rejected" => {
                let command = store.cloud_command(
                    &w.id,
                    "create",
                    &json!({"prompt":"definitively rejected"}),
                )?;
                store.cloud_command_result(&command, None, true)?;
            }
            _ => unreachable!(),
        }
        let result = cloud
            .configure_draft(
                &s.id,
                "claude",
                Some("claude-haiku-cheap-fixture".into()),
                None,
            )
            .await;
        if condition == "rejected" {
            assert_eq!(result?.agent_id, "claude");
        } else {
            assert!(result.is_err(), "{condition}");
            assert_eq!(store.session(&s.id)?.agent_id, "opencode");
        }
        drop(permit);
    }
    assert!(!fixture.requests.lock().iter().any(|r| r.method != "GET"));
    assert_eq!(
        events
            .lock()
            .iter()
            .filter(|e| e["type"] == "sessionChanged")
            .count(),
        1
    );
    cloud.detach();
    Ok(())
}

#[tokio::test]
async fn cloud_draft_lost_first_prompt_ack_stays_blocked_after_detach_and_restart() -> Result<()> {
    let fixture = server(|r| {
        if r.path == "/v1/capabilities" {
            return Reply::ok(draft_capabilities());
        }
        if r.path == "/v1/tasks?limit=100" {
            return Reply::ok(json!({"tasks":[]}));
        }
        if r.method == "POST" && r.path == "/v1/tasks" {
            return Reply {
                status: 200,
                body: Value::Null,
                drop: true,
            };
        }
        Reply::error(404)
    })
    .await;
    let (dir, store, cloud, vault, _) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-key").await?;
    let (_, session) = attach(&store, &cloud, None);
    assert!(cloud
        .prompt(&session.id, "Do not replay".into(), vec![])
        .await
        .is_err());
    assert!(cloud
        .configure_draft(
            &session.id,
            "claude",
            Some("claude-haiku-cheap-fixture".into()),
            None
        )
        .await
        .is_err());
    cloud.detach();
    assert!(cloud
        .configure_draft(
            &session.id,
            "claude",
            Some("claude-haiku-cheap-fixture".into()),
            None
        )
        .await
        .is_err());
    drop(cloud);
    drop(store);
    let store = Arc::new(Store::open(&dir.path().join("cloud.sqlite"))?);
    let cloud = Cloud::with_vault(
        store.clone(),
        Emitter {
            store: store.clone(),
            sink: Arc::new(|_| {}),
        },
        Admissions::default(),
        vault,
    )?;
    assert!(cloud
        .configure_draft(
            &session.id,
            "claude",
            Some("claude-haiku-cheap-fixture".into()),
            None
        )
        .await
        .is_err());
    assert_eq!(store.session(&session.id)?.agent_id, "opencode");
    assert_eq!(
        fixture
            .requests
            .lock()
            .iter()
            .filter(|r| r.method == "POST")
            .count(),
        1
    );
    cloud.detach();
    Ok(())
}
#[tokio::test]
async fn cloud_draft_rechecks_catalog_await_races_and_connect_emits_current_family() -> Result<()> {
    let hook = Arc::new(Mutex::new(std::sync::Weak::<Cloud>::new()));
    let target = hook.clone();
    let mode = Arc::new(AtomicUsize::new(0));
    let action = mode.clone();
    let permit = Arc::new(Mutex::new(None::<crate::supervision::Permit>));
    let admitted = permit.clone();
    let fixture=server(move|r|{
  if r.path=="/v1/capabilities" {if let Some(cloud)=target.lock().upgrade(){match action.swap(0,Ordering::SeqCst){
   1=>{cloud.store.cloud_command("workspace","create",&json!({"prompt":"racing first admission"})).unwrap();},
   2=>{let mut config=cloud.config();config.endpoint="http://127.0.0.1:9".into();cloud.auth.change_config(config);},
   3=>{let session=cloud.store.session("admission-race").unwrap();let workspace=cloud.store.workspace(&session.workspace_id).unwrap();*admitted.lock()=Some(cloud.admissions.admit(&cloud.store,&session.id,&workspace.repo_id).unwrap());},
   4=>{cloud.store.conn.lock().execute("UPDATE sessions SET agent_id='claude',model='claude-haiku-cheap-fixture',effort=NULL WHERE id='connect-race'",[]).unwrap();let session=cloud.store.session("connect-race").unwrap();cloud.emitter.emit_remote(Event::SessionChanged{session});},_=>{}
  }}return Reply::ok(draft_capabilities());}
  if r.path=="/v1/tasks?limit=100" {return Reply::ok(json!({"tasks":[]}));}Reply::error(404)
 }).await;
    let (_dir, store, cloud, _, events) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-key").await?;
    let (workspace, session) = attach(&store, &cloud, None);
    let link = store.cloud_link(&workspace.id)?;
    *hook.lock() = Arc::downgrade(&cloud);
    events.lock().clear();
    let add = |id: &str| -> Result<()> {
        let mut w = workspace.clone();
        w.id = format!("workspace-{id}");
        w.path = format!("phantom://{}", w.id);
        let mut s = session.clone();
        s.id = id.into();
        s.workspace_id = w.id.clone();
        let mut l = link.clone();
        l.workspace_id = w.id.clone();
        l.session_id = Some(s.id.clone());
        store.cloud_create(&w, &l, Some(&s))
    };
    add("admission-race")?;
    add("connect-race")?;
    add("account-race")?;
    mode.store(1, Ordering::SeqCst);
    assert!(cloud
        .configure_draft(
            &session.id,
            "claude",
            Some("claude-haiku-cheap-fixture".into()),
            None
        )
        .await
        .is_err());
    assert_eq!(store.session(&session.id)?.agent_id, "opencode");
    mode.store(3, Ordering::SeqCst);
    assert!(cloud
        .configure_draft(
            "admission-race",
            "claude",
            Some("claude-haiku-cheap-fixture".into()),
            None
        )
        .await
        .is_err());
    assert_eq!(store.session("admission-race")?.agent_id, "opencode");
    drop(permit.lock().take());
    assert!(!events.lock().iter().any(|e| e["type"] == "sessionChanged"));
    mode.store(4, Ordering::SeqCst);
    cloud.connect("connect-race").await?;
    assert!(events
        .lock()
        .iter()
        .filter(|e| e["type"] == "sessionConfig" && e["sessionId"] == "connect-race")
        .all(|e| e["configOptions"][0]["currentValue"] == "claude-haiku-cheap-fixture"));
    mode.store(2, Ordering::SeqCst);
    assert!(cloud
        .configure_draft(
            "account-race",
            "claude",
            Some("claude-haiku-cheap-fixture".into()),
            None
        )
        .await
        .is_err());
    assert_eq!(store.session("account-race")?.agent_id, "opencode");
    assert_eq!(
        events
            .lock()
            .iter()
            .filter(|e| e["type"] == "sessionChanged")
            .count(),
        1
    );
    assert!(!fixture.requests.lock().iter().any(|r| r.method != "GET"));
    cloud.detach();
    Ok(())
}
#[tokio::test]
async fn prompt_wire_limits_are_utf8_bytes_and_one_mib_images_not_artifact_budget() -> Result<()> {
    use base64::Engine;
    use sha2::Digest;
    let task = uuid::Uuid::new_v4().to_string();
    let remote = task.clone();
    let running = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let active = running.clone();
    let commands = Arc::new(Mutex::new(HashMap::<String, Value>::new()));
    let completed = commands.clone();
    let fixture=server(move|r|{
  if r.path=="/v1/capabilities" {let mut caps=capabilities();caps["features"]=json!({"imageUploads":true,"steering":true});caps["agents"][0]["images"]=json!(true);caps["limits"]=json!({"maxPromptBytes":100000,"maxImageBytes":1048576,"maxImagesPerPrompt":8,"maxArtifactBytes":1000000});return Reply::ok(caps);}
  if r.path=="/v1/tasks?limit=100" {return Reply::ok(json!({"tasks":[]}));}
  if r.method=="POST" && r.path=="/v1/tasks" {assert_eq!(r.body["prompt"].as_str().unwrap().len(),100000);let images=r.body["attachments"].as_array().unwrap();assert_eq!(images.len(),8);let total:usize=images.iter().map(|image|base64::engine::general_purpose::STANDARD.decode(image["data"].as_str().unwrap()).unwrap().len()).sum();assert_eq!(total,1048576);assert!(r.raw_body.len()>1900000 && r.raw_body.len()<2030000);return Reply::ok(json!({"task":fixture_task(&remote,"idle",0),"commandId":uuid::Uuid::new_v4().to_string()}));}
  if r.method=="POST" && r.path.ends_with("/attachments") {let bytes=base64::engine::general_purpose::STANDARD.decode(r.body["data"].as_str().unwrap()).unwrap();let sha:String=sha2::Sha256::digest(&bytes).iter().map(|b|format!("{b:02x}")).collect();return Reply::ok(json!({"attachment":{"id":uuid::Uuid::new_v4().to_string(),"name":r.body["name"],"mimeType":"image/png","size":bytes.len(),"sha256":sha}}));}
  if r.method=="POST" && r.path.ends_with("/messages") {let prompt=r.body["prompt"].as_str().unwrap();assert!(r.raw_body.len()<604000);if r.body.get("attachmentIds").is_some(){assert_eq!(prompt,String::from_iter([' ',char::from(9),char::from(10)]));}else{assert_eq!(prompt.len(),100000);}return Reply::ok(json!({"task":fixture_task(&remote,"idle",0),"commandId":uuid::Uuid::new_v4().to_string()}));}
  if r.method=="POST" && r.path.ends_with("/steer") {assert_eq!(r.body["prompt"].as_str().unwrap().len(),100000);assert!(r.raw_body.len()<604000);let id=uuid::Uuid::new_v4().to_string();completed.lock().insert(id.clone(),json!({"id":id,"taskId":remote,"kind":"steer","status":"completed","result":{"outcome":"injected"}}));return Reply::ok(json!({"task":fixture_task(&remote,"running",0),"commandId":id}));}
  if let Some(id)=r.path.strip_prefix(&format!("/v1/tasks/{remote}/commands/")){return completed.lock().get(id).cloned().map(|command|Reply::ok(json!({"command":command}))).unwrap_or_else(||Reply::error(404));}
  if r.path.contains("/events?after="){return Reply::ok(json!({"events":[],"lastSeq":0,"hasMore":false}));}
  if r.path==format!("/v1/tasks/{remote}"){let mut task=fixture_task(&remote,if active.load(Ordering::SeqCst){"running"}else{"idle"},0);task["runtimeCapabilities"]=json!({"images":true,"steering":true,"steeringMode":"session_steering"});return Reply::ok(snapshot(task));}Reply::error(404)
 }).await;
    let (dir, store, cloud, _, _) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-key").await?;
    let (_, session) = attach(&store, &cloud, None);
    let root = dir.path().join("attachments");
    std::fs::create_dir(&root)?;
    cloud.configure_attachments(root.clone())?;
    let mut bytes = vec![0u8; 131072];
    bytes[..8].copy_from_slice(&[0x89, b'P', b'N', b'G', 13, 10, 26, 10]);
    let mut paths = Vec::new();
    for index in 0..8 {
        let name = format!("{}{index}.png", char::from(34).to_string().repeat(195));
        assert_eq!(name.len(), 200);
        let path = root.join(name);
        std::fs::write(&path, &bytes)?;
        paths.push(path.to_str().unwrap().to_owned());
    }
    let boundary = "🦀".repeat(25000);
    assert_eq!(boundary.len(), 100000);
    let too_large = "🦀".repeat(25001);
    assert!(cloud
        .prompt(&session.id, too_large.clone(), vec![])
        .await
        .is_err());
    assert!(cloud.steer(&session.id, too_large, vec![]).await.is_err());
    assert!(!fixture.requests.lock().iter().any(|r| r.method == "POST"));
    let controls = char::from(0).to_string().repeat(100000);
    cloud
        .prompt(&session.id, controls.clone(), paths.clone())
        .await?;
    cloud.prompt(&session.id, boundary.clone(), vec![]).await?;
    cloud
        .prompt(
            &session.id,
            String::from_iter([' ', char::from(9), char::from(10)]),
            vec![paths[0].clone()],
        )
        .await?;
    cloud.prompt(&session.id, controls.clone(), vec![]).await?;
    let posts = fixture
        .requests
        .lock()
        .iter()
        .filter(|r| r.method == "POST")
        .count();
    assert!(cloud
        .prompt(&session.id, "nine images".into(), vec![paths[0].clone(); 9])
        .await
        .is_err());
    let mut oversized = bytes;
    oversized.push(0);
    std::fs::write(&paths[7], oversized)?;
    assert!(cloud
        .prompt(&session.id, "over one MiB".into(), paths)
        .await
        .is_err());
    assert_eq!(
        fixture
            .requests
            .lock()
            .iter()
            .filter(|r| r.method == "POST")
            .count(),
        posts
    );
    running.store(true, Ordering::SeqCst);
    assert_eq!(
        cloud.steer(&session.id, boundary, vec![]).await?,
        "injected"
    );
    assert_eq!(
        cloud.steer(&session.id, controls, vec![]).await?,
        "injected"
    );
    assert_eq!(
        fixture
            .requests
            .lock()
            .iter()
            .filter(|r| r.method == "POST" && r.path.ends_with("/steer"))
            .count(),
        2
    );
    cloud.detach();
    Ok(())
}
#[tokio::test]
async fn managed_workspace_reads_use_durable_commands_never_sdk_or_local_fallback() -> Result<()> {
    let task = uuid::Uuid::new_v4().to_string();
    let remote = task.clone();
    let stopped = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let unavailable = stopped.clone();
    let legacy = Arc::new(AtomicUsize::new(0));
    let sdk = legacy.clone();
    let commands = Arc::new(Mutex::new(HashMap::<String, Value>::new()));
    let admitted = commands.clone();
    let patch=String::from("diff --git a/committed.rs b/committed.rs\n--- a/committed.rs\n+++ b/committed.rs\n@@ -1 +1 @@\n-old\n+committed\ndiff --git a/dirty.rs b/dirty.rs\n--- a/dirty.rs\n+++ b/dirty.rs\n@@ -1 +1 @@\n-old\n+dirty\n");
    let reviewed = patch.clone();
    let fixture=server(move|r|{
  if r.path=="/v1/capabilities"{let mut caps=capabilities();caps["features"]=json!({"workspaceCommands":true,"workspaceReview":true,"changes":false,"files":false});return Reply::ok(caps);}
  if r.path=="/v1/tasks?limit=100"{return Reply::ok(json!({"tasks":[]}));}
  if r.path.ends_with("/changes") || r.path.contains("/files?") || r.path.contains("/file?"){sdk.fetch_add(1,Ordering::SeqCst);return Reply::error(409);}
  if r.method=="POST" && r.path.ends_with("/workspace"){if unavailable.load(Ordering::SeqCst){return Reply::error(409);}let operation=r.body["operation"].as_str().unwrap();let id=uuid::Uuid::new_v4().to_string();let mut result=json!({"operation":operation,"revision":"e".repeat(40),"contentHash":"c".repeat(64)});match operation{"review"=>{result["diff"]=json!(reviewed);result["files"]=json!([{"path":"committed.rs","status":"M","additions":1,"deletions":1},{"path":"dirty.rs","status":"M","additions":1,"deletions":1}]);},"list"=>result["files"]=json!(["committed.rs","dirty.rs","nested/other.rs"]),"read"=>{assert_eq!(r.body["path"],"committed.rs");result["content"]=json!("committed text");},_=>panic!("unexpected operation; baseline fileDiff must use reviewed patch")};admitted.lock().insert(id.clone(),json!({"id":id,"taskId":remote,"kind":"workspace","status":"completed","result":{"result":result}}));return Reply::ok(json!({"task":fixture_task(&remote,"idle",0),"commandId":id}));}
  if let Some(id)=r.path.strip_prefix(&format!("/v1/tasks/{remote}/commands/")){return admitted.lock().get(id).cloned().map(|command|Reply::ok(json!({"command":command}))).unwrap_or_else(||Reply::error(404));}
  if r.path.contains("/events?after="){return Reply::ok(json!({"events":[],"lastSeq":0,"hasMore":false}));}
  if r.path==format!("/v1/tasks/{remote}"){return Reply::ok(snapshot(fixture_task(&remote,if unavailable.load(Ordering::SeqCst){"expired"}else{"idle"},0)));}Reply::error(404)
 }).await;
    let (dir, store, cloud, vault, _) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-key").await?;
    let (workspace, _) = attach(&store, &cloud, Some(&task));
    assert!(cloud.changes(&workspace.id).await.is_err());
    assert!(cloud
        .file_diff(&workspace.id, "committed.rs")
        .await
        .is_err());
    assert!(cloud.list_files(&workspace.id).await.is_err());
    assert!(commands.lock().is_empty());
    cloud.workspace_state(&workspace.id).await?;
    cloud
        .workspace_operation(&workspace.id, json!({"operation":"list"}))
        .await?;
    let before_passive = commands.lock().len();
    let files = cloud.changes(&workspace.id).await?;
    assert_eq!(files.len(), 2);
    assert_eq!(files[0].path, "committed.rs");
    assert_eq!(
        cloud.file_diff(&workspace.id, "committed.rs").await?,
        file_patch(&patch, "committed.rs")
    );
    assert_eq!(
        cloud.list_files(&workspace.id).await?,
        vec!["committed.rs", "dirty.rs", "nested/other.rs"]
    );
    assert_eq!(commands.lock().len(), before_passive);
    assert_eq!(
        cloud.read_file(&workspace.id, "committed.rs").await?,
        "committed text"
    );
    assert_eq!(legacy.load(Ordering::SeqCst), 0);
    let count = commands.lock().len();
    stopped.store(true, Ordering::SeqCst);
    assert_eq!(cloud.changes(&workspace.id).await?.len(), 2);
    assert!(cloud
        .file_diff(&workspace.id, "committed.rs")
        .await?
        .contains("+committed"));
    assert_eq!(cloud.list_files(&workspace.id).await?.len(), 3);
    assert!(cloud
        .read_file(&workspace.id, "committed.rs")
        .await
        .is_err());
    assert_eq!(commands.lock().len(), count);
    assert_eq!(legacy.load(Ordering::SeqCst), 0);
    cloud.detach();
    drop(cloud);
    drop(store);
    let reopened = Arc::new(Store::open(&dir.path().join("cloud.sqlite"))?);
    let cloud = Cloud::with_vault(
        reopened.clone(),
        Emitter {
            store: reopened.clone(),
            sink: Arc::new(|_| {}),
        },
        Admissions::default(),
        vault,
    )?;
    assert_eq!(cloud.changes(&workspace.id).await?.len(), 2);
    assert_eq!(cloud.list_files(&workspace.id).await?.len(), 3);
    assert_eq!(commands.lock().len(), count);
    assert_eq!(legacy.load(Ordering::SeqCst), 0);
    cloud.detach();
    Ok(())
}
#[test]
fn workspace_snapshot_cache_migrates_legacy_links_without_resetting_saved_identity() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("legacy.sqlite");
    let store = Arc::new(Store::open(&path)?);
    let repo = crate::Repo {
        id: "repo".into(),
        name: "Repo".into(),
        path: dir.path().to_str().unwrap().into(),
        default_branch: "main".into(),
    };
    store.add_repo(&repo)?;
    let workspace = Workspace {
        id: "legacy".into(),
        repo_id: repo.id,
        name: "Saved cloud".into(),
        branch: "main".into(),
        base_branch: "main".into(),
        path: "phantom://legacy".into(),
        status: "ready".into(),
        created_at: 1,
        title: "Keep title".into(),
        archived_at: None,
        delete_at: None,
        unread: false,
    };
    store.add_workspace(&workspace)?;
    let session = Session {
        id: "saved-session".into(),
        workspace_id: workspace.id.clone(),
        agent_id: "opencode".into(),
        acp_session_id: None,
        title: "Saved chat".into(),
        created_at: 1,
        model: Some("fixture/model".into()),
        effort: None,
        parent_session_id: None,
    };
    store.add_session(&session)?;
    let task = uuid::Uuid::new_v4().to_string();
    store.conn.lock().execute_batch("DROP VIEW cloud_hidden; DROP TABLE cloud_events; DROP TABLE cloud_commands; DROP TABLE cloud_links; CREATE TABLE cloud_links(workspace_id TEXT PRIMARY KEY,session_id TEXT UNIQUE,task_id TEXT,fingerprint TEXT NOT NULL,repository_id TEXT NOT NULL,remote_url TEXT NOT NULL,revision TEXT NOT NULL,cursor INTEGER NOT NULL DEFAULT 0,projection TEXT NOT NULL DEFAULT '{}',snapshot_seq INTEGER NOT NULL DEFAULT 0)")?;
    store.conn.lock().execute("INSERT INTO cloud_links(workspace_id,session_id,task_id,fingerprint,repository_id,remote_url,revision) VALUES('legacy','saved-session',?1,'old-scope','repo','github.com/org/repo',?2)",rusqlite::params![task,"a".repeat(40)])?;
    // An app start opens the old database.
    drop(store);
    let store = Arc::new(Store::open(&path)?);
    let vault = Arc::new(Vault::default());
    let cloud = Cloud::with_vault(
        store.clone(),
        Emitter {
            store: store.clone(),
            sink: Arc::new(|_| {}),
        },
        Admissions::default(),
        vault.clone(),
    )?;
    let link = store.cloud_link(&workspace.id)?;
    assert_eq!(link.task_id.as_deref(), Some(task.as_str()));
    assert_eq!(link.session_id.as_deref(), Some(session.id.as_str()));
    assert_eq!(link.fingerprint, "old-scope");
    assert_eq!(store.session(&session.id)?.title, "Saved chat");
    assert!(store
        .cloud_workspace_result(&workspace.id, "review")?
        .is_none());
    let review = json!({"operation":"review","revision":"a".repeat(40),"contentHash":"b".repeat(64),"files":[],"diff":""});
    store.cache_cloud_workspace_result(&workspace.id, &review)?;
    drop(cloud);
    drop(store);
    let store = Arc::new(Store::open(&path)?);
    let cloud = Cloud::with_vault(
        store.clone(),
        Emitter {
            store: store.clone(),
            sink: Arc::new(|_| {}),
        },
        Admissions::default(),
        vault.clone(),
    )?;
    assert_eq!(
        store.cloud_workspace_result(&workspace.id, "review")?,
        Some(review)
    );
    assert_eq!(
        store.cloud_link(&workspace.id)?.task_id.as_deref(),
        Some(task.as_str())
    );
    assert_eq!(vault.reads.load(Ordering::SeqCst), 0);
    cloud.detach();
    Ok(())
}
#[tokio::test]
async fn workspace_inline_budget_counts_entire_utf8_json_and_never_caches_partial_review(
) -> Result<()> {
    let task = uuid::Uuid::new_v4().to_string();
    let remote = task.clone();
    let id = uuid::Uuid::new_v4().to_string();
    let command = id.clone();
    let fixture=server(move|r|{
  if r.path=="/v1/capabilities" {let mut caps=capabilities();caps["features"]=json!({"workspaceCommands":true,"workspaceReview":true});caps["limits"]=json!({"maxWorkspaceResultBytes":1000000});return Reply::ok(caps);}
  if r.path=="/v1/tasks?limit=100" {return Reply::ok(json!({"tasks":[]}));}
  if r.method=="POST" && r.path.ends_with("/workspace"){return Reply::ok(json!({"task":fixture_task(&remote,"idle",0),"commandId":command}));}
  if r.path.ends_with(&format!("/commands/{command}")){return Reply::ok(json!({"command":{"id":command,"taskId":remote,"kind":"workspace","status":"completed","result":{"result":{"operation":"review","revision":"a".repeat(40),"contentHash":"b".repeat(64),"files":[],"diff":"x".repeat(1000000)}}}}));}Reply::error(404)
 }).await;
    let (_dir, store, cloud, _, _) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-key").await?;
    let (workspace, _) = attach(&store, &cloud, Some(&task));
    let result = cloud.workspace_state(&workspace.id).await;
    assert!(
        result.is_err(),
        "inline budget includes the whole serialized UTF-8 result, not just diff bytes"
    );
    assert!(store
        .cloud_workspace_result(&workspace.id, "review")?
        .is_none());
    assert!(cloud.changes(&workspace.id).await.is_err());
    assert_eq!(
        fixture
            .requests
            .lock()
            .iter()
            .filter(|r| r.method == "POST")
            .count(),
        1
    );
    cloud.detach();
    Ok(())
}
#[tokio::test]
async fn published_inline_workspace_results_prime_passive_cache_atomically_with_cursor(
) -> Result<()> {
    let fixture = server(|r| {
        if r.path == "/v1/capabilities" {
            Reply::ok(capabilities())
        } else if r.path == "/v1/tasks?limit=100" {
            Reply::ok(json!({"tasks":[]}))
        } else {
            Reply::error(409)
        }
    })
    .await;
    let (_dir, store, cloud, _, _) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-key").await?;
    let task = uuid::Uuid::new_v4().to_string();
    let (workspace, _) = attach(&store, &cloud, Some(&task));
    let link = store.cloud_link(&workspace.id)?;
    let event = |seq, result: Value| RemoteEvent {
        schema_version: 1,
        id: format!("result-{seq}"),
        task_id: task.clone(),
        seq,
        turn_id: None,
        ts: "2026-10-31T00:00:00Z".into(),
        kind: "workspace_result".into(),
        payload: json!({"result":result}),
    };
    let review = json!({"operation":"review","revision":"a".repeat(40),"contentHash":"b".repeat(64),"files":[{"path":"src/main.rs","status":"M","additions":1,"deletions":1}],"diff":"recorded patch"});
    let listing = json!({"operation":"list","revision":"a".repeat(40),"contentHash":"b".repeat(64),"files":["src/main.rs"]});
    assert!(store
        .cloud_cache_page(
            &link,
            &[event(1, review.clone()), event(3, listing.clone())]
        )
        .is_err());
    assert!(store
        .cloud_workspace_result(&workspace.id, "review")?
        .is_none());
    assert_eq!(store.cloud_link(&workspace.id)?.cursor, 0);
    let page = [event(1, review), event(2, listing)];
    store.cloud_cache_page(&link, &page)?;
    assert!(store.cloud_cache_page(&link, &page)?.is_empty());
    assert_eq!(cloud.changes(&workspace.id).await?[0].path, "src/main.rs");
    assert_eq!(cloud.list_files(&workspace.id).await?, vec!["src/main.rs"]);
    assert_eq!(store.cloud_link(&workspace.id)?.cursor, 2);
    assert!(!fixture.requests.lock().iter().any(|r| r.method != "GET"));
    cloud.detach();
    Ok(())
}
#[tokio::test]
async fn allocation_admission_errors_are_explicit_without_retry_timeout_or_task_replacement(
) -> Result<()> {
    let expired = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let ending = expired.clone();
    let fixture=server(move|r|{
  if r.path=="/v1/capabilities"{return Reply::ok(capabilities());}
  if r.path=="/v1/tasks?limit=100"{return Reply::ok(json!({"tasks":[]}));}
  if r.method=="POST" && r.path.ends_with("/messages"){let expired=ending.load(Ordering::SeqCst);return Reply{status:if expired{410}else{409},body:json!({"error":{"code":if expired{"execution_allocation_expired"}else{"execution_allocation_ending"},"message":"must-not-echo-private-server-message"}}),drop:false};}Reply::error(404)
 }).await;
    let (_dir, store, cloud, _, events) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-key").await?;
    let task = uuid::Uuid::new_v4().to_string();
    let (workspace, session) = attach(&store, &cloud, Some(&task));
    for (is_expired, code) in [
        (false, "execution_allocation_ending"),
        (true, "execution_allocation_expired"),
    ] {
        expired.store(is_expired, Ordering::SeqCst);
        let error = cloud
            .prompt(&session.id, "explicit follow-up".into(), vec![])
            .await
            .unwrap_err()
            .to_string();
        assert!(
            error.contains(code) && error.contains("history"),
            "allocation admission needs explicit retained-history context"
        );
        assert!(!error.contains("must-not-echo"));
        assert_eq!(
            store.cloud_link(&workspace.id)?.task_id.as_deref(),
            Some(task.as_str())
        );
    }
    assert_eq!(
        fixture
            .requests
            .lock()
            .iter()
            .filter(|r| r.method == "POST")
            .count(),
        2
    );
    assert!(!fixture
        .requests
        .lock()
        .iter()
        .any(|r| r.path.ends_with("/cancel") || r.method == "POST" && r.path == "/v1/tasks"));
    assert!(!events.lock().iter().any(|e| e["type"] == "turnEnd"));
    cloud.detach();
    Ok(())
}

#[tokio::test]
async fn a_finished_task_that_keeps_its_state_after_its_end_is_not_an_error() -> Result<()> {
    let fixture = server(|r| {
        if r.path == "/v1/capabilities" {
            Reply::ok(capabilities())
        } else if r.path == "/v1/tasks?limit=100" {
            Reply::ok(json!({"tasks":[]}))
        } else {
            Reply::error(409)
        }
    })
    .await;
    for reason in [
        "execution_allocation_expired",
        "runner_lease_expired",
        "runner_stopped",
    ] {
        let (_dir, store, cloud, _, _) = setup(&fixture.endpoint);
        cloud.connect_key("tenant-key").await?;
        let task = uuid::Uuid::new_v4().to_string();
        let (workspace, session) = attach(&store, &cloud, Some(&task));
        let link = store.cloud_link(&workspace.id)?;
        let event = |seq, kind: &str, turn: Option<String>, payload: Value| RemoteEvent {
            schema_version: 1,
            id: format!("{reason}-{seq}"),
            task_id: task.clone(),
            seq,
            turn_id: turn,
            ts: "2026-10-31T00:00:00Z".into(),
            kind: kind.into(),
            payload,
        };
        store.cloud_cache_page(
            &link,
            &[
                event(
                    1,
                    "turn_completed",
                    Some("completed-turn".into()),
                    json!({"stopReason":"end_turn"}),
                ),
                event(2, "status", None, json!({"status":"idle","reason":reason})),
                event(
                    3,
                    "status",
                    None,
                    json!({"status":"idle","reason":"sandbox_released"}),
                ),
            ],
        )?;
        let history = cloud.events(&session.id)?;
        assert_eq!(
            history.iter().filter(|e| e["type"] == "turnEnd").count(),
            1,
            "{reason}"
        );
        for state in history.iter().filter(|e| e["type"] == "sessionState") {
            assert_eq!(state["state"], "idle", "{reason}");
            assert!(state["error"].is_null(), "{reason}");
        }
        let cached = store.cloud_link(&workspace.id)?;
        assert_eq!(cached.projection["task"]["status"], "idle", "{reason}");
        cloud.detach();
    }
    Ok(())
}

#[tokio::test]
async fn allocation_only_expiry_preserves_completed_turn_and_cached_availability_reason(
) -> Result<()> {
    let fixture = server(|r| {
        if r.path == "/v1/capabilities" {
            Reply::ok(capabilities())
        } else if r.path == "/v1/tasks?limit=100" {
            Reply::ok(json!({"tasks":[]}))
        } else {
            Reply::error(409)
        }
    })
    .await;
    let (_dir, store, cloud, _, events) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-key").await?;
    let task = uuid::Uuid::new_v4().to_string();
    let (workspace, session) = attach(&store, &cloud, Some(&task));
    let link = store.cloud_link(&workspace.id)?;
    let deadline = crate::store::now() - 1000;
    let event = |seq, kind: &str, turn: Option<String>, payload: Value| RemoteEvent {
        schema_version: 1,
        id: format!("allocation-{seq}"),
        task_id: task.clone(),
        seq,
        turn_id: turn,
        ts: "2026-10-31T00:00:00Z".into(),
        kind: kind.into(),
        payload,
    };
    store.cloud_cache_page(&link,&[event(1,"turn_completed",Some("completed-turn".into()),json!({"stopReason":"end_turn"})),event(2,"status",None,json!({"status":"idle","availabilityReason":"execution_allocation_expired","executionExpiresAt":deadline})),event(3,"error",None,json!({"code":"resume_unavailable","message":"allocation no longer retained"}))])?;
    let history = cloud.events(&session.id)?;
    let turns: Vec<_> = history.iter().filter(|e| e["type"] == "turnEnd").collect();
    assert_eq!(
        turns.len(),
        1,
        "allocation-only interruption must not replace a completed turn outcome"
    );
    assert_eq!(turns[0]["stopReason"], "end_turn");
    let cached = store.cloud_link(&workspace.id)?;
    assert_eq!(
        cached.projection["task"]["status"], "interrupted",
        "legacy unavailable error must update cached availability without altering turn outcome"
    );
    assert_eq!(
        cached.projection["task"]["availabilityReason"],
        "execution_allocation_expired"
    );
    assert_eq!(cached.projection["task"]["executionExpiresAt"], deadline);
    assert!(history.last().unwrap()["error"]
        .as_str()
        .is_some_and(|text| text.contains("allocation") && text.contains("history")));
    store.cloud_cache_page(
        &link,
        &[event(
            4,
            "interrupted",
            None,
            json!({"reason":"execution_allocation_expired"}),
        )],
    )?;
    assert_eq!(
        cloud
            .events(&session.id)?
            .iter()
            .filter(|e| e["type"] == "turnEnd")
            .count(),
        1
    );
    events.lock().clear();
    assert!(cloud.connect(&session.id).await.is_err());
    assert!(events.lock().iter().any(|e| e["type"] == "sessionState"
        && e["error"]
            .as_str()
            .is_some_and(|text| text.contains("allocation") && text.contains("history"))));
    assert!(!events.lock().iter().any(|e| e["type"] == "turnEnd"));
    assert!(!fixture.requests.lock().iter().any(|r| r.method != "GET"));
    cloud.detach();
    Ok(())
}
#[test]
fn diff_paths_handle_unicode_tabs_renames_and_deletions() {
    let diff = "diff --git a/old b/new\nsimilarity index 90%\nrename from old\nrename to new\n--- a/old\n+++ b/new\n@@ -1 +1 @@\n-old\n+new\ndiff --git \"a/na\\303\\257ve\\tname\" \"b/na\\303\\257ve\\tname\"\n--- \"a/na\\303\\257ve\\tname\"\n+++ \"b/na\\303\\257ve\\tname\"\n@@ -1 +1 @@\n-x\n+y\ndiff --git a/gone b/gone\ndeleted file mode 100644\n--- a/gone\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone\n";
    assert!(file_patch(diff, "new").contains("rename to new"));
    assert!(file_patch(diff, "naïve\tname").contains("+y"));
    assert!(file_patch(diff, "gone").contains("deleted file mode"));
    assert!(file_patch(diff, "missing").is_empty());
    for path in [
        "../secret",
        "/etc/passwd",
        "nested/../secret",
        "a\\b",
        "a\0b",
    ] {
        assert!(!safe_relative_path(path));
    }
}

#[tokio::test]
async fn cache_projects_pending_and_usage_atomically_and_deduplicates_cost() -> Result<()> {
    let fixture = server(|r| {
        if r.path == "/v1/capabilities" {
            Reply::ok(capabilities())
        } else if r.path == "/v1/tasks?limit=100" {
            Reply::ok(json!({"tasks":[]}))
        } else {
            Reply::error(404)
        }
    })
    .await;
    let (_dir, store, cloud, _, _) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-secret").await?;
    let task = uuid::Uuid::new_v4().to_string();
    let (_, session) = attach(&store, &cloud, Some(&task));
    let link = store.cloud_link("workspace")?;
    let event = |seq, kind: &str, payload: Value| RemoteEvent {
        schema_version: 1,
        id: format!("e{seq}"),
        task_id: task.clone(),
        seq,
        turn_id: None,
        ts: "2026-10-30T12:00:00.123Z".into(),
        kind: kind.into(),
        payload,
    };
    let question = event(
        1,
        "question",
        json!({"id":"q","version":2,"schema":{"type":"object"},"message":"Choose","acpRequest":{}}),
    );
    let usage = event(
        2,
        "usage",
        json!({"inputTokens":100,"cachedTokens":10,"outputTokens":20,"costUsd":0.05,"model":"fixture/model"}),
    );
    store.cloud_cache_page(&link, &[question.clone(), usage.clone()])?;
    assert_eq!(
        store.cloud_link("workspace")?.projection["pendingRequests"][0]["id"],
        "q"
    );
    assert_eq!(store.usage_since(0)?.len(), 1);
    assert_eq!(store.usage_since(0)?[0].cost_usd, Some(0.05));
    store.cloud_cache_page(&link, &[question, usage])?;
    assert_eq!(store.usage_since(0)?.len(), 1);
    let resolved = event(3, "resolved", json!({"requestId":"q","kind":"question"}));
    store.cloud_cache_page(&link, &[resolved])?;
    assert!(store.cloud_link("workspace")?.projection["pendingRequests"]
        .as_array()
        .unwrap()
        .is_empty());
    assert_eq!(cloud.events(&session.id)?[1]["usage"]["cost"], 0.05);
    cloud.detach();
    Ok(())
}

/// The end of a turn is the end of what it had asked, also when the cloud says nothing of each question.
#[tokio::test]
async fn a_question_ends_with_its_turn_and_does_not_come_back() -> Result<()> {
    for end in ["turn_completed", "turn_failed", "cancelled", "interrupted"] {
        let remote = uuid::Uuid::new_v4().to_string();
        let events = Arc::new(Mutex::new(Vec::<Value>::new()));
        // While the cloud answers with its events, but not with the task itself.
        let (task, list) = (remote.clone(), events.clone());
        let server = server(move |r| {
            let events = list.lock();
            if r.path == "/v1/capabilities" {
                return Reply::ok(capabilities());
            }
            if r.path == "/v1/tasks?limit=100" {
                return Reply::ok(json!({"tasks":[]}));
            }
            match r.path.strip_prefix(&format!("/v1/tasks/{task}/events?after=")) {
                Some(after) => Reply::ok(
                    json!({"events":events[after.parse().unwrap()..],"lastSeq":events.len(),"hasMore":false}),
                ),
                None => Reply::error(503),
            }
        })
        .await;
        let add = |kind: &str, turn: &str, payload: Value| {
            let mut events = events.lock();
            let seq = events.len() + 1;
            events.push(json!({"schemaVersion":1,"id":format!("e{seq}"),"taskId":remote,"seq":seq,"turnId":turn,"ts":"2026-10-30T12:00:00.123Z","type":kind,"payload":payload}));
        };
        let ask = |id: &str| json!({"request":{"id":id,"version":1,"message":"Choose?","schema":{"type":"object"},"options":[],"acpRequest":{}}});
        let (_dir, store, cloud, vault, seen) = setup(&server.endpoint);
        cloud.connect_key("tenant-secret").await?;
        attach(&store, &cloud, Some(&remote));
        store.conn.lock().execute(
            "UPDATE cloud_links SET projection=?1",
            [json!({"task":{"id":remote,"status":"running"}}).to_string()],
        )?;
        let read = || async {
            let link = cloud.session_link("session").unwrap();
            assert!(cloud.sync_once(&link, false).await.is_err());
        };
        let open_now = || {
            let projection = store.cloud_link("workspace").unwrap().projection;
            let open = projection["pendingRequests"].as_array().unwrap().iter();
            open.map(|r| r["id"].as_str().unwrap().to_owned())
                .collect::<Vec<_>>()
        };
        add("question", "one", ask("q1"));
        add("permission", "one", ask("p1"));
        read().await;
        assert_eq!(open_now(), ["q1", "p1"], "{end}");
        add(end, "one", json!({}));
        read().await;
        assert!(open_now().is_empty(), "{end}");
        // The open chat hears of it at once.
        let closed: Vec<_> = seen
            .lock()
            .iter()
            .filter(|e| e["type"] == "questionResolved" || e["type"] == "permissionResolved")
            .map(|e| json!([e["type"], e["requestId"]]))
            .collect();
        assert_eq!(
            closed,
            [
                json!(["questionResolved", "q1"]),
                json!(["permissionResolved", "p1"])
            ],
            "{end}"
        );
        // The first turn ends once more, in old chats, when the next one has asked already.
        add("question", "two", ask("q2"));
        add(end, "one", json!({}));
        read().await;
        assert_eq!(open_now(), ["q2"], "{end}");
        cloud.detach();
        // The app starts again, without the cloud: only the open question is there.
        let (again, seen) = open(&store, &vault)?;
        assert!(again.connect("session").await.is_err());
        let asked: Vec<_> = seen
            .lock()
            .iter()
            .filter(|e| e["type"] == "question" || e["type"] == "permissionRequest")
            .map(|e| e["requestId"].clone())
            .collect();
        assert_eq!(asked, ["q2"], "{end}");
        again.detach();
        let requests = server.requests.lock();
        assert!(requests.iter().all(|r| r.method == "GET"), "never answered");
    }
    Ok(())
}

/// Caches one `usage` event per payload, each page twice, and returns what is
/// stored, after checking that the UI's event says the same.
async fn recorded_usage(payloads: &[Value]) -> Result<Vec<crate::store::UsageRecord>> {
    let fixture = server(|r| match r.path.as_str() {
        "/v1/capabilities" => Reply::ok(capabilities()),
        "/v1/tasks?limit=100" => Reply::ok(json!({"tasks":[]})),
        _ => Reply::error(404),
    })
    .await;
    let (_dir, store, cloud, _, _) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-secret").await?;
    let task = uuid::Uuid::new_v4().to_string();
    let (_, session) = attach(&store, &cloud, Some(&task));
    let link = store.cloud_link("workspace")?;
    let page: Vec<_> = (1..)
        .zip(payloads)
        .map(|(seq, payload)| RemoteEvent {
            schema_version: 1,
            id: format!("e{seq}"),
            task_id: task.clone(),
            seq,
            turn_id: None,
            ts: "2026-12-25T12:00:00Z".into(),
            kind: "usage".into(),
            payload: payload.clone(),
        })
        .collect();
    let emitted = store.cloud_cache_page(&link, &page)?;
    assert!(store.cloud_cache_page(&link, &page)?.is_empty());
    let rows = store.usage_since(0)?;
    assert_eq!(rows.len(), payloads.len(), "one row per finished turn");
    let history = cloud.events(&session.id)?;
    for (n, row) in rows.iter().enumerate() {
        let priced = serde_json::to_value(crate::usage::price(row.clone()))?;
        assert_eq!(emitted[n].1["usage"], priced, "{}", payloads[n]);
        assert_eq!(history[n]["usage"], priced, "{}", payloads[n]);
    }
    cloud.detach();
    Ok(rows)
}

#[tokio::test]
async fn usage_counts_all_tokens_under_new_and_old_names() -> Result<()> {
    // Payload, then the input, cached and output tokens it stands for.
    let cases = [
        // The new names. Input is without cached tokens, output without thoughts.
        (json!({"inputTokens":193,"cachedReadTokens":23936,"cachedWriteTokens":40,"outputTokens":5,"thoughtTokens":7}), (193, 23976, 12)),
        // Only the old name.
        (json!({"inputTokens":100,"cachedTokens":10,"outputTokens":20}), (100, 10, 20)),
        // Both: the old number is not added, not even to a new 0.
        (json!({"inputTokens":1,"cachedTokens":30,"cachedReadTokens":20,"cachedWriteTokens":5,"outputTokens":2}), (1, 25, 2)),
        (json!({"cachedTokens":30,"cachedReadTokens":0}), (0, 0, 0)),
        // One of the two cached numbers, alone and next to the old one.
        (json!({"cachedReadTokens":20}), (0, 20, 0)),
        (json!({"cachedWriteTokens":5}), (0, 5, 0)),
        (json!({"cachedTokens":30,"cachedReadTokens":20}), (0, 20, 0)),
        (json!({"cachedTokens":30,"cachedWriteTokens":5}), (0, 5, 0)),
        // `null` is a missing number.
        (json!({"cachedTokens":30,"cachedReadTokens":null,"cachedWriteTokens":null}), (0, 30, 0)),
        (json!({"cachedTokens":30,"cachedReadTokens":null,"cachedWriteTokens":5}), (0, 5, 0)),
        // Thoughts without other output.
        (json!({"thoughtTokens":7}), (0, 0, 7)),
        // Negative and wrong values count as 0; the valid ones next to them stay.
        (json!({"inputTokens":-1,"cachedReadTokens":-5,"cachedWriteTokens":4,"outputTokens":-3,"thoughtTokens":2}), (0, 4, 2)),
        (json!({"inputTokens":"9","cachedReadTokens":"5","cachedWriteTokens":[4],"outputTokens":3,"thoughtTokens":1.5}), (0, 0, 3)),
        (json!({"cachedTokens":30,"cachedReadTokens":"5"}), (0, 0, 0)),
        (json!({}), (0, 0, 0)),
        // A sum stops at the largest number instead of overflowing.
        (json!({"cachedReadTokens":i64::MAX,"cachedWriteTokens":1,"outputTokens":i64::MAX,"thoughtTokens":i64::MAX}), (0, i64::MAX, i64::MAX)),
    ];
    let payloads: Vec<_> = cases.iter().map(|(payload, _)| payload.clone()).collect();
    let wrong: Vec<_> = recorded_usage(&payloads)
        .await?
        .iter()
        .map(|row| (row.input_tokens, row.cached_tokens, row.output_tokens))
        .zip(&cases)
        .filter(|(counted, (_, expected))| counted != expected)
        .map(|(counted, (payload, expected))| format!("{payload}: {counted:?}, not {expected:?}"))
        .collect();
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    Ok(())
}

#[tokio::test]
async fn usage_takes_a_reported_cost_only_in_dollars() -> Result<()> {
    let cases = [
        (json!({"cost":{"amount":0.25,"currency":"USD"}}), Some(0.25)),
        (json!({"cost":{"amount":0.25,"currency":"usd"}}), Some(0.25)),
        (json!({"cost":{"amount":0,"currency":"USD"}}), Some(0.0)),
        // Only the old name, and both: never added.
        (json!({"costUsd":0.05}), Some(0.05)),
        (json!({"cost":null,"costUsd":0.05}), Some(0.05)),
        (json!({"cost":{"amount":0.25,"currency":"USD"},"costUsd":0.05}), Some(0.25)),
        // Another or no currency is never taken as dollars.
        (json!({"cost":{"amount":0.25,"currency":"EUR"}}), None),
        (json!({"cost":{"amount":0.25,"currency":"EUR"},"costUsd":0.05}), Some(0.05)),
        (json!({"cost":{"amount":0.25}}), None),
        (json!({"cost":{"amount":0.25,"currency":840}}), None),
        // Negative and wrong values are no reported cost.
        (json!({"cost":{"amount":-0.25,"currency":"USD"}}), None),
        (json!({"cost":{"amount":"0.25","currency":"USD"}}), None),
        (json!({"cost":{"currency":"USD"}}), None),
        (json!({"cost":0.25}), None),
        (json!({"costUsd":-0.05}), None),
        (json!({}), None),
    ];
    let payloads: Vec<_> = cases.iter().map(|(payload, _)| payload.clone()).collect();
    let wrong: Vec<_> = recorded_usage(&payloads)
        .await?
        .iter()
        .map(|row| row.cost_usd)
        .zip(&cases)
        .filter(|(cost, (_, expected))| cost != expected)
        .map(|(cost, (payload, expected))| format!("{payload}: {cost:?}, not {expected:?}"))
        .collect();
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    Ok(())
}

#[tokio::test]
async fn estimated_cost_of_a_cloud_turn_includes_cached_and_thought_tokens() -> Result<()> {
    let tokens = json!({"model":"gpt-6-luna","inputTokens":193,"cachedReadTokens":23936,"outputTokens":5,"thoughtTokens":7});
    let mut euros = tokens.clone();
    euros["cost"] = json!({"amount":9.0,"currency":"EUR"});
    let price = crate::usage::catalog_price("gpt-6-luna").unwrap();
    let expected =
        (193.0 * price.input + 23936.0 * price.cached_input + 12.0 * price.output) / 1_000_000.0;
    for row in recorded_usage(&[tokens, euros]).await? {
        let priced = crate::usage::price(row);
        assert!(priced.estimated);
        let cost = priced.cost.unwrap();
        assert!((cost - expected).abs() < 1e-12, "{cost}, not {expected}");
    }
    Ok(())
}

#[tokio::test]
async fn admission_refusals_are_definite_and_free_the_chat() -> Result<()> {
    for (status, code, text) in [
        (
            429,
            "project_budget_exhausted",
            "Suneiro Cloud is full right now; try again later (Suneiro Cloud project_budget_exhausted, HTTP 429)",
        ),
        (
            429,
            "daily_limit",
            "You've used all your cloud turns of the last 24 hours. Each turn comes back 24 hours after you used it. No plan has more turns (Suneiro Cloud daily_limit, HTTP 429)",
        ),
        (
            429,
            "concurrency_limit",
            "You already run as many cloud tasks as you can at once. Wait for one to finish, or stop one (Suneiro Cloud concurrency_limit, HTTP 429)",
        ),
        (
            429,
            "concurrency_limit",
            "You hold the most cloud tasks you can (5), running and finished together. A finished task counts until its time is over, up to about two and a half hours after you created it. Continue in one of them, or try again later (Suneiro Cloud concurrency_limit, HTTP 429)",
        ),
        (409, "admission_paused", "paused"),
        (403, "cloud_invite_required", "not open for this account yet"),
        (
            403,
            "email_verification_required",
            "Verify your email address (check your inbox for the link), then sign in again (Suneiro Cloud email_verification_required, HTTP 403)",
        ),
        (402, "plan_required", "(Suneiro Cloud plan_required, HTTP 402)"),
        (
            402,
            "plan_limit_reached",
            "A limit of your Suneiro Cloud plan is reached (Suneiro Cloud plan_limit_reached, HTTP 402)",
        ),
        (
            429,
            "repository_refs_rate_limited",
            "Too many repository checks. Try again in a minute.",
        ),
    ] {
        // Only the refusal for held sandboxes has details (Phantom principals.ts).
        let details = if text.starts_with("You hold") {
            json!({"limit":"sandboxes","used":5,"allowed":5})
        } else {
            Value::Null
        };
        let fixture = server(move |r| {
            if r.path == "/v1/capabilities" {
                return Reply::ok(capabilities());
            }
            if r.path == "/v1/tasks?limit=100" {
                return Reply::ok(json!({"tasks":[]}));
            }
            if r.method == "POST" && r.path == "/v1/tasks" {
                return Reply {
                    status,
                    body: json!({"error":{"code":code,"message":"server text is not shown","details":details}}),
                    drop: false,
                };
            }
            Reply::error(404)
        })
        .await;
        let (_dir, store, cloud, _, _) = setup(&fixture.endpoint);
        cloud.connect_key("tenant-secret").await?;
        let (_, session) = attach(&store, &cloud, None);
        let error = cloud
            .prompt(&session.id, "do work".into(), vec![])
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains(text), "{code}: {error}");
        assert!(!error.contains("server text"), "{code}: {error}");
        assert!(!cloud.is_running(&session.id), "{code} kept the chat busy");
        let open: i64 = store.conn.lock().query_row(
            "SELECT COUNT(*) FROM cloud_commands WHERE state IN ('pending','uncertain')",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(open, 0, "{code} left a command to reconcile");
        // The chat accepts the next attempt instead of "agent is still working".
        let again = cloud
            .prompt(&session.id, "do work".into(), vec![])
            .await
            .unwrap_err()
            .to_string();
        assert!(again.contains(text), "{code}: {again}");
        let posts = fixture
            .requests
            .lock()
            .iter()
            .filter(|r| r.method == "POST" && r.path == "/v1/tasks")
            .count();
        assert_eq!(posts, 2);
    }
    Ok(())
}

#[tokio::test]
async fn first_message_refused_by_the_repository_check_limit_leaves_the_chat_usable() -> Result<()>
{
    let id = uuid::Uuid::new_v4().to_string();
    let remote = id.clone();
    let refused = std::sync::atomic::AtomicBool::new(false);
    let fixture = server(move |r| {
        if r.path == "/v1/capabilities" {
            return Reply::ok(capabilities());
        }
        if r.path == "/v1/tasks?limit=100" {
            return Reply::ok(json!({"tasks":[]}));
        }
        if r.method == "POST" && r.path == "/v1/tasks" {
            if !refused.swap(true, Ordering::SeqCst) {
                return Reply {
                    status: 429,
                    body: json!({"error":{"code":"repository_refs_rate_limited","message":"server text is not shown","details":{"retryAfterSeconds":60}}}),
                    drop: false,
                };
            }
            return Reply::ok(
                json!({"task":fixture_task(&remote,"queued",0),"commandId":"command"}),
            );
        }
        // Nothing was stored for the refused message, so asking for it finds nothing.
        Reply::error(404)
    })
    .await;
    let (_dir, store, cloud, _, _) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-secret").await?;
    let (_, session) = attach(&store, &cloud, None);
    let states = || -> Result<Vec<String>> {
        let conn = store.conn.lock();
        let mut stmt = conn.prepare("SELECT state FROM cloud_commands ORDER BY rowid")?;
        let rows = stmt.query_map([], |r| r.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    };

    let error = cloud
        .prompt(&session.id, "first".into(), vec![])
        .await
        .unwrap_err()
        .to_string();
    assert_eq!(states()?, ["rejected"], "{error}");
    assert!(!cloud.is_running(&session.id));
    assert_eq!(
        error,
        "Too many repository checks. Try again in a minute. (Suneiro Cloud repository_refs_rate_limited, HTTP 429); the command was not accepted."
    );

    cloud.prompt(&session.id, "second".into(), vec![]).await?;
    assert_eq!(states()?, ["rejected", "accepted"]);
    assert_eq!(
        store.cloud_link("workspace")?.task_id.as_deref(),
        Some(id.as_str())
    );
    let prompts: Vec<_> = fixture
        .requests
        .lock()
        .iter()
        .filter(|r| r.method == "POST" && r.path == "/v1/tasks")
        .map(|r| r.body["prompt"].clone())
        .collect();
    assert_eq!(prompts, ["first", "second"], "nothing is sent again");
    cloud.detach();
    Ok(())
}
/// Codex can't plan in Suneiro Cloud: with `plan: true` its task fails at the start. The draft keeps the choice for another agent.
#[tokio::test]
async fn a_codex_draft_never_plans_and_another_agent_does() -> Result<()> {
    for (agent, plans) in [("codex", false), ("opencode", true)] {
        let task = uuid::Uuid::new_v4().to_string();
        let fixture = server(move |r| {
            if r.path == "/v1/capabilities" {
                let mut caps = capabilities();
                let mut codex = caps["agents"][0].clone();
                codex["family"] = json!("codex");
                caps["agents"].as_array_mut().unwrap().push(codex);
                return Reply::ok(caps);
            }
            if r.path == "/v1/tasks?limit=100" {
                return Reply::ok(json!({"tasks":[]}));
            }
            if r.path.contains("/events?after=") {
                return Reply::ok(json!({"events":[],"lastSeq":0,"hasMore":false}));
            }
            let task = fixture_task(&task, "queued", 0);
            if r.method == "GET" {
                return Reply::ok(snapshot(task));
            }
            Reply::ok(json!({"task":task,"commandId":"command"}))
        })
        .await;
        let (_dir, store, cloud, _, events) = setup(&fixture.endpoint);
        cloud.connect_key("tenant-key").await?;
        attach(&store, &cloud, None);
        store
            .conn
            .lock()
            .execute("UPDATE sessions SET agent_id=?1", [agent])?;
        // "Default to plan mode in new chats", or the draft's own switch.
        store.set_setting("cloud_plan:session", "true")?;
        cloud.connect("session").await?;
        let modes: Vec<_> = events
            .lock()
            .iter()
            .filter(|e| e["type"] == "sessionMode")
            .map(|e| e["plan"].clone())
            .collect();
        assert_eq!(modes, [json!(plans)], "{agent}: what the app shows");
        cloud.prompt("session", "do work".into(), vec![]).await?;
        let sent = fixture
            .requests
            .lock()
            .iter()
            .find(|r| r.method == "POST" && r.path == "/v1/tasks")
            .cloned()
            .unwrap();
        assert_eq!(sent.body["agent"]["plan"], plans, "{agent}: what is sent");
        cloud.detach();
    }
    Ok(())
}
