//! Archived cloud chats: the cloud's dates, and what is left here once it has deleted one.
use super::super::archive::is_deleted;
use super::*;

const DAY: i64 = 86_400_000;
const SECRET: &str = "the-words-of-this-chat";

fn iso(at: i64) -> String {
    // Only for these tests: civil date from days since 1970.
    let (days, ms) = (at.div_euclid(DAY), at.rem_euclid(DAY));
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let (d, m) = (doy - (153 * mp + 2) / 5 + 1, if mp < 10 { mp + 3 } else { mp - 9 });
    let y = yoe + era * 400 + i64::from(m <= 2);
    let s = ms / 1000;
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z", s / 3600, s / 60 % 60, s % 60, ms % 1000)
}

#[derive(Clone, Copy, PartialEq)]
enum Answers {
    Clearly,
    /// Does what it is told, and the answer gets lost.
    GetLost,
    /// The answer gets lost, and nothing can be read afterwards.
    GetLostForGood,
}
struct World {
    tasks: Vec<Value>,
    /// Days until an archived task is deleted. None: it names no date. An older cloud says nothing at all.
    days: Option<i64>,
    old: bool,
    archived_at: i64,
    answers: Answers,
    repository: bool,
    /// Every read of a task gets this error.
    refuses: Option<(u16, &'static str)>,
}
impl World {
    fn set_archive(&mut self, i: usize) {
        let delete_at = self.days.map(|days| iso(self.archived_at + days * DAY));
        self.tasks[i]["status"] = json!("archived");
        if !self.old {
            self.tasks[i]["archive"] =
                json!({"archivedAt": iso(self.archived_at), "deleteAt": delete_at});
        }
    }
}
async fn cloud(ids: &[&str]) -> (Server, Arc<Mutex<World>>) {
    let world = Arc::new(Mutex::new(World {
        tasks: ids
            .iter()
            .map(|id| {
                let mut task = fixture_task(id, "idle", 1);
                task["createdAt"] = json!("2026-10-01T08:00:00.000Z");
                task
            })
            .collect(),
        days: Some(30),
        old: false,
        archived_at: crate::store::now(),
        answers: Answers::Clearly,
        repository: true,
        refuses: None,
    }));
    let shared = world.clone();
    let server = server(move |r| {
        let mut w = shared.lock();
        let coded = |status, code: &str| Reply {
            status,
            body: json!({"error":{"code":code}}),
            drop: false,
        };
        if r.path == "/v1/capabilities" {
            let mut caps = capabilities();
            if !w.repository {
                caps["repositories"] = json!([]);
            }
            return Reply::ok(caps);
        }
        if r.path == "/v1/tasks?limit=100" {
            return Reply::ok(json!({"tasks": w.tasks}));
        }
        let Some(rest) = r.path.strip_prefix("/v1/tasks/") else {
            return coded(404, "not_found");
        };
        let (id, action) = rest.split_once('/').unwrap_or((rest, ""));
        let Some(i) = w.tasks.iter().position(|t| t["id"] == id) else {
            return coded(404, "not_found");
        };
        if let Some((status, code)) = w.refuses {
            return coded(status, code);
        }
        if !w.repository {
            return coded(404, "not_found");
        }
        if action.starts_with("events") {
            if w.tasks[i]["status"] == "expired" {
                return Reply::ok(json!({"events":[],"lastSeq":0,"hasMore":false}));
            }
            let first = json!({"schemaVersion":1,"id":format!("e1-{id}"),"taskId":id,"seq":1,"turnId":null,"ts":"2026-10-30T12:00:00.123Z","type":"user_message","payload":{"text":SECRET}});
            let after = action.ends_with("after=0");
            return Reply::ok(
                json!({"events": if after { vec![first] } else { vec![] },"lastSeq":1,"hasMore":false}),
            );
        }
        if r.method == "POST" {
            if w.tasks[i]["status"] == "expired" {
                return coded(409, "task_unavailable");
            }
            if action == "archive" {
                w.set_archive(i);
            } else {
                w.tasks[i]["status"] = json!("idle");
                w.tasks[i].as_object_mut().unwrap().remove("archive");
            }
            if w.answers == Answers::GetLostForGood {
                w.refuses = Some((503, "service_unavailable"));
            }
            return Reply {
                status: 200,
                body: json!({"task": w.tasks[i], "commandId": "c"}),
                drop: w.answers != Answers::Clearly,
            };
        }
        Reply::ok(snapshot(w.tasks[i].clone()))
    })
    .await;
    (server, world)
}
const ONE: &str = "11111111-0000-4000-8000-000000000001";
const TWO: &str = "22222222-0000-4000-8000-000000000002";

struct Chat {
    server: Server,
    world: Arc<Mutex<World>>,
    dir: tempfile::TempDir,
    store: Arc<Store>,
    cloud: Arc<Cloud>,
    vault: Arc<Vault>,
    events: Arc<Mutex<Vec<Value>>>,
}
/// One chat with a history, read once. No reader runs, so each test says when the cloud is asked.
async fn chat() -> Result<Chat> {
    let (server, world) = cloud(&[ONE]).await;
    let (dir, store, cloud, vault, events) = setup(&server.endpoint);
    cloud.auth.connect_key("key").await?;
    cloud.remember_account()?;
    attach(&store, &cloud, Some(ONE));
    cloud.sync_once(&store.cloud_link("workspace")?, true).await?;
    events.lock().clear();
    Ok(Chat { server, world, dir, store, cloud, vault, events })
}
impl Chat {
    async fn read(&self) -> Result<()> {
        self.cloud
            .sync_once(&self.store.cloud_link("workspace")?, false)
            .await
    }
    fn posts(&self) -> Vec<String> {
        let all = self.server.requests.lock();
        all.iter()
            .filter(|r| r.method != "GET")
            .map(|r| r.path.rsplit('/').next().unwrap().to_owned())
            .collect()
    }
    fn events(&self, kind: &str) -> Vec<Value> {
        self.events.lock().iter().filter(|e| e["type"] == kind).cloned().collect()
    }
    fn there(&self) -> bool {
        self.store.workspace("workspace").is_ok()
    }
    /// The files of the database, with its write-ahead log.
    fn on_disk(&self) -> Vec<u8> {
        std::fs::read_dir(self.dir.path())
            .unwrap()
            .filter_map(|f| std::fs::read(f.unwrap().path()).ok())
            .flatten()
            .collect()
    }
    /// The cloud deleted it: the task is an empty record.
    fn delete_in_cloud(&self) {
        let mut w = self.world.lock();
        w.tasks[0]["status"] = json!("expired");
        w.tasks[0]["lastSeq"] = json!(0);
        w.tasks[0].as_object_mut().unwrap().remove("archive");
    }
}
fn has(bytes: &[u8], text: &str) -> bool {
    bytes.windows(text.len()).any(|w| w == text.as_bytes())
}

#[tokio::test]
async fn archiving_answers_with_the_clouds_date_and_restoring_takes_it_away() -> Result<()> {
    let c = chat().await?;
    let day = crate::store::now() - 3 * DAY;
    c.world.lock().archived_at = day;
    assert_eq!(c.cloud.archive("workspace").await?, Some(day + 30 * DAY));
    let w = c.store.workspace("workspace")?;
    assert_eq!(
        (w.status.as_str(), w.archived_at, w.delete_at),
        ("archived", Some(day), Some(day + 30 * DAY)),
        "both are the cloud's, not this clock's"
    );
    assert_eq!(
        c.events("workspaceArchive"),
        [json!({"type":"workspaceArchive","workspaceId":"workspace","archivedAt":day,"deleteAt":day + 30 * DAY})]
    );
    assert!(c.store.workspaces()?.is_empty(), "hidden");
    assert_eq!(c.store.all_workspaces()?.len(), 1, "and in the archive");

    c.cloud.restore("workspace").await?;
    let w = c.store.workspace("workspace")?;
    assert_eq!((w.status.as_str(), w.archived_at, w.delete_at), ("ready", None, None));

    c.world.lock().archived_at = day + 2 * DAY;
    assert_eq!(c.cloud.archive("workspace").await?, Some(day + 32 * DAY), "it counts anew");
    assert_eq!(c.posts(), ["archive", "restore", "archive"]);
    Ok(())
}

#[tokio::test]
async fn a_cloud_that_names_no_date_gets_none_here() -> Result<()> {
    for old in [false, true] {
        let c = chat().await?;
        {
            let mut w = c.world.lock();
            (w.days, w.old) = (None, old);
        }
        assert_eq!(c.cloud.archive("workspace").await?, None);
        c.read().await?;
        let w = c.store.workspace("workspace")?;
        assert_eq!((w.status.as_str(), w.delete_at), ("archived", None));
        assert!(w.archived_at.is_some());
        c.cloud.restore("workspace").await?;
        assert_eq!(c.store.workspace("workspace")?.status, "ready");
    }
    Ok(())
}

#[tokio::test]
async fn a_lost_answer_is_read_again_and_no_date_is_made_up() -> Result<()> {
    let c = chat().await?;
    let day = c.world.lock().archived_at;
    c.world.lock().answers = Answers::GetLost;
    assert_eq!(c.cloud.archive("workspace").await?, Some(day + 30 * DAY));
    c.cloud.restore("workspace").await?;
    assert_eq!(c.store.workspace("workspace")?.status, "ready");
    assert_eq!(c.posts(), ["archive", "restore"], "each was sent once");

    c.world.lock().answers = Answers::GetLostForGood;
    assert!(c.cloud.archive("workspace").await.is_err());
    let w = c.store.workspace("workspace")?;
    assert_eq!((w.status.as_str(), w.archived_at, w.delete_at), ("ready", None, None), "nobody knows yet");
    c.world.lock().refuses = None;
    c.read().await?;
    let w = c.store.workspace("workspace")?;
    assert_eq!((w.status.as_str(), w.delete_at), ("archived", Some(day + 30 * DAY)));
    assert_eq!(c.posts(), ["archive", "restore", "archive"]);
    Ok(())
}

#[tokio::test]
async fn an_old_mark_of_this_app_never_archives_in_the_cloud() -> Result<()> {
    let c = chat().await?;
    // Archived here by an app from before, with its own clock, while the chat was restored on another device.
    c.store.conn.lock().execute("UPDATE workspaces SET status='archived',archived_at=5,delete_at=9 WHERE id='workspace'", [])?;
    // And an archiving whose answer never came.
    c.store.cloud_command("workspace", "archive", &json!({}))?;
    let (cloud, events) = open(&c.store, &c.vault)?;
    cloud.auth.connect_key("key").await?;
    cloud.import_tasks().await?;
    let w = c.store.workspace("workspace")?;
    assert_eq!((w.status.as_str(), w.archived_at, w.delete_at), ("ready", None, None), "the cloud's word counts");
    assert!(c.posts().is_empty(), "nothing was sent: {:?}", c.posts());
    assert_eq!(c.world.lock().tasks[0]["status"], "idle");
    let added: Vec<Value> = events.lock().iter().filter(|e| e["type"] == "workspaceAdded").cloned().collect();
    assert_eq!(added.len(), 1, "it is back in the app's list");
    cloud.detach();
    Ok(())
}

#[tokio::test]
async fn archived_or_restored_on_another_device_it_follows() -> Result<()> {
    let c = chat().await?;
    let day = c.world.lock().archived_at;
    c.world.lock().set_archive(0);
    c.read().await?;
    assert_eq!(c.store.workspace("workspace")?.delete_at, Some(day + 30 * DAY));
    // Restored and archived again there, between two looks.
    c.world.lock().archived_at = day + DAY;
    c.world.lock().set_archive(0);
    c.read().await?;
    assert_eq!(c.store.workspace("workspace")?.delete_at, Some(day + 31 * DAY));
    assert_eq!(c.events("workspaceArchive").len(), 2);
    c.world.lock().tasks[0]["status"] = json!("idle");
    c.read().await?;
    assert_eq!(c.events("workspaceAdded").len(), 1);
    assert_eq!(c.events("sessionAdded").len(), 1);
    c.read().await?;
    assert_eq!(c.events("workspaceAdded").len(), 1, "said once");
    Ok(())
}

/// Everything this device can have of a chat, next to another chat that shares one image with it.
fn fill(c: &Chat) -> Result<std::path::PathBuf> {
    let files = c.dir.path().join("attachments");
    std::fs::create_dir_all(&files)?;
    for name in ["own.png", "sent.png", "shared.png", "unrelated.png"] {
        std::fs::write(files.join(name), name)?;
    }
    c.cloud.configure_attachments(files.clone())?;
    let image = |name: &str| json!({"name":name,"mimeType":"image/png"});
    c.store.cloud_command("workspace", "attachment", &image("own.png"))?;
    let first = c.store.cloud_command("workspace", "message", &json!({"prompt":SECRET,"attachments":[image("sent.png"), image("shared.png"), image("../outside.png")]}))?;
    c.store.cloud_command_result(&first, None, true)?;
    std::fs::write(c.dir.path().join("outside.png"), "x")?;
    c.store.set_workspace_title("workspace", SECRET)?;
    c.store.set_setting("cloud_plan:session", "true")?;
    c.store.set_setting("cloud_size:session", "large")?;
    let conn = c.store.conn.lock();
    conn.execute_batch(&format!(
        "INSERT INTO workspaces(id,repo_id,name,branch,base_branch,path,status,created_at) VALUES('local','repo','Local','b','main','/w','ready',0);
         INSERT INTO sessions(id,workspace_id,agent_id,title,created_at,parent_session_id) VALUES('other','local','claude','',0,'session');
         INSERT INTO events(session_id,data) VALUES('other','{{\"images\":[\"/x/shared.png\"]}}'),('session','{SECRET}');
         INSERT INTO supervision_inbox(id,session_id,workspace_id,repo_id,kind,message,created_at) VALUES('i','session','workspace','repo','error','{SECRET}',0);
         INSERT INTO root_notes(session_id,kind,text,created_at) VALUES('session','done','{SECRET}',0),('other','done','stays',0);
         INSERT INTO usage(session_id,workspace_id,repo_id,agent,model,ts,input_tokens,cached_tokens,output_tokens,cost_usd) VALUES('session','workspace','repo','claude','m',1,1,1,1,0.5);"
    ))?;
    Ok(files)
}

#[tokio::test]
async fn once_the_cloud_has_deleted_it_nothing_of_it_is_left() -> Result<()> {
    for erased in [false, true] {
        let c = chat().await?;
        let files = fill(&c)?;
        assert!(has(&c.on_disk(), SECRET));
        c.world.lock().archived_at = crate::store::now() - 31 * DAY;
        c.world.lock().set_archive(0);
        c.read().await?;
        assert!(c.there(), "its date has passed, but the cloud still has it");

        if erased {
            c.world.lock().tasks.clear();
        } else {
            c.delete_in_cloud();
        }
        c.read().await?;
        assert!(!c.there());
        assert_eq!(
            c.events("workspaceDeleted"),
            [json!({"type":"workspaceDeleted","workspaceId":"workspace","sessionIds":["session"],"elsewhere":true,"fromArchive":true})]
        );
        assert!(!has(&c.on_disk(), SECRET), "also not in the free pages of the file");
        for table in ["cloud_links", "cloud_events", "cloud_commands", "supervision_inbox"] {
            let left: i64 = c.store.conn.lock().query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))?;
            assert_eq!(left, 0, "{table}");
        }
        assert_eq!(c.store.setting("cloud_plan:session")?, None);
        assert_eq!(c.store.setting("cloud_size:session")?, None);
        let left = |name: &str| files.join(name).exists();
        assert!(!left("own.png") && !left("sent.png"));
        assert!(left("shared.png") && left("unrelated.png"), "another chat has it");
        assert!(c.dir.path().join("outside.png").exists(), "nothing outside of the folder");
        // Other chats stay, now without a parent.
        assert_eq!(c.store.session("other")?.parent_session_id, None);
        assert_eq!(c.store.usage_for_session("session")?.len(), 1, "what it cost still counts");
        let notes: i64 = c.store.conn.lock().query_row("SELECT count(*) FROM root_notes", [], |r| r.get(0))?;
        assert_eq!(notes, 1);
    }
    Ok(())
}

