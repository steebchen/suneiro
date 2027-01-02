//! Deletion of archived workspaces, with real git repositories in temporary folders and a real `origin`.
use super::*;
use crate::workspace::{RepoConfig, Scripts};
use crate::Session;
use std::collections::BTreeMap;

struct Fixture {
    tmp: tempfile::TempDir,
    repo: PathBuf,
    core: Arc<Core>,
    r: Repo,
}

async fn run(at: &Path, args: &[&str]) -> String {
    git::git(at, args).await.unwrap()
}
fn open(data: &Path) -> Arc<Core> {
    let core = Core::new(data, Arc::new(|_| {})).unwrap();
    core.deletes_anywhere.store(true, std::sync::atomic::Ordering::SeqCst);
    core
}

async fn fixture() -> Fixture {
    let tmp = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(tmp.path()).unwrap();
    let (repo, origin) = (root.join("repo"), root.join("origin.git"));
    std::fs::create_dir(&repo).unwrap();
    std::fs::create_dir(&origin).unwrap();
    run(&origin, &["init", "-q", "--bare", "-b", "main"]).await;
    run(&repo, &["init", "-q", "-b", "main"]).await;
    for (key, value) in [("commit.gpgsign", "false"), ("user.email", "t@t"), ("user.name", "t"), ("gc.auto", "0"), ("maintenance.auto", "false")] {
        run(&repo, &["config", key, value]).await;
    }
    std::fs::write(repo.join(".gitignore"), ".env\nnode_modules/\n").unwrap();
    std::fs::write(repo.join("app.txt"), "one\n").unwrap();
    run(&repo, &["add", "."]).await;
    run(&repo, &["commit", "-q", "-m", "init"]).await;
    run(&repo, &["remote", "add", "origin", &origin.to_string_lossy()]).await;
    run(&repo, &["push", "-q", "-u", "origin", "main"]).await;
    let core = open(&root.join("data"));
    let mut settings = core.settings();
    settings.workspaces_root = root.join("ws").to_string_lossy().into();
    core.save_settings(&settings).unwrap();
    let r = core.add_repo(&repo.to_string_lossy()).await.unwrap();
    Fixture { tmp, repo, core, r }
}

