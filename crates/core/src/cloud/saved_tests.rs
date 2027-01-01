//! The last saved changes: which ones, that they are what was stored, and that nothing but reading happens.
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};

const DIFF: &str = "diff --git a/über uns.md b/über uns.md\r\n+no newline at the end";
const FIRST: &str = "aaaaaaaa-0000-4000-8000-000000000001";
const SECOND: &str = "aaaaaaaa-0000-4000-8000-000000000002";

fn hash(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
fn artifact(command: &str, saved_at: &str, bytes: &[u8]) -> Value {
    json!({"id":uuid::Uuid::new_v4().to_string(),"name":format!("{command}.changes.diff"),"kind":"diff","contentType":"text/x-diff","size":bytes.len(),"sha256":hash(bytes),"createdAt":saved_at})
}
type Stored = Arc<Mutex<HashMap<String, Vec<u8>>>>;
type Next = Arc<Mutex<Option<(Value, Vec<u8>)>>>;
struct Saved {
    _dir: tempfile::TempDir,
    store: Arc<Store>,
    cloud: Arc<Cloud>,
    fixture: Server,
    task: Arc<Mutex<Value>>,
    features: Arc<Mutex<Value>>,
    /// What an artifact's address answers; without an entry 404.
    stored: Stored,
    /// Every artifact is listed, but not kept any more.
    expired: Arc<std::sync::atomic::AtomicBool>,
    /// Replaces what is there as soon as one that is gone is asked for.
    next: Next,
}
impl Saved {
    fn save(&self, artifacts: Vec<(Value, &[u8])>) {
        let mut stored = self.stored.lock();
        stored.clear();
        let mut list = Vec::new();
        for (artifact, bytes) in artifacts {
            stored.insert(artifact["id"].as_str().unwrap().into(), bytes.to_vec());
            list.push(artifact);
        }
        self.task.lock()["artifacts"] = json!(list);
    }
    fn asked(&self, of: &str) -> usize {
        let requests = self.fixture.requests.lock();
        requests.iter().filter(|r| r.path.contains(of)).count()
    }
    async fn read(&self) -> Result<Option<Value>> {
        let saved = self.cloud.saved_changes("workspace", None).await?;
        Ok(saved.map(|s| serde_json::to_value(s).unwrap()))
    }
}
/// A task with two turns: the first is over, the second runs.
async fn saved() -> Result<Saved> {
    let id = uuid::Uuid::new_v4().to_string();
    let mut value = fixture_task(&id, "running", 0);
    value["turns"] = json!([
        {"id":"t1","commandId":FIRST,"outcome":"completed","createdAt":"2026-12-01T10:00:00.000Z","completedAt":"2026-12-01T10:08:00.000Z"},
        {"id":"t2","commandId":SECOND,"outcome":"running","createdAt":"2026-12-01T10:20:00.000Z"}
    ]);
    let task = Arc::new(Mutex::new(value));
    let features = Arc::new(Mutex::new(json!({"savedChanges":true})));
    let stored: Stored = Arc::default();
    let expired = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let (tasks, offered, bytes, gone) = (
        task.clone(),
        features.clone(),
        stored.clone(),
        expired.clone(),
    );
    let next = Next::default();
    let replacing = next.clone();
    let remote = id.clone();
    let fixture = server(move |r| {
        if r.path == "/v1/capabilities" {
            let mut caps = capabilities();
            caps["features"] = offered.lock().clone();
            return Reply::ok(caps);
        }
        if r.path == "/v1/tasks?limit=100" {
            return Reply::ok(json!({"tasks":[]}));
        }
        if r.path == format!("/v1/tasks/{remote}") {
            return Reply::ok(snapshot(tasks.lock().clone()));
        }
        if let Some(id) = r
            .path
            .strip_prefix(&format!("/v1/tasks/{remote}/artifacts/"))
        {
            if gone.load(Ordering::SeqCst) {
                return Reply {
                    status: 410,
                    body: json!({"error":{"code":"artifact_expired","message":"internal"}}),
                    drop: false,
                };
            }
            if let Some(b) = bytes.lock().get(id) {
                return Reply::ok(
                    json!({"$binary":STANDARD.encode(b),"$mime":"application/octet-stream"}),
                );
            }
            if let Some((new, b)) = replacing.lock().take() {
                bytes.lock().insert(new["id"].as_str().unwrap().into(), b);
                tasks.lock()["artifacts"] = json!([new]);
            }
            return Reply {
                status: 404,
                body: json!({"error":{"code":"not_found","message":"internal"}}),
                drop: false,
            };
        }
        Reply::error(404)
    })
    .await;
    let (_dir, store, cloud, _, _) = setup(&fixture.endpoint);
    cloud.connect_key("tenant-secret").await?;
    attach(&store, &cloud, Some(&id));
    Ok(Saved {
        _dir,
        store,
        cloud,
        fixture,
        task,
        features,
        stored,
        expired,
        next,
    })
}

/// A task in two repositories: each saved diff is the one of its repository, and the task's event names the added one.
#[tokio::test]
async fn each_repository_of_a_task_has_its_own_saved_diff() -> Result<()> {
    let s = saved().await?;
    s.task.lock()["additionalSources"] = json!([
        {"repositoryId":"github_77","revision":"b".repeat(40),"path":"/workspace/repos/2","publish":{"reason":"access_ended"}}
    ]);
    let first = artifact(SECOND, "2026-12-01T10:25:00.000Z", b"first");
    let mut added = artifact(SECOND, "2026-12-01T10:26:00.000Z", b"added");
    added["name"] = json!(format!("{SECOND}.changes.github_77.diff"));
    added["repositoryId"] = json!("github_77");
    s.save(vec![(first, b"first"), (added, b"added")]);
    let of = |id: Option<&'static str>| s.cloud.saved_changes("workspace", id);
    assert_eq!(of(None).await?.unwrap().diff, "first");
    let other = of(Some("github_77")).await?.unwrap();
    assert_eq!(
        (other.diff.as_str(), other.base),
        ("added", Some("b".repeat(40)))
    );
    assert!(of(Some("github_1")).await.is_err());
    let event = serde_json::to_value(publish::task_event("chat", &s.task.lock()))?;
    assert_eq!(
        event["additional"],
        json!([{"repositoryId":"github_77","path":"/workspace/repos/2","lost":true}])
    );
    Ok(())
}
#[tokio::test]
async fn the_newest_whole_diff_is_read_and_nothing_else_happens() -> Result<()> {
    let s = saved().await?;
    let review = json!({"operation":"review","revision":"b".repeat(40),"contentHash":"c".repeat(64),"files":[],"diff":""});
    s.store.cache_cloud_workspace_result("workspace", &review)?;
    let old = artifact(FIRST, "2026-12-01T10:05:40.000Z", b"old");
    let newest = artifact(SECOND, "2026-12-01T10:25:00.123Z", DIFF.as_bytes());
    // The runner's own diff has no new files, and a log is no diff.
    let mut own = artifact(SECOND, "2026-12-01T11:00:00.000Z", b"own");
    own["name"] = json!(format!("{SECOND}.diff"));
    let mut log = artifact(SECOND, "2026-12-01T11:00:00.000Z", b"log");
    log["kind"] = json!("log");
    s.save(vec![
        (newest, DIFF.as_bytes()),
        (old, b"old"),
        (own, b"own"),
        (log, b"log"),
    ]);
    assert_eq!(
        s.read().await?,
        Some(
            json!({"diff":DIFF,"savedAt":1796120700123i64,"afterLastTurn":true,"duringTurn":true,"base":"a".repeat(40)})
        )
    );
    assert!(s.fixture.requests.lock().iter().all(|r| r.method == "GET"));
    assert_eq!(s.asked("/artifacts/"), 1);
    assert_eq!(s.asked("/workspace"), 0);
    assert_eq!(
        s.store.cloud_workspace_result("workspace", "review")?,
        Some(review)
    );
    // Two of the same time: the later one in the list. A start that is no full commit is none.
    let twin = |text: &'static [u8]| (artifact(SECOND, "2026-12-01T10:25:00.000Z", text), text);
    s.save(vec![twin(b"one"), twin(b"two")]);
    s.task.lock()["source"]["revision"] = json!("main");
    let saved = s.read().await?.unwrap();
    assert_eq!(saved["diff"], "two");
    assert_eq!(saved["base"], Value::Null);
    // Bytes that are no text are shown as far as they can be read.
    s.save(vec![(
        artifact(SECOND, "2026-12-01T10:25:00.000Z", b"gr\xfc\xdfe"),
        b"gr\xfc\xdfe",
    )]);
    assert_eq!(s.read().await?.unwrap()["diff"], "gr\u{fffd}\u{fffd}e");
    s.cloud.detach();
    Ok(())
}

#[tokio::test]
async fn whether_it_is_from_the_middle_of_a_turn_and_of_the_last_one() -> Result<()> {
    let s = saved().await?;
    for (command, at, last, during) in [
        (FIRST, "2026-12-01T10:05:40.000Z", false, true),
        (FIRST, "2026-12-01T10:08:00.000Z", false, false),
        (FIRST, "2026-12-01T10:09:00.000Z", false, false),
        // It has no `completedAt`: it still runs.
        (SECOND, "2026-12-01T10:25:00.000Z", true, true),
        // A turn that the task doesn't name.
        (
            "aaaaaaaa-0000-4000-8000-00000000000f",
            "2026-12-01T10:25:00.000Z",
            false,
            false,
        ),
    ] {
        s.save(vec![(artifact(command, at, b"x"), b"x")]);
        let saved = s.read().await?.unwrap();
        assert_eq!(
            (&saved["afterLastTurn"], &saved["duringTurn"]),
            (&json!(last), &json!(during)),
            "{command} {at}"
        );
    }
    s.cloud.detach();
    Ok(())
}

#[tokio::test]
async fn a_diff_that_is_not_the_stored_one_or_too_large_is_never_given_out() -> Result<()> {
    let s = saved().await?;
    let mut wrong = artifact(SECOND, "2026-12-01T10:25:00.000Z", b"x");
    wrong["sha256"] = json!("0".repeat(64));
    s.save(vec![(wrong, b"x")]);
    assert!(s
        .read()
        .await
        .unwrap_err()
        .to_string()
        .contains("failed verification"));
    let large = vec![b'x'; 1024 * 1024 + 1];
    s.save(vec![(
        artifact(SECOND, "2026-12-01T10:25:00.000Z", &large),
        &large,
    )]);
    assert!(s
        .read()
        .await
        .unwrap_err()
        .to_string()
        .contains("safe size limit"));
    // Without a time nobody could tell how old it is.
    s.save(vec![(artifact(SECOND, "soon", b"x"), b"x")]);
    assert!(s.read().await.is_err());
    s.cloud.detach();
    Ok(())
}

#[tokio::test]
async fn one_that_was_replaced_meanwhile_is_looked_up_once_more() -> Result<()> {
    let s = saved().await?;
    let missing = |s: &Saved| {
        let gone = artifact(SECOND, "2026-12-01T10:25:00.000Z", b"old");
        s.task.lock()["artifacts"] = json!([gone]);
        s.stored.lock().clear();
    };
    missing(&s);
    assert!(s.read().await.is_err());
    assert_eq!(s.asked("/artifacts/"), 2, "once more, and not again");
    missing(&s);
    let new = artifact(SECOND, "2026-12-01T10:30:00.000Z", b"new");
    *s.next.lock() = Some((new, b"new".to_vec()));
    let found = s.read().await?;
    assert_eq!(found.unwrap()["diff"], "new");
    s.cloud.detach();
    Ok(())
}

#[tokio::test]
async fn expired_nothing_saved_and_a_cloud_that_saves_none() -> Result<()> {
    let s = saved().await?;
    assert_eq!(s.read().await?, None);
    s.save(vec![(
        artifact(SECOND, "2026-12-01T10:25:00.000Z", b"x"),
        b"x",
    )]);
    s.expired.store(true, Ordering::SeqCst);
    let error = s.read().await.unwrap_err();
    // The panel reads the code out of the text.
    assert!(error.to_string().contains("(artifact_expired, HTTP 410)"));
    *s.features.lock() = json!({});
    let before = s.asked("/v1/tasks/");
    assert_eq!(s.read().await?, None);
    assert_eq!(s.asked("/v1/tasks/"), before);
    s.cloud.detach();
    Ok(())
}

#[tokio::test]
async fn another_account_never_asks_for_it() -> Result<()> {
    let s = saved().await?;
    s.save(vec![(
        artifact(SECOND, "2026-12-01T10:25:00.000Z", b"x"),
        b"x",
    )]);
    s.store.conn.lock().execute(
        "UPDATE cloud_links SET fingerprint='another-account' WHERE workspace_id='workspace'",
        [],
    )?;
    assert!(s.read().await.is_err());
    assert_eq!(s.asked("/artifacts/") + s.asked("/v1/tasks/"), 0);
    s.cloud.detach();
    Ok(())
}