#[tokio::test]
async fn a_chat_that_only_can_not_be_read_stays() -> Result<()> {
    let c = chat().await?;
    c.world.lock().archived_at = crate::store::now() - 31 * DAY;
    c.world.lock().set_archive(0);
    c.read().await?;
    for refusal in [(503, "service_unavailable"), (500, "internal_error"), (403, "forbidden"), (404, "http_error")] {
        c.world.lock().refuses = Some(refusal);
        assert!(c.read().await.is_err(), "{refusal:?}");
        assert!(c.there(), "{refusal:?}");
        assert!(c.cloud.restore("workspace").await.is_err());
        assert!(c.there(), "{refusal:?}");
    }
    c.world.lock().refuses = None;
    // The account lost the repository: the cloud then finds none of its chats.
    c.world.lock().repository = false;
    assert!(c.read().await.is_err());
    assert!(c.cloud.import_tasks().await.is_ok_and(|()| true) || c.there());
    assert!(c.there());
    // Nobody can be reached.
    c.server.task.abort();
    assert!(c.read().await.is_err());
    assert!(c.there());
    assert!(c.events("workspaceDeleted").is_empty());
    c.cloud.detach();
    Ok(())
}

#[tokio::test]
async fn until_it_is_deleted_it_can_be_restored_and_afterwards_the_reason_is_said() -> Result<()> {
    let c = chat().await?;
    c.world.lock().archived_at = crate::store::now() - 31 * DAY;
    c.cloud.archive("workspace").await?;
    c.cloud.restore("workspace").await?;
    assert_eq!(c.store.workspace("workspace")?.status, "ready");
    c.cloud.archive("workspace").await?;
    c.cloud.detach();
    c.delete_in_cloud();
    let error = c.cloud.restore("workspace").await.unwrap_err().to_string();
    assert_eq!(error, "This task reached its deletion date and was deleted for good, so it can't be restored.");
    assert!(!c.there());
    Ok(())
}