impl Fixture {
    async fn ready(&self, id: &str) -> Workspace {
        for _ in 0..400 {
            let ws = self.core.store.workspace(id).unwrap();
            if ws.status == "ready" && !self.core.jobs.lock().contains_key(id) {
                return ws;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("never ready: {:?}", self.core.store.workspace(id).unwrap());
    }
    async fn workspace(&self) -> Workspace {
        let ws = self.core.create_workspace(&self.r.id).await.unwrap();
        self.ready(&ws.id).await
    }
    fn chat(&self, ws: &Workspace, id: &str) {
        self.core
            .store
            .add_session(&Session {
                id: id.into(), workspace_id: ws.id.clone(), agent_id: "claude".into(), acp_session_id: None, title: "Chat".into(),
                created_at: 1, model: None, effort: None, parent_session_id: None,
            })
            .unwrap();
    }
    async fn archive(&self, ws: &Workspace) -> (crate::Archived, Workspace) {
        let done = self.core.archive_workspace(&ws.id).await.unwrap();
        (done, self.core.store.workspace(&ws.id).unwrap())
    }
    /// Looks every twelve hours from just after the archiving up to `to`, both in days since then.
    async fn days(&self, archived_at: i64, from: f64, to: f64) -> Vec<String> {
        let (mut day, mut deleted) = (from, vec![]);
        while day <= to {
            deleted.extend(self.core.look_through_archive(archived_at + (day * DAY as f64) as i64).await.unwrap());
            day += 0.5;
        }
        deleted
    }
    fn exists(&self, id: &str) -> bool {
        self.core.store.workspace(id).is_ok()
    }
    fn kept(&self, id: &str) -> Option<String> {
        self.core.kept_in_archive().unwrap().into_iter().find(|k| k.workspace_id == id).and_then(|k| k.kept)
    }
}

/// Everything below `dir`: files byte for byte, folders and links.
fn everything(dir: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    let mut all = BTreeMap::new();
    for entry in std::fs::read_dir(dir).unwrap().flatten() {
        let (path, kind) = (entry.path(), entry.file_type().unwrap());
        if kind.is_dir() {
            all.insert(path.clone(), b"folder".to_vec());
            all.extend(everything(&path));
        } else if kind.is_symlink() {
            all.insert(path.clone(), std::fs::read_link(&path).unwrap().to_string_lossy().as_bytes().to_vec());
        } else {
            all.insert(path.clone(), std::fs::read(&path).unwrap());
        }
    }
    all
}

/// One that would be deleted, with everything that belongs to it: ignored files, a checkpoint and an image.
async fn full(f: &Fixture, chat: &str) -> Workspace {
    let ws = f.workspace().await;
    let path = Path::new(&ws.path);
    f.chat(&ws, chat);
    std::fs::write(path.join(".env"), "SECRET=1\n").unwrap();
    std::fs::create_dir_all(path.join("node_modules/dep")).unwrap();
    std::fs::write(path.join("node_modules/dep/index.js"), "built").unwrap();
    git::checkpoint(path, &format!("refs/runner/checkpoints/{chat}/1")).await.unwrap();
    ws
}

#[tokio::test]
async fn after_thirty_days_all_of_it_goes_and_nothing_else() {
    let f = fixture().await;
    let root = std::fs::canonicalize(f.tmp.path()).unwrap();
    let scripts = Scripts { setup: None, run: None, archive: Some("echo ran >> \"$SUNEIRO_ROOT_PATH/../archive.log\"".into()) };
    f.core.save_repo_settings(&f.r.id, &RepoConfig { scripts, copy: vec![] }).unwrap();
    let (ws, other) = (full(&f, "mine").await, full(&f, "other").await);
    let images = root.join("data/attachments");
    std::fs::create_dir_all(&images).unwrap();
    for name in ["only-mine.png", "shared.png"] {
        std::fs::write(images.join(name), name).unwrap();
    }
    for (chat, names) in [("mine", vec!["only-mine.png", "shared.png"]), ("other", vec!["shared.png"])] {
        let images: Vec<_> = names.iter().map(|n| images.join(n)).collect();
        f.core.store.append_event(chat, serde_json::json!({"type": "userMessage", "sessionId": chat, "text": "the words", "images": images}));
    }
    f.core.store.flush_events();
    // What another agent was told of each chat (`handoff.rs`).
    for chat in ["mine", "other"] {
        std::fs::create_dir_all(root.join("data/handoffs").join(chat)).unwrap();
        std::fs::write(root.join("data/handoffs").join(chat).join("codex-0-9.md"), "the words").unwrap();
        f.core.store.conn.lock().execute("INSERT INTO session_agents (session_id, agent_id, seen) VALUES (?1, 'codex', 9)", [chat]).unwrap();
    }
    // A way out of the folder, and folders that nobody may write to.
    std::fs::create_dir(root.join("outside")).unwrap();
    std::fs::write(root.join("outside/precious.txt"), "precious").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::os::unix::fs::symlink(root.join("outside"), Path::new(&ws.path).join("node_modules/out")).unwrap();
        std::fs::set_permissions(Path::new(&ws.path).join("node_modules/dep"), PermissionsExt::from_mode(0o555)).unwrap();
    }

    let (done, archived) = f.archive(&ws).await;
    let at = archived.archived_at.unwrap();
    assert_eq!((done.delete_at, done.kept, archived.delete_at), (Some(at + 30 * DAY), None, Some(at + 30 * DAY)));
    assert!(f.core.kept_in_archive().unwrap()[0].bytes.unwrap() > 0);
    assert_eq!(std::fs::read_to_string(root.join("archive.log")).unwrap(), "ran\n");
    let before = everything(&root);

    assert!(f.days(at, 0.0, 29.5).await.is_empty());
    assert!(f.core.look_through_archive(at + 30 * DAY - 1).await.unwrap().is_empty());
    assert!(f.core.look_through_archive(at + 30 * DAY).await.unwrap().is_empty(), "the day is only noticed");
    assert!(f.core.look_through_archive(at + 31 * DAY - 1).await.unwrap().is_empty());
    assert!(Path::new(&ws.path).join(".env").exists() && f.exists(&ws.id));
    assert_eq!(f.core.look_through_archive(at + 31 * DAY).await.unwrap(), std::slice::from_ref(&ws.id));

    let after = everything(&root);
    let git_dir = root.join("repo/.git/worktrees").join(Path::new(&ws.path).file_name().unwrap());
    let branch = root.join("repo/.git").join("refs/heads").join(&ws.branch);
    // Git's own bookkeeping of a fetch, and the app's database.
    let noise = |p: &Path| p.starts_with(root.join("data")) && !p.starts_with(&images);
    let gone: Vec<_> = before.keys().filter(|p| !after.contains_key(*p) && !noise(p)).cloned().collect();
    for path in &gone {
        let own = path.starts_with(&ws.path)
            || path.starts_with(&git_dir)
            || *path == branch
            || path.starts_with(root.join("repo/.git/refs/runner/checkpoints/mine"))
            || path.starts_with(root.join("repo/.git/logs/refs/heads").join(&ws.branch))
            || *path == images.join("only-mine.png");
        assert!(own, "{} is gone too", path.display());
    }
    for path in [Path::new(&ws.path), &git_dir, &branch, &images.join("only-mine.png"), &root.join("repo/.git/refs/runner/checkpoints/mine/1")] {
        assert!(gone.iter().any(|p| p == path), "{} is still there", path.display());
    }
    for (path, bytes) in &after {
        assert!(noise(path) || before.get(path) == Some(bytes), "{} is new or changed", path.display());
    }
    assert!(!f.exists(&ws.id) && f.core.store.sessions(&ws.id).unwrap().is_empty() && f.core.store.deletions().unwrap().is_empty());
    assert!(f.exists(&other.id) && !f.core.store.events("other").unwrap().is_empty());
    assert!(!root.join("data/handoffs/mine").exists() && root.join("data/handoffs/other/codex-0-9.md").exists());
    let told: Vec<String> = f.core.store.conn.lock().prepare("SELECT session_id FROM session_agents").unwrap().query_map([], |r| r.get(0)).unwrap().collect::<Result<_, _>>().unwrap();
    assert_eq!(told, ["other"]);
    assert_eq!(std::fs::read_to_string(root.join("archive.log")).unwrap(), "ran\n", "the project's script isn't run");
}

type Change = for<'a> fn(&'a Fixture, &'a Workspace) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + 'a>>;
fn path(ws: &Workspace) -> &Path {
    Path::new(&ws.path)
}

/// Each of these has something that must not go, so all of it stays: the folder, the branch and the chat.
#[tokio::test]
async fn whatever_would_be_lost_keeps_everything() {
    let cases: Vec<(&str, Keep, Change)> = vec![
        ("a new file", Keep::Changes, |_, ws| Box::pin(async { std::fs::write(path(ws).join("new.txt"), "x").unwrap() })),
        ("a changed file", Keep::Changes, |_, ws| Box::pin(async { std::fs::write(path(ws).join("app.txt"), "changed\n").unwrap() })),
        ("a new file that the user's settings hide", Keep::Changes, |f, ws| Box::pin(async {
            run(&f.repo, &["config", "status.showUntrackedFiles", "no"]).await;
            std::fs::write(path(ws).join("new.txt"), "x").unwrap()
        })),
        ("a staged file", Keep::Changes, |_, ws| Box::pin(async {
            std::fs::write(path(ws).join("app.txt"), "staged\n").unwrap();
            run(path(ws), &["add", "app.txt"]).await;
            std::fs::write(path(ws).join("app.txt"), "one\n").unwrap();
        })),
        ("a changed file that git was told to overlook", Keep::Changes, |_, ws| Box::pin(async {
            run(path(ws), &["update-index", "--assume-unchanged", "app.txt"]).await;
            std::fs::write(path(ws).join("app.txt"), "changed\n").unwrap();
        })),
        ("an unfinished merge", Keep::Changes, |_, ws| Box::pin(async {
            let git_dir = run(path(ws), &["rev-parse", "--absolute-git-dir"]).await;
            std::fs::write(Path::new(git_dir.trim()).join("MERGE_HEAD"), run(path(ws), &["rev-parse", "HEAD"]).await).unwrap();
        })),
        ("a commit", Keep::Commits, |_, ws| Box::pin(async { run(path(ws), &["commit", "-q", "--allow-empty", "-m", "work"]).await; })),
        ("a pushed commit that isn't merged", Keep::Commits, |_, ws| Box::pin(async {
            run(path(ws), &["commit", "-q", "--allow-empty", "-m", "work"]).await;
            run(path(ws), &["push", "-q", "-u", "origin", &ws.branch]).await;
        })),
        ("a commit without a branch", Keep::Commits, |_, ws| Box::pin(async {
            run(path(ws), &["checkout", "-q", "--detach"]).await;
            run(path(ws), &["commit", "-q", "--allow-empty", "-m", "work"]).await;
        })),
        ("a commit on its branch, with another commit checked out", Keep::Commits, |_, ws| Box::pin(async {
            run(path(ws), &["commit", "-q", "--allow-empty", "-m", "work"]).await;
            run(path(ws), &["checkout", "-q", "--detach", "origin/main"]).await;
        })),
        ("a squashed merge", Keep::Commits, |f, ws| Box::pin(async {
            std::fs::write(path(ws).join("feature.txt"), "x").unwrap();
            run(path(ws), &["add", "."]).await;
            run(path(ws), &["commit", "-q", "-m", "work"]).await;
            run(&f.repo, &["merge", "-q", "--squash", &ws.branch]).await;
            run(&f.repo, &["commit", "-q", "-m", "squashed"]).await;
            run(&f.repo, &["push", "-q", "origin", "main"]).await;
        })),
        ("a commit that is only in the default branch here", Keep::Commits, |f, ws| Box::pin(async {
            run(path(ws), &["commit", "-q", "--allow-empty", "-m", "work"]).await;
            run(&f.repo, &["merge", "-q", &ws.branch]).await;
            // As if it had been there once: only the remote itself knows better.
            run(&f.repo, &["update-ref", "refs/remotes/origin/main", "refs/heads/main"]).await;
        })),
        ("a stash", Keep::Stash, |_, ws| Box::pin(async {
            std::fs::write(path(ws).join("app.txt"), "changed\n").unwrap();
            run(path(ws), &["stash", "push", "-q", "-m", "later"]).await;
        })),
        ("another repository inside", Keep::Inside, |_, ws| Box::pin(async {
            std::fs::create_dir_all(path(ws).join("node_modules/fork")).unwrap();
            run(&path(ws).join("node_modules/fork"), &["init", "-q"]).await;
        })),
        ("a worktree of another repository inside", Keep::Inside, |f, ws| Box::pin(async {
            let other = f.tmp.path().join("other");
            run(f.tmp.path(), &["clone", "-q", "origin.git", "other"]).await;
            run(&other, &["worktree", "add", "-q", "--detach", &path(ws).join("node_modules/fork").to_string_lossy()]).await;
        })),
        ("a bare repository inside", Keep::Inside, |_, ws| Box::pin(async {
            std::fs::create_dir_all(path(ws).join("node_modules/fork.git")).unwrap();
            run(&path(ws).join("node_modules/fork.git"), &["init", "-q", "--bare"]).await;
        })),
        ("a lock", Keep::InUse, |f, ws| Box::pin(async { run(&f.repo, &["worktree", "lock", &ws.path]).await; })),
        ("its branch checked out elsewhere", Keep::InUse, |f, ws| Box::pin(async {
            run(&f.repo, &["worktree", "add", "-q", "--force", "../elsewhere", &ws.branch]).await;
        })),
        ("no remote", Keep::NoRemote, |f, _| Box::pin(async { run(&f.repo, &["remote", "remove", "origin"]).await; })),
        ("imported", Keep::Imported, |f, ws| Box::pin(async {
            f.core.store.conn.lock().execute("INSERT INTO workspace_imports (source, key, workspace_id, imported_at) VALUES ('conductor', 'k', ?1, 1)", [&ws.id]).unwrap();
        })),
        ("no record", Keep::NoRecord, |f, ws| Box::pin(async {
            f.core.store.conn.lock().execute("DELETE FROM workspace_made WHERE workspace_id = ?1", [&ws.id]).unwrap();
        })),
        ("a record of another folder", Keep::NotTheFolder, |f, ws| Box::pin(async {
            f.core.store.conn.lock().execute("UPDATE workspace_made SET path = path || '2' WHERE workspace_id = ?1", [&ws.id]).unwrap();
        })),
    ];
    all_stay(cases).await;
}

/// Changes a workspace and archives it: nothing of it is ever deleted, and the archive names the reason.
async fn all_stay(cases: Vec<(&'static str, Keep, Change)>) {
    // Each in a repository of its own. A few at a time.
    let mut running = tokio::task::JoinSet::new();
    for (what, why, change) in cases {
        if running.len() == 4 {
            running.join_next().await.unwrap().unwrap();
        }
        let local = tokio::task::spawn_blocking(move || {
            tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap().block_on(async move {
                let f = fixture().await;
                let ws = full(&f, "chat").await;
                change(&f, &ws).await;
                let (_, archived) = f.archive(&ws).await;
                let at = archived.archived_at.unwrap();
                let before = everything(Path::new(&ws.path));
                assert_eq!(f.days(at, 0.0, 3.0).await.len() + f.days(at, 29.0, 34.0).await.len(), 0, "{what}: deleted");
                assert_eq!(f.kept(&ws.id), Some(why.code()), "{what}");
                assert_eq!(f.core.store.workspace(&ws.id).unwrap().delete_at, None, "{what}: no date");
                assert_eq!(everything(Path::new(&ws.path)), before, "{what}: the folder");
                assert_eq!(f.core.store.sessions(&ws.id).unwrap().len(), 1, "{what}: the chat");
                assert!(git::branch_exists(&f.repo, &ws.branch).await, "{what}: the branch");
                assert!(!run(&f.repo, &["for-each-ref", "refs/runner/checkpoints/chat"]).await.is_empty(), "{what}: the checkpoint");
            })
        });
        running.spawn(async move { local.await.unwrap() });
    }
    while let Some(done) = running.join_next().await {
        done.unwrap();
    }
}

/// The folder at the path is not the one that Suneiro made.
#[tokio::test]
async fn another_thing_at_the_path_is_never_touched() {
    for what in ["their own worktree", "another folder", "a link", "another worktree", "nothing", "the project is gone"] {
        let f = fixture().await;
        let ws = full(&f, "chat").await;
        if what == "their own worktree" {
            // Already before it was archived.
            run(&f.repo, &["worktree", "remove", "--force", &ws.path]).await;
            run(&f.repo, &["worktree", "add", "-q", &ws.path, &ws.branch]).await;
        }
        let (_, archived) = f.archive(&ws).await;
        let (path, away) = (Path::new(&ws.path), f.tmp.path().join("away"));
        let why = match what {
            "their own worktree" => Keep::NotTheFolder,
            "another worktree" => {
                run(&f.repo, &["worktree", "remove", "--force", &ws.path]).await;
                run(&f.repo, &["worktree", "add", "-q", &ws.path, &ws.branch]).await;
                Keep::NotTheFolder
            }
            "the project is gone" => {
                std::fs::rename(&f.repo, &away).unwrap();
                Keep::NoProject
            }
            _ => {
                std::fs::rename(path, &away).unwrap();
                if what == "another folder" {
                    std::fs::create_dir(path).unwrap();
                    std::fs::write(path.join("mine.txt"), "mine").unwrap();
                }
                #[cfg(unix)]
                if what == "a link" {
                    std::os::unix::fs::symlink(&away, path).unwrap();
                }
                Keep::NotTheFolder
            }
        };
        let before = everything(&f.tmp.path().join("ws"));
        assert!(f.days(archived.archived_at.unwrap(), 29.0, 34.0).await.is_empty(), "{what}");
        assert_eq!(f.kept(&ws.id), Some(why.code()), "{what}");
        assert_eq!(everything(&f.tmp.path().join("ws")), before, "{what}");
        assert!(f.exists(&ws.id) && (what == "another worktree" || what == "their own worktree" || what == "nothing" || away.exists()), "{what}");
    }
}

#[tokio::test]
async fn a_branch_that_suneiro_did_not_make_stays() {
    let f = fixture().await;
    run(&f.repo, &["branch", "theirs"]).await;
    let ws = f.core.create_workspace_from(&f.r.id, Some("theirs"), None).await.unwrap();
    let ws = f.ready(&ws.id).await;
    let (_, archived) = f.archive(&ws).await;
    assert_eq!(f.days(archived.archived_at.unwrap(), 29.0, 32.0).await, [ws.id]);
    assert!(!Path::new(&ws.path).exists());
    assert!(git::branch_exists(&f.repo, "theirs").await);
}

#[tokio::test]
async fn work_that_is_merged_later_gets_a_date_a_week_ahead() {
    let f = fixture().await;
    let ws = f.workspace().await;
    run(Path::new(&ws.path), &["commit", "-q", "--allow-empty", "-m", "work"]).await;
    let (done, archived) = f.archive(&ws).await;
    let at = archived.archived_at.unwrap();
    assert_eq!((done.delete_at, done.kept), (None, Some("commits".into())));
    assert!(f.days(at, 29.0, 39.0).await.is_empty());
    run(&f.repo, &["push", "-q", "origin", &format!("{}:main", ws.branch)]).await;
    assert!(f.days(at, 40.0, 47.5).await.is_empty());
    assert_eq!(f.core.store.workspace(&ws.id).unwrap().delete_at, Some(at + 47 * DAY));
    assert_eq!(f.days(at, 48.0, 48.0).await, [ws.id]);
}

#[tokio::test]
async fn without_the_remote_nothing_is_deleted() {
    let f = fixture().await;
    let ws = f.workspace().await;
    let (_, archived) = f.archive(&ws).await;
    let at = archived.archived_at.unwrap();
    assert!(f.days(at, 29.0, 30.0).await.is_empty());
    let (origin, away) = (f.tmp.path().join("origin.git"), f.tmp.path().join("away.git"));
    std::fs::rename(&origin, &away).unwrap();
    assert!(f.days(at, 30.5, 34.0).await.is_empty());
    assert!(f.exists(&ws.id) && Path::new(&ws.path).exists());
    std::fs::rename(&away, &origin).unwrap();
    assert!(f.days(at, 34.5, 35.0).await.is_empty(), "the day of waiting starts again");
    assert_eq!(f.days(at, 35.5, 35.5).await, [ws.id]);
}

#[tokio::test]
async fn a_restored_workspace_is_safe_and_counts_anew() {
    for restored_on in [29.0, 30.5] {
        let f = fixture().await;
        let ws = full(&f, "chat").await;
        let (_, archived) = f.archive(&ws).await;
        let at = archived.archived_at.unwrap();
        assert!(f.days(at, 28.0, restored_on).await.is_empty());
        let restored = f.core.restore_workspace(&ws.id).await.unwrap();
        assert_eq!((restored.status.as_str(), restored.archived_at, restored.delete_at), ("ready", None, None));
        assert_eq!(f.core.store.workspace(&ws.id).unwrap().delete_at, None);
        assert!(f.core.kept_in_archive().unwrap().is_empty());
        assert!(f.days(at, restored_on + 0.5, 35.0).await.is_empty());
        assert!(Path::new(&ws.path).join(".env").exists() && f.exists(&ws.id));
        // Archived again on day 35.
        let (_, again) = f.archive(&ws).await;
        f.core.store.conn.lock().execute("UPDATE workspaces SET archived_at = ?1, delete_at = ?2", [at + 35 * DAY, at + 65 * DAY]).unwrap();
        assert!(again.delete_at.is_some());
        assert!(f.days(at, 35.5, 65.5).await.is_empty());
        assert_eq!(f.days(at, 66.0, 66.0).await, [ws.id]);
    }
}

#[tokio::test]
async fn a_wrong_clock_and_a_long_absence_delete_nothing_at_once() {
    let f = fixture().await;
    let ws = f.workspace().await;
    let (_, archived) = f.archive(&ws).await;
    let at = archived.archived_at.unwrap();
    assert!(f.days(at, 0.0, 1.0).await.is_empty());
    assert!(f.days(at, 400.0, 400.5).await.is_empty(), "the clock is a year ahead");
    assert!(f.days(at, 2.0, 3.0).await.is_empty(), "and right again");
    assert!(f.days(at, 30.0, 30.5).await.is_empty(), "noticed only now");
    assert!(f.days(at, 90.0, 90.5).await.is_empty(), "the app wasn't used for two months");
    assert_eq!(f.days(at, 91.0, 91.0).await, [ws.id]);
}

#[tokio::test]
async fn nothing_goes_while_the_repository_is_at_work() {
    let f = fixture().await;
    let (ws, busy) = (f.workspace().await, f.workspace().await);
    let (_, archived) = f.archive(&ws).await;
    let at = archived.archived_at.unwrap();
    assert!(f.days(at, 29.0, 30.5).await.is_empty());
    let job = WorkspaceJob::start(&f.core.jobs, &busy.id);
    assert!(f.days(at, 31.0, 31.5).await.is_empty(), "a script runs");
    drop(job);
    let terminal = format!("{}:1", busy.id);
    f.core.terminals.spawn(&terminal, Path::new(&busy.path), 80, 24, Some("sleep 60"), &[], |_| {}, || {}).unwrap();
    assert!(f.days(at, 32.0, 32.5).await.is_empty(), "a terminal is open");
    f.core.terminals.kill(&terminal);
    assert_eq!(f.days(at, 33.0, 33.0).await, [ws.id]);
}

#[tokio::test]
async fn two_apps_at_once_delete_it_once() {
    let f = fixture().await;
    let second = open(&f.tmp.path().join("data"));
    let ws = full(&f, "chat").await;
    let (_, archived) = f.archive(&ws).await;
    let at = archived.archived_at.unwrap();
    assert!(f.days(at, 29.0, 30.5).await.is_empty());
    let (a, b) = tokio::join!(f.core.look_through_archive(at + 31 * DAY), second.look_through_archive(at + 31 * DAY));
    assert_eq!([a.unwrap(), b.unwrap()].concat(), std::slice::from_ref(&ws.id));
    assert!(!f.exists(&ws.id) && !Path::new(&ws.path).exists());
    assert!(f.days(at, 32.0, 33.0).await.is_empty(), "a second time finds nothing");
}

/// Restoring in another app at the same moment: either it is back with everything, or it is gone with everything.
#[tokio::test]
async fn a_restore_during_the_deletion_is_all_or_nothing() {
    let f = fixture().await;
    let second = open(&f.tmp.path().join("data"));
    for wait in [0, 60, 120, 200, 300] {
        let ws = full(&f, &format!("chat{wait}")).await;
        let (_, archived) = f.archive(&ws).await;
        let at = archived.archived_at.unwrap();
        f.days(at, 29.0, 30.5).await;
        let restore = async {
            tokio::time::sleep(Duration::from_millis(wait)).await;
            second.restore_workspace(&ws.id).await
        };
        let (deleted, restored) = tokio::join!(f.core.look_through_archive(at + 31 * DAY), restore);
        let deleted = deleted.is_ok_and(|ids| !ids.is_empty());
        assert_ne!(deleted, restored.is_ok(), "{wait}");
        assert_eq!((Path::new(&ws.path).join(".env").exists(), f.exists(&ws.id)), (!deleted, !deleted), "{wait}");
        assert_eq!(git::branch_exists(&f.repo, &ws.branch).await, !deleted, "{wait}");
    }
}

/// What the two tests above meet only by chance.
#[tokio::test]
async fn one_app_waits_for_the_other() {
    let f = fixture().await;
    let ws = f.workspace().await;
    let (_, archived) = f.archive(&ws).await;
    let at = archived.archived_at.unwrap();
    f.days(at, 29.0, 30.5).await;
    let data = f.tmp.path().join("data");
    let looking = FileLock::get(&data.join("archive-look.lock")).await.unwrap();
    assert!(f.days(at, 31.0, 31.0).await.is_empty(), "another app is looking");
    drop(looking);
    let deleting = FileLock::get(&data.join("archive.lock")).await.unwrap();
    let restore = f.core.restore_workspace(&ws.id);
    tokio::pin!(restore);
    assert!(tokio::time::timeout(Duration::from_millis(400), &mut restore).await.is_err(), "another app is deleting");
    assert_eq!(f.core.store.workspace(&ws.id).unwrap().status, "archived");
    drop(deleting);
    restore.await.unwrap();
}

/// As if a proof build worked on a copy of the user's database.
#[tokio::test]
async fn another_build_than_the_released_one_deletes_nothing_outside_its_data_folder() {
    let f = fixture().await;
    let as_released = |is: bool| f.core.deletes_anywhere.store(is, std::sync::atomic::Ordering::SeqCst);
    as_released(false);
    let ws = full(&f, "chat").await;
    let (_, archived) = f.archive(&ws).await;
    let at = archived.archived_at.unwrap();
    let (files, refs) = (everything(Path::new(&ws.path)), run(&f.repo, &["for-each-ref", "refs/heads", "refs/runner"]).await);
    let unchanged = || async { everything(Path::new(&ws.path)) == files && run(&f.repo, &["for-each-ref", "refs/heads", "refs/runner"]).await == refs };
    assert!(f.days(at, 29.0, 33.0).await.is_empty());
    assert!(f.exists(&ws.id) && unchanged().await);
    // The copy was made in the middle of a deletion: the released app brings it to its end.
    let (Look::Safe(begun), _) = f.core.look(&archived, None, None).await.unwrap() else { panic!("not safe") };
    f.core.store.begin_deletion(&ws.id, &begun).unwrap();
    f.core.store.conn.lock().execute("UPDATE workspace_deletions SET chats_gone = 1", []).unwrap();
    assert!(f.days(at, 34.0, 34.0).await.is_empty());
    assert!(unchanged().await);
    f.core.store.end_deletion(&ws.id).unwrap();
    assert!(!f.core.may_delete(&begun));
    assert!(!f.core.may_delete(&Begun { path: f.core.data_dir.join("ws/oslo"), ..(*begun).clone() }), "its project is the user's");
    std::fs::create_dir_all(f.core.data_dir.join("ws")).unwrap();
    std::fs::create_dir_all(f.core.data_dir.join("repo/.git")).unwrap();
    assert!(f.core.may_delete(&Begun { path: f.core.data_dir.join("ws/oslo"), common: f.core.data_dir.join("repo/.git"), ..(*begun).clone() }));
    as_released(true);
    assert_eq!(f.days(at, 35.0, 36.5).await, [ws.id]);
}

#[tokio::test]
async fn a_crash_before_the_chats_are_gone_takes_it_all_back() {
    let f = fixture().await;
    let ws = full(&f, "chat").await;
    let (_, archived) = f.archive(&ws).await;
    let before = everything(Path::new(&ws.path));
    for restore in [false, true] {
        let (Look::Safe(begun), _) = f.core.look(&archived, None, None).await.unwrap() else { panic!("not safe") };
        f.core.store.begin_deletion(&ws.id, &begun).unwrap();
        std::fs::rename(&begun.path, &begun.aside).unwrap();
        // Git notices by itself that the worktree has moved.
        std::fs::write(begun.git_dir.join("gitdir"), format!("{}/.git\n", begun.aside.display())).unwrap();
        if restore {
            f.core.restore_workspace(&ws.id).await.unwrap();
        } else {
            f.core.look_through_archive(archived.archived_at.unwrap() + DAY).await.unwrap();
        }
        assert_eq!(everything(Path::new(&ws.path)), before);
        assert_eq!(std::fs::read_to_string(begun.git_dir.join("gitdir")).unwrap(), begun.link);
        assert!(f.core.store.deletions().unwrap().is_empty() && f.exists(&ws.id) && !begun.aside.exists());
    }
}

#[tokio::test]
async fn a_crash_after_the_chats_are_gone_goes_on_to_the_end() {
    let f = fixture().await;
    let ws = full(&f, "chat").await;
    let (_, archived) = f.archive(&ws).await;
    let (Look::Safe(begun), _) = f.core.look(&archived, None, None).await.unwrap() else { panic!("not safe") };
    f.core.store.begin_deletion(&ws.id, &begun).unwrap();
    std::fs::rename(&begun.path, &begun.aside).unwrap();
    f.core.store.forget_archived(&archived, &begun, Path::new("/nowhere")).unwrap();
    // Half of git's own folder was gone already.
    std::fs::remove_file(begun.git_dir.join("HEAD")).unwrap();
    f.core.look_through_archive(archived.archived_at.unwrap() + DAY).await.unwrap();
    assert!(!begun.aside.exists() && !begun.git_dir.exists() && !f.exists(&ws.id));
    assert!(!git::branch_exists(&f.repo, &ws.branch).await);
    assert_eq!(run(&f.repo, &["for-each-ref", "refs/runner"]).await, "");
    assert!(f.core.store.deletions().unwrap().is_empty());
}

/// What comes in between the look and the deletion: the folder goes back, with everything.
#[tokio::test]
async fn work_that_comes_at_the_last_moment_stops_it() {
    let f = fixture().await;
    let ws = full(&f, "chat").await;
    let (_, archived) = f.archive(&ws).await;
    let path = Path::new(&ws.path);
    let base = run(&f.repo, &["rev-parse", "origin/main"]).await.trim().to_string();
    let (Look::Safe(begun), _) = f.core.look(&archived, Some(&base), None).await.unwrap() else { panic!("not safe") };
    for what in ["a file", "a commit on the branch", "another folder", "a restore"] {
        let mut begun = begun.clone();
        let mut seen = archived.clone();
        match what {
            "a file" => std::fs::write(path.join("new.txt"), "x").unwrap(),
            "a commit on the branch" => begun.refs[0].1 = "1".repeat(40),
            "another folder" => begun.inode += 1,
            _ => seen.archived_at = Some(1),
        }
        f.core.store.begin_deletion(&ws.id, &begun).unwrap();
        assert!(f.core.delete_chats(&seen, &begun, &base, None).await.is_err(), "{what}");
        if what == "another folder" {
            // It was only made up here; the real one goes back.
            begun.inode -= 1;
        }
        f.core.take_back(&ws.id, &begun).unwrap();
        let _ = std::fs::remove_file(path.join("new.txt"));
        assert!(path.join(".env").exists() && f.exists(&ws.id) && f.core.store.sessions(&ws.id).unwrap().len() == 1, "{what}");
        assert!(git::branch_exists(&f.repo, &ws.branch).await, "{what}");
    }
}

#[tokio::test]
async fn the_branch_that_was_named_after_the_task_is_still_known() {
    let f = fixture().await;
    let ws = f.workspace().await;
    run(Path::new(&ws.path), &["branch", "-m", &ws.branch, "suneiro/fix-login"]).await;
    f.core.store.set_workspace_branch(&ws.id, "suneiro/fix-login").unwrap();
    f.core.store.made_branch_renamed(&ws.id, &ws.branch, "suneiro/fix-login").unwrap();
    let (_, archived) = f.archive(&ws).await;
    assert_eq!(f.days(archived.archived_at.unwrap(), 29.0, 32.0).await, [ws.id]);
    assert!(!git::branch_exists(&f.repo, "suneiro/fix-login").await);
}

#[tokio::test]
async fn the_folders_that_stay_are_named_when_the_repository_is_removed() {
    let f = fixture().await;
    let (ws, gone, active) = (f.workspace().await, f.workspace().await, f.workspace().await);
    f.archive(&ws).await;
    f.archive(&gone).await;
    std::fs::rename(&gone.path, f.tmp.path().join("away")).unwrap();
    assert_eq!(f.core.archived_folders(&f.r.id).unwrap(), std::slice::from_ref(&ws.path));
    f.core.archive_workspace(&active.id).await.unwrap();
    f.core.store.remove_repo(&f.r.id).unwrap();
    assert!(Path::new(&ws.path).join("app.txt").exists() && f.core.store.made(&ws.id).unwrap().is_none());
}

// ---- merged with a pull request ----

impl Fixture {
    fn root(&self) -> PathBuf {
        std::fs::canonicalize(self.tmp.path()).unwrap()
    }
    /// `origin` is `o/r` on github.com from here on, and GitHub has no pull request yet.
    async fn on_github(&self) {
        let (root, fixtures) = (self.root(), Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures"));
        std::fs::create_dir_all(root.join("github/o")).unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(root.join("origin.git"), root.join("github/o/r.git")).unwrap();
            std::os::unix::fs::symlink(fixtures.join("fake-gh.sh"), self.repo.join(".git/fake-gh")).unwrap();
        }
        let ssh = format!("'{}' '{}'", fixtures.join("fake-ssh.sh").display(), root.display());
        let url = "git@github.com:o/r.git";
        // Whatever the settings of this computer make of such an address: it stays, and never goes out to the network.
        let (own, own_push) = (format!("url.{url}.insteadOf"), format!("url.{url}.pushInsteadOf"));
        for (key, value) in [
            ("core.sshCommand", ssh.as_str()), ("ssh.variant", "simple"), ("remote.origin.url", url), (&own, url), (&own_push, url),
            ("protocol.https.allow", "never"),
        ] {
            run(&self.repo, &["config", key, value]).await;
        }
        self.github(&[]);
    }
    fn github(&self, prs: &[serde_json::Value]) {
        std::fs::write(self.root().join("gh.json"), serde_json::to_string(prs).unwrap()).unwrap();
    }
    fn questions(&self) -> Vec<String> {
        std::fs::read_to_string(self.root().join("gh.log")).unwrap_or_default().lines().map(Into::into).collect()
    }
    /// Work with two commits, pushed.
    async fn work(&self, ws: &Workspace) -> String {
        for text in ["one", "two"] {
            std::fs::write(path(ws).join("feature.txt"), text).unwrap();
            run(path(ws), &["add", "."]).await;
            run(path(ws), &["commit", "-q", "-m", text]).await;
        }
        run(path(ws), &["push", "-q", "origin", &ws.branch]).await;
        run(path(ws), &["rev-parse", "HEAD"]).await.trim().into()
    }
    /// The branch goes into `into` as one new commit, as with GitHub's "Squash and merge". Returns that commit.
    async fn squash(&self, branch: &str, into: &str) -> String {
        run(&self.repo, &["checkout", "-q", "-B", into, "main"]).await;
        run(&self.repo, &["merge", "-q", "--squash", branch]).await;
        run(&self.repo, &["commit", "-q", "-m", "squashed"]).await;
        run(&self.repo, &["push", "-q", "origin", into]).await;
        let merge = run(&self.repo, &["rev-parse", "HEAD"]).await.trim().to_string();
        run(&self.repo, &["checkout", "-q", "main"]).await;
        // What the app knows by itself is from before the merge.
        run(&self.repo, &["update-ref", "refs/remotes/origin/main", "main~0"]).await;
        merge
    }
    /// Work that is merged with the one pull request of its branch.
    async fn merged(&self, ws: &Workspace) -> serde_json::Value {
        self.on_github().await;
        let head = self.work(ws).await;
        let pr = pull_request(ws, &head, &self.squash(&ws.branch, "main").await);
        self.github(std::slice::from_ref(&pr));
        pr
    }
}
/// As in GitHub's list of pull requests, with what isn't read left out.
fn pull_request(ws: &Workspace, head: &str, merge: &str) -> serde_json::Value {
    let repo = serde_json::json!({"full_name": "o/r"});
    serde_json::json!({
        "number": 7, "state": "closed", "merged_at": "2026-12-27T18:53:13Z", "merge_commit_sha": merge,
        "head": {"ref": ws.branch, "sha": head, "repo": repo}, "base": {"ref": "main", "repo": repo},
    })
}

#[tokio::test]
async fn work_that_github_squashed_goes_after_its_thirty_days() {
    // The branch is still there after the merge, or GitHub has deleted it.
    for branch_stays in [true, false] {
        let f = fixture().await;
        let ws = full(&f, "chat").await;
        f.merged(&ws).await;
        if !branch_stays {
            run(&f.repo, &["push", "-q", "origin", "--delete", &ws.branch]).await;
        }
        let (done, archived) = f.archive(&ws).await;
        let at = archived.archived_at.unwrap();
        assert_eq!((done.delete_at, done.kept), (Some(at + 30 * DAY), None), "the date is named at once");
        assert_eq!(f.questions(), [format!("api --hostname github.com -X GET repos/o/r/pulls -f head=o:{} -f state=all -f per_page=100", ws.branch)]);
        assert!(f.days(at, 0.0, 30.5).await.is_empty());
        assert!(path(&ws).join(".env").exists() && git::branch_exists(&f.repo, &ws.branch).await);
        let before = f.questions().len();
        assert_eq!(f.days(at, 31.0, 31.0).await, std::slice::from_ref(&ws.id));
        assert_eq!(f.questions().len(), before + 2, "asked again right before the deletion");
        assert!(!path(&ws).exists() && !f.exists(&ws.id) && !git::branch_exists(&f.repo, &ws.branch).await);
        // The remote is only read.
        assert_eq!(run(&f.repo, &["ls-remote", "origin", &format!("refs/heads/{}", ws.branch)]).await.is_empty(), !branch_stays);
    }
}

#[tokio::test]
async fn merged_into_a_branch_counts_once_that_branch_is_in_the_main_one() {
    let f = fixture().await;
    let ws = f.workspace().await;
    f.on_github().await;
    let head = f.work(&ws).await;
    let mut pr = pull_request(&ws, &head, &f.squash(&ws.branch, "next").await);
    pr["base"]["ref"] = "next".into();
    f.github(&[pr]);
    let (done, archived) = f.archive(&ws).await;
    let at = archived.archived_at.unwrap();
    assert_eq!((done.delete_at, done.kept), (None, Some("notAllMerged".into())));
    assert!(f.days(at, 1.0, 39.5).await.is_empty());
    run(&f.repo, &["merge", "-q", "--no-ff", "-m", "next", "next"]).await;
    run(&f.repo, &["push", "-q", "origin", "main"]).await;
    assert!(f.days(at, 40.0, 47.5).await.is_empty());
    assert_eq!(f.core.store.workspace(&ws.id).unwrap().delete_at, Some(at + 47 * DAY), "a week ahead");
    assert_eq!(f.days(at, 48.0, 48.0).await, [ws.id]);
}

/// Started from a branch that was there before: that one stays, and its pull request counts like any other.
#[tokio::test]
async fn a_merged_branch_that_suneiro_did_not_make_stays() {
    let f = fixture().await;
    run(&f.repo, &["branch", "theirs"]).await;
    let ws = f.core.create_workspace_from(&f.r.id, Some("theirs"), None).await.unwrap();
    let ws = f.ready(&ws.id).await;
    f.merged(&ws).await;
    let (_, archived) = f.archive(&ws).await;
    let asked = f.questions().len();
    run(path(&ws), &["checkout", "-q", "--detach"]).await;
    let base = f.core.base_of(&f.r).await.unwrap().unwrap();
    assert_eq!(f.core.merged_on_github(&archived, &f.r, &base).await.unwrap(), Answer::Not(Keep::Commits));
    assert_eq!(f.questions().len(), asked, "without a branch there is nothing to ask about");
    run(path(&ws), &["checkout", "-q", "theirs"]).await;
    assert_eq!(f.days(archived.archived_at.unwrap(), 29.0, 32.0).await, [ws.id]);
    assert!(!Path::new(&ws.path).exists() && git::branch_exists(&f.repo, "theirs").await);
}

/// A merged pull request isn't enough: all of this stays.
#[tokio::test]
async fn whatever_github_did_not_merge_exactly_stays() {
    all_stay(vec![
        ("one commit more here", Keep::NotAllMerged, |f, ws| Box::pin(async {
            f.merged(ws).await;
            run(path(ws), &["commit", "-q", "--allow-empty", "-m", "more"]).await;
        })),
        ("one commit more here, and the branch is deleted on GitHub", Keep::NotAllMerged, |f, ws| Box::pin(async {
            f.merged(ws).await;
            run(&f.repo, &["push", "-q", "origin", "--delete", &ws.branch]).await;
            run(path(ws), &["commit", "-q", "--allow-empty", "-m", "more"]).await;
        })),
        ("one commit less here", Keep::NotAllMerged, |f, ws| Box::pin(async {
            f.merged(ws).await;
            run(path(ws), &["reset", "-q", "--hard", "HEAD~1"]).await;
        })),
        ("another commit with the same content", Keep::NotAllMerged, |f, ws| Box::pin(async {
            f.merged(ws).await;
            run(path(ws), &["commit", "-q", "--amend", "-m", "other words"]).await;
        })),
        ("a push to the branch after the merge", Keep::NotAllMerged, |f, ws| Box::pin(async {
            f.merged(ws).await;
            run(&f.repo, &["push", "-q", "--force", "origin", &format!("main:refs/heads/{}", ws.branch)]).await;
        })),
        ("a pull request that was opened again", Keep::Commits, |f, ws| Box::pin(async {
            let mut pr = f.merged(ws).await;
            (pr["state"], pr["merged_at"]) = ("open".into(), serde_json::Value::Null);
            f.github(&[pr]);
        })),
        ("a closed pull request", Keep::Commits, |f, ws| Box::pin(async {
            let mut pr = f.merged(ws).await;
            pr["merged_at"] = serde_json::Value::Null;
            f.github(&[pr]);
        })),
        ("no pull request", Keep::Commits, |f, ws| Box::pin(async {
            f.merged(ws).await;
            f.github(&[]);
        })),
        ("a branch name that was used twice", Keep::NotAllMerged, |f, ws| Box::pin(async {
            let pr = f.merged(ws).await;
            let mut first = pr.clone();
            first["head"]["sha"] = "1".repeat(40).into();
            f.github(&[pr, first]);
        })),
        ("a second pull request that is open", Keep::NotAllMerged, |f, ws| Box::pin(async {
            let pr = f.merged(ws).await;
            let mut second = pr.clone();
            (second["state"], second["merged_at"]) = ("open".into(), serde_json::Value::Null);
            f.github(&[second, pr]);
        })),
        ("a pull request from a fork", Keep::NotAllMerged, |f, ws| Box::pin(async {
            let mut pr = f.merged(ws).await;
            pr["head"]["repo"]["full_name"] = "someone/r".into();
            f.github(&[pr]);
        })),
        ("a pull request from a fork that is gone", Keep::NotAllMerged, |f, ws| Box::pin(async {
            let mut pr = f.merged(ws).await;
            pr["head"]["repo"] = serde_json::Value::Null;
            f.github(&[pr]);
        })),
        ("a pull request in another repository", Keep::NotAllMerged, |f, ws| Box::pin(async {
            let mut pr = f.merged(ws).await;
            pr["base"]["repo"]["full_name"] = "o/other".into();
            f.github(&[pr]);
        })),
        ("a pull request of another branch", Keep::NotAllMerged, |f, ws| Box::pin(async {
            let mut pr = f.merged(ws).await;
            pr["head"]["ref"] = "another".into();
            f.github(&[pr]);
        })),
        ("a pull request into another branch", Keep::NotAllMerged, |f, ws| Box::pin(async {
            f.on_github().await;
            let head = f.work(ws).await;
            let mut pr = pull_request(ws, &head, &f.squash(&ws.branch, "next").await);
            pr["base"]["ref"] = "next".into();
            f.github(&[pr]);
        })),
        ("a merge that nobody has any more", Keep::NotAllMerged, |f, ws| Box::pin(async {
            let mut pr = f.merged(ws).await;
            pr["merge_commit_sha"] = "2".repeat(40).into();
            f.github(&[pr]);
        })),
        ("a merge without a commit", Keep::NotAllMerged, |f, ws| Box::pin(async {
            let mut pr = f.merged(ws).await;
            pr["merge_commit_sha"] = serde_json::Value::Null;
            f.github(&[pr]);
        })),
    ])
    .await;
}

/// The other reasons to stay are the same with a merged pull request.
#[tokio::test]
async fn a_merged_pull_request_overrules_nothing() {
    all_stay(vec![
        ("a new file", Keep::Changes, |f, ws| Box::pin(async {
            f.merged(ws).await;
            std::fs::write(path(ws).join("new.txt"), "x").unwrap();
        })),
        ("a changed file that git was told to overlook", Keep::Changes, |f, ws| Box::pin(async {
            f.merged(ws).await;
            run(path(ws), &["update-index", "--assume-unchanged", "app.txt"]).await;
            std::fs::write(path(ws).join("app.txt"), "changed\n").unwrap();
        })),
        ("a stash", Keep::Stash, |f, ws| Box::pin(async {
            f.merged(ws).await;
            std::fs::write(path(ws).join("app.txt"), "changed\n").unwrap();
            run(path(ws), &["stash", "push", "-q", "-m", "later"]).await;
        })),
        ("another repository inside", Keep::Inside, |f, ws| Box::pin(async {
            f.merged(ws).await;
            std::fs::create_dir_all(path(ws).join("node_modules/fork")).unwrap();
            run(&path(ws).join("node_modules/fork"), &["init", "-q"]).await;
        })),
        ("a lock", Keep::InUse, |f, ws| Box::pin(async {
            f.merged(ws).await;
            run(&f.repo, &["worktree", "lock", &ws.path]).await;
        })),
        ("imported", Keep::Imported, |f, ws| Box::pin(async {
            f.merged(ws).await;
            f.core.store.conn.lock().execute("INSERT INTO workspace_imports (source, key, workspace_id, imported_at) VALUES ('conductor', 'k', ?1, 1)", [&ws.id]).unwrap();
        })),
        ("a commit without a branch", Keep::Commits, |f, ws| Box::pin(async {
            f.merged(ws).await;
            run(path(ws), &["checkout", "-q", "--detach"]).await;
            run(path(ws), &["commit", "-q", "--allow-empty", "-m", "work"]).await;
        })),
        ("a merged branch checked out, and work on the one that Suneiro made", Keep::Commits, |f, ws| Box::pin(async {
            let mut pr = f.merged(ws).await;
            run(path(ws), &["checkout", "-q", "-b", "another"]).await;
            pr["head"]["ref"] = "another".into();
            f.github(&[pr]);
            let more = run(&f.repo, &["commit-tree", "-p", &ws.branch, "-m", "more", &format!("{}^{{tree}}", ws.branch)]).await;
            run(&f.repo, &["update-ref", &format!("refs/heads/{}", ws.branch), more.trim()]).await;
        })),
    ])
    .await;
}

#[tokio::test]
async fn without_an_answer_from_github_nothing_is_deleted() {
    all_stay(vec![
        ("signed out", Keep::NoAnswer, |f, ws| Box::pin(async {
            f.merged(ws).await;
            std::fs::write(f.root().join("gh.refuse"), "To get started with GitHub CLI, please run: gh auth login\n").unwrap();
        })),
        ("too many requests", Keep::NoAnswer, |f, ws| Box::pin(async {
            f.merged(ws).await;
            std::fs::write(f.root().join("gh.refuse"), "gh: API rate limit exceeded (HTTP 403)\n").unwrap();
        })),
        ("an answer that can't be read", Keep::NoAnswer, |f, ws| Box::pin(async {
            f.merged(ws).await;
            std::fs::write(f.root().join("gh.json"), "<html>").unwrap();
        })),
        ("a message in place of the list", Keep::NoAnswer, |f, ws| Box::pin(async {
            f.merged(ws).await;
            std::fs::write(f.root().join("gh.json"), r#"{"message": "Moved"}"#).unwrap();
        })),
        ("no connection to GitHub's repository", Keep::NoAnswer, |f, ws| Box::pin(async {
            f.merged(ws).await;
            std::fs::remove_dir_all(f.root().join("github")).unwrap();
        })),
        ("a repository that isn't on GitHub", Keep::Commits, |f, ws| Box::pin(async {
            f.merged(ws).await;
            run(&f.repo, &["remote", "set-url", "origin", &f.root().join("origin.git").to_string_lossy()]).await;
            std::fs::write(f.root().join("gh.refuse"), "not asked").unwrap();
        })),
    ])
    .await;
}

/// GitHub falls silent after the date was named: the date stays, and the day of waiting starts again.
#[tokio::test]
async fn it_waits_until_github_answers_again() {
    let f = fixture().await;
    let ws = f.workspace().await;
    f.merged(&ws).await;
    let (_, archived) = f.archive(&ws).await;
    let at = archived.archived_at.unwrap();
    assert!(f.days(at, 29.0, 30.5).await.is_empty());
    let silent = f.root().join("gh.silent");
    std::fs::write(&silent, "").unwrap();
    let asked = std::time::Instant::now();
    assert!(f.days(at, 31.0, 31.0).await.is_empty(), "no answer at all");
    assert!(asked.elapsed() < Duration::from_secs(40), "it waited too long");
    std::fs::rename(&silent, f.root().join("gh.refuse")).unwrap();
    assert!(f.days(at, 31.5, 34.0).await.is_empty());
    assert!(path(&ws).exists() && f.core.store.workspace(&ws.id).unwrap().delete_at == Some(at + 30 * DAY));
    std::fs::remove_file(f.root().join("gh.refuse")).unwrap();
    assert!(f.days(at, 34.5, 35.0).await.is_empty(), "the day of waiting starts again");
    assert_eq!(f.days(at, 35.5, 35.5).await, [ws.id]);
}

/// Each of the two questions on the day of the deletion counts.
#[tokio::test]
async fn what_github_says_right_before_the_deletion_counts() {
    let f = fixture().await;
    let ws = full(&f, "chat").await;
    let pr = f.merged(&ws).await;
    let (_, archived) = f.archive(&ws).await;
    let at = archived.archived_at.unwrap();
    assert!(f.days(at, 29.0, 30.5).await.is_empty());
    let mut second = pr.clone();
    (second["state"], second["merged_at"]) = ("open".into(), serde_json::Value::Null);
    std::fs::write(f.root().join("gh.next"), serde_json::to_string(&[pr, second]).unwrap()).unwrap();
    assert!(f.days(at, 31.0, 31.0).await.is_empty());
    assert!(!f.root().join("gh.next").exists(), "GitHub was asked");
    assert!(path(&ws).join(".env").exists() && f.core.store.sessions(&ws.id).unwrap().len() == 1 && git::branch_exists(&f.repo, &ws.branch).await);
    assert!(f.days(at, 31.5, 31.5).await.is_empty());
    assert_eq!((f.kept(&ws.id), f.core.store.workspace(&ws.id).unwrap().delete_at), (Some("notAllMerged".into()), None));
}

/// Between GitHub's answer and the deletion: only the merged commit may be there, on its branch.
#[tokio::test]
async fn a_commit_after_githubs_answer_stops_it() {
    let f = fixture().await;
    let ws = full(&f, "chat").await;
    f.merged(&ws).await;
    let (_, archived) = f.archive(&ws).await;
    let base = f.core.base_of(&f.r).await.unwrap().unwrap();
    let Answer::Merged(merged) = f.core.merged_on_github(&archived, &f.r, &base).await.unwrap() else { panic!("not merged") };
    let look = |merged| f.core.look(&archived, Some(&base), merged);
    let (Look::Safe(begun), _) = look(Some(&merged)).await.unwrap() else { panic!("not safe") };
    assert!(matches!(look(None).await.unwrap().0, Look::Keep(Keep::Commits)));
    let elsewhere = Merged { branch: "another".into(), ..merged.clone() };
    assert!(matches!(look(Some(&elsewhere)).await.unwrap().0, Look::Keep(Keep::Commits)), "another branch");
    run(path(&ws), &["commit", "-q", "--allow-empty", "-m", "at the last moment"]).await;
    assert!(matches!(look(Some(&merged)).await.unwrap().0, Look::Keep(Keep::Commits)), "before the folder is moved");
    f.core.store.begin_deletion(&ws.id, &begun).unwrap();
    let stopped = f.core.delete_chats(&archived, &begun, &base, Some(&merged)).await.unwrap_err();
    assert!(stopped.to_string().contains("commits"), "{stopped}");
    f.core.take_back(&ws.id, &begun).unwrap();
    assert!(path(&ws).join(".env").exists() && f.exists(&ws.id));
}

/// Another branch is checked out than the one that Suneiro made, and that one has work too.
#[tokio::test]
async fn a_merged_branch_says_nothing_about_the_other_one() {
    let f = fixture().await;
    let ws = f.workspace().await;
    let mut pr = f.merged(&ws).await;
    run(path(&ws), &["checkout", "-q", "-b", "another"]).await;
    pr["head"]["ref"] = "another".into();
    f.github(&[pr]);
    let more = run(&f.repo, &["commit-tree", "-p", &ws.branch, "-m", "more", &format!("{}^{{tree}}", ws.branch)]).await;
    run(&f.repo, &["update-ref", &format!("refs/heads/{}", ws.branch), more.trim()]).await;
    let (_, archived) = f.archive(&ws).await;
    let base = f.core.base_of(&f.r).await.unwrap().unwrap();
    assert_eq!(f.core.merged_on_github(&archived, &f.r, &base).await.unwrap(), Answer::Not(Keep::Commits));
    // Even if GitHub had been asked about the one that is checked out.
    let merged = Merged { branch: "another".into(), commit: run(path(&ws), &["rev-parse", "HEAD"]).await.trim().into() };
    assert!(matches!(f.core.look(&archived, Some(&base), Some(&merged)).await.unwrap().0, Look::Keep(Keep::Commits)));
}

#[test]
fn only_one_complete_answer_counts_as_merged() {
    let (sha, merge) = ("a".repeat(40), "b".repeat(40));
    let repo = serde_json::json!({"full_name": "O/R"});
    let pr = serde_json::json!({"state": "closed", "merged_at": "x", "merge_commit_sha": merge, "head": {"ref": "b", "sha": sha, "repo": repo}, "base": {"repo": repo}});
    assert_eq!(merged_exactly(std::slice::from_ref(&pr), "o/r", "b", &sha), Ok(merge));
    for (at, value) in [("/state", "open"), ("/merge_commit_sha", "--all"), ("/merge_commit_sha", ""), ("/head/ref", "B"), ("/head/sha", "")] {
        let mut pr = pr.clone();
        *pr.pointer_mut(at).unwrap() = value.into();
        assert_eq!(merged_exactly(&[pr], "o/r", "b", &sha), Err(Keep::NotAllMerged), "{at} {value}");
    }
}