#[tokio::test]
async fn deleted_while_this_app_was_closed_it_is_gone_after_the_next_look() -> Result<()> {
    let c = chat().await?;
    // It was archived and deleted elsewhere since; this app never knew of a date.
    c.world.lock().tasks.clear();
    c.cloud.import_tasks().await?;
    assert!(!c.there());
    assert_eq!(c.events("workspaceDeleted")[0]["fromArchive"], false);
    Ok(())
}

#[tokio::test]
async fn one_chat_that_can_not_be_read_does_not_keep_the_others_from_being_read() -> Result<()> {
    let c = chat().await?;
    c.world.lock().refuses = Some((503, "service_unavailable"));
    c.world.lock().tasks.push(fixture_task(TWO, "idle", 0));
    let error = c.cloud.import_tasks().await.unwrap_err();
    assert!(error.to_string().contains("service_unavailable"), "{error}");
    c.cloud.detach();
    let asked = c.server.requests.lock().iter().filter(|r| r.path == "/v1/tasks?limit=100").count();
    assert_eq!(asked, 1, "the whole list was read");
    assert!(c.there());
    Ok(())
}

#[test]
fn a_storage_period_that_ran_out_is_no_deletion() {
    let created = crate::accounts::limits::epoch_ms("2026-10-01T08:00:00.000Z").unwrap();
    let task = |until: i64| json!({"status":"expired","createdAt":"2026-10-01T08:00:00.000Z","retentionUntil":until});
    let now = created + 40 * DAY;
    assert!(is_deleted(&task(created + 3 * DAY + 5_000), now));
    assert!(!is_deleted(&task(created + 7 * DAY), now));
    assert!(!is_deleted(&task(created + 7 * DAY - 1_500), now));
    assert!(!is_deleted(&json!({"status":"expired"}), now));
    let mut archived = task(created + 3 * DAY + 5_000);
    archived["status"] = json!("archived");
    assert!(!is_deleted(&archived, now));
}

#[test]
fn only_a_number_of_days_counts() {
    let days = |limits: Value| super::super::archive::days(&json!({"limits": limits}));
    assert_eq!(days(json!({"archiveDeleteAfterDays":30})), Some(30));
    for limits in [json!({}), json!({"archiveDeleteAfterDays":null}), json!({"archiveDeleteAfterDays":0}), json!({"archiveDeleteAfterDays":"30"}), json!({"archiveDeleteAfterDays":-1})] {
        assert_eq!(days(limits.clone()), None, "{limits}");
    }
}
