//! Archiving a local workspace only hides it: its folder stays where and as it is. Real git repositories in temporary folders.
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use suneiro_core::{git, workspace::RepoConfig, workspace::Scripts, Core, Repo, Workspace};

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
    Core::new(data, Arc::new(|_| {})).unwrap()
}

async fn fixture() -> Fixture {
    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("repo");
    std::fs::create_dir(&repo).unwrap();
    run(&repo, &["init", "-q", "-b", "main"]).await;
    for (key, value) in [("commit.gpgsign", "false"), ("user.email", "t@t"), ("user.name", "t")] {
        run(&repo, &["config", key, value]).await;
    }
    std::fs::write(repo.join(".gitignore"), ".env\n*.sqlite\nnode_modules/\n").unwrap();
    std::fs::write(repo.join("app.txt"), "one\n").unwrap();
    std::fs::write(repo.join("other.txt"), "one\n").unwrap();
    run(&repo, &["add", "."]).await;
    run(&repo, &["commit", "-q", "-m", "init"]).await;
    let core = open(&tmp.path().join("data"));
    let mut settings = core.settings();
    settings.workspaces_root = tmp.path().join("ws").to_string_lossy().into();
    core.save_settings(&settings).unwrap();
    let r = core.add_repo(&repo.to_string_lossy()).await.unwrap();
    Fixture { tmp, repo, core, r }
}

impl Fixture {
    async fn ready(&self, id: &str) -> Workspace {
        for _ in 0..400 {
            let ws = self.core.store.workspace(id).unwrap();
            if ws.status == "ready" {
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
    fn scripts(&self, setup: Option<&str>, archive: Option<&str>) {
        let scripts = Scripts { setup: setup.map(Into::into), run: None, archive: archive.map(Into::into) };
        self.core.save_repo_settings(&self.r.id, &RepoConfig { scripts, copy: vec![] }).unwrap();
    }
    fn status(&self, id: &str) -> String {
        self.core.store.workspace(id).unwrap().status
    }
}

/// Every file below `dir`, byte for byte, without the time of the last look that git keeps in its index.
fn files(dir: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    let mut all = BTreeMap::new();
    for entry in std::fs::read_dir(dir).unwrap().flatten() {
        let path = entry.path();
        if path.is_dir() {
            all.extend(files(&path));
        } else {
            all.insert(path.clone(), std::fs::read(&path).unwrap());
        }
    }
    all
}

/// Work of every kind that Git tells apart.
async fn work_in(path: &Path) {
    std::fs::write(path.join("committed.txt"), "in a commit").unwrap();
    run(path, &["add", "committed.txt"]).await;
    run(path, &["commit", "-q", "-m", "work"]).await;
    std::fs::write(path.join(".env"), "SECRET=only here\n").unwrap();
    std::fs::write(path.join("local.sqlite"), [0u8, 159, 146, 150, 255, 0, 13, 10]).unwrap();
    std::fs::create_dir_all(path.join("node_modules/dep")).unwrap();
    std::fs::write(path.join("node_modules/dep/index.js"), "built").unwrap();
    std::fs::write(path.join("app.txt"), "staged\n").unwrap();
    run(path, &["add", "app.txt"]).await;
    std::fs::write(path.join("app.txt"), "staged\nand changed again\n").unwrap();
    std::fs::write(path.join("other.txt"), "changed\n").unwrap();
    std::fs::write(path.join("new.txt"), "new").unwrap();
}
async fn status_of(path: &Path) -> String {
    run(path, &["status", "--porcelain=v2", "--branch", "--ignored"]).await
}

#[tokio::test]
async fn everything_in_the_folder_survives_archiving_and_restoring() {
    let f = fixture().await;
    let ws = f.workspace().await;
    let path = Path::new(&ws.path);
    work_in(path).await;
    let (before, git_before) = (files(path), status_of(path).await);
    // Neither may run over the kept files.
    f.scripts(Some("echo setup > .env"), None);

    let done = f.core.archive_workspace(&ws.id).await.unwrap();
    assert_eq!(done.script_failed, None);
    let archived = f.core.store.workspace(&ws.id).unwrap();
    assert_eq!(archived.status, "archived");
    assert!(archived.archived_at.is_some());
    assert!(f.core.store.workspaces().unwrap().is_empty(), "hidden from the list");
    assert_eq!(files(path), before);
    assert_eq!(status_of(path).await, git_before);
    assert_eq!(run(&f.repo, &["stash", "list"]).await, "");
    assert!(!f.tmp.path().join("ws/.trash").exists());

    let restored = f.core.restore_workspace(&ws.id).await.unwrap();
    assert_eq!((restored.status.as_str(), restored.archived_at), ("ready", None), "there at once: nothing is checked out");
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(f.status(&ws.id), "ready");
    assert_eq!(files(path), before);
    assert_eq!(status_of(path).await, git_before);
    assert!(f.core.restore_workspace(&ws.id).await.is_err(), "it isn't archived");
}

#[tokio::test]
async fn archiving_twice_changes_nothing() {
    let f = fixture().await;
    f.scripts(None, Some("echo ran >> ../archive.log"));
    let ws = f.workspace().await;
    let path = Path::new(&ws.path);
    work_in(path).await;
    f.core.archive_workspace(&ws.id).await.unwrap();
    let (at, before) = (f.core.store.workspace(&ws.id).unwrap().archived_at, files(path));
    tokio::time::sleep(Duration::from_millis(5)).await;
    f.core.archive_workspace(&ws.id).await.unwrap();
    assert_eq!(f.core.store.workspace(&ws.id).unwrap().archived_at, at);
    assert_eq!(files(path), before);
    let log = path.parent().unwrap().join("archive.log");
    assert_eq!(std::fs::read_to_string(&log).unwrap(), "ran\n");
    // Archived again after a restore, it runs again.
    f.core.restore_workspace(&ws.id).await.unwrap();
    f.core.archive_workspace(&ws.id).await.unwrap();
    assert_eq!(std::fs::read_to_string(&log).unwrap(), "ran\nran\n");
    assert_eq!(files(path), before);
}

#[tokio::test]
async fn an_archive_script_that_fails_is_told_and_stops_nothing() {
    let f = fixture().await;
    f.scripts(None, Some("echo stopping; echo 'no such container' >&2; exit 3"));
    let ws = f.workspace().await;
    let path = Path::new(&ws.path);
    work_in(path).await;
    let before = files(path);
    let done = f.core.archive_workspace(&ws.id).await.unwrap();
    assert_eq!(done.script_failed.as_deref(), Some("no such container"));
    assert_eq!(f.status(&ws.id), "archived");
    assert_eq!(files(path), before);
    f.core.restore_workspace(&ws.id).await.unwrap();
    assert_eq!(files(path), before);
}

/// Archives as versions before this one did.
async fn archive_the_old_way(f: &Fixture, ws: &Workspace) {
    let path = Path::new(&ws.path);
    run(path, &["stash", "push", "-q", "--include-untracked", "-m", &format!("runner-archive:{}", ws.id)]).await;
    std::fs::remove_dir_all(path).unwrap();
    run(&f.repo, &["worktree", "prune"]).await;
    f.core.store.set_workspace_status(&ws.id, "archived").unwrap();
    f.core.store.set_archived_at(&ws.id, Some(1)).unwrap();
}

#[tokio::test]
async fn one_archived_by_an_older_version_comes_back_from_its_branch_and_stash() {
    let f = fixture().await;
    let ws = f.workspace().await;
    let path = Path::new(&ws.path);
    work_in(path).await;
    archive_the_old_way(&f, &ws).await;
    f.scripts(Some("echo set up > setup.txt"), None);
    let restored = f.core.restore_workspace(&ws.id).await.unwrap();
    assert_eq!(restored.status, "creating");
    f.ready(&ws.id).await;
    let read = |name: &str| std::fs::read_to_string(path.join(name)).unwrap();
    assert_eq!((read("committed.txt"), read("app.txt"), read("new.txt")), ("in a commit".into(), "staged\nand changed again\n".into(), "new".into()));
    assert_eq!(read("setup.txt"), "set up\n", "a new checkout is set up, as before");
    assert_eq!(run(&f.repo, &["stash", "list"]).await, "", "the stash is used up");
    // From now on it is one like every other.
    let before = files(path);
    f.core.archive_workspace(&ws.id).await.unwrap();
    f.core.restore_workspace(&ws.id).await.unwrap();
    assert_eq!(files(path), before);
}

#[tokio::test]
async fn a_folder_that_is_not_this_workspaces_is_never_touched() {
    let f = fixture().await;
    let ws = f.workspace().await;
    let path = Path::new(&ws.path);
    archive_the_old_way(&f, &ws).await;
    let refused = async |what: &str| {
        let before = files(path);
        let error = f.core.restore_workspace(&ws.id).await.expect_err(what).to_string();
        assert_eq!(error, format!("{} already exists; move it away and try again", ws.path), "{what}");
        assert_eq!(f.status(&ws.id), "archived");
        assert_eq!(files(path), before, "{what}");
        std::fs::remove_dir_all(path).unwrap();
        run(&f.repo, &["worktree", "prune"]).await;
    };
    std::fs::create_dir_all(path).unwrap();
    std::fs::write(path.join("notes.txt"), "mine").unwrap();
    refused("a plain folder").await;

    run(f.tmp.path(), &["clone", "-q", &f.repo.to_string_lossy(), &ws.path]).await;
    refused("another clone").await;

    run(&f.repo, &["worktree", "add", "-q", "-b", "by-hand", &ws.path]).await;
    refused("a worktree of the same repository that somebody made by hand").await;

    // Its own, kept by this version, and then replaced.
    f.core.restore_workspace(&ws.id).await.unwrap();
    f.ready(&ws.id).await;
    f.core.archive_workspace(&ws.id).await.unwrap();
    std::fs::remove_dir_all(path).unwrap();
    run(&f.repo, &["worktree", "prune"]).await;
    run(&f.repo, &["worktree", "add", "-q", &ws.path, "by-hand"]).await;
    refused("a worktree in the place of the kept one").await;
    f.core.restore_workspace(&ws.id).await.unwrap();
    f.ready(&ws.id).await;
    assert_eq!(run(path, &["branch", "--show-current"]).await.trim(), ws.branch, "without a folder it comes back from its branch");
}

#[tokio::test]
async fn the_app_ends_while_it_archives() {
    let f = fixture().await;
    f.scripts(None, Some("touch ../started; sleep 30"));
    let ws = f.workspace().await;
    let path = Path::new(&ws.path);
    work_in(path).await;
    let before = files(path);
    let archiving = tokio::spawn({
        let (core, id) = (f.core.clone(), ws.id.clone());
        async move { core.archive_workspace(&id).await.map(|_| ()) }
    });
    while !path.parent().unwrap().join("started").exists() {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    archiving.abort();
    let _ = archiving.await;
    f.core.shutdown();

    let core = open(&f.tmp.path().join("data"));
    assert_eq!(core.store.workspace(&ws.id).unwrap().status, "ready", "not archived, and nothing is missing");
    assert_eq!(files(path), before);
    f.scripts(None, None);
    core.archive_workspace(&ws.id).await.unwrap();
    core.shutdown();
    // Another start of the app in between makes no difference.
    let core = open(&f.tmp.path().join("data"));
    core.restore_workspace(&ws.id).await.unwrap();
    assert_eq!(files(path), before);
}

#[tokio::test]
async fn terminals_end_with_the_archiving_and_a_running_setup_comes_first() {
    let f = fixture().await;
    f.scripts(Some("while [ ! -e ../go ]; do sleep 0.02; done"), None);
    let ws = f.core.create_workspace(&f.r.id).await.unwrap();
    let path = Path::new(&ws.path);
    for _ in 0..400 {
        if f.status(&ws.id) == "setting_up" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(f.core.archive_workspace(&ws.id).await.unwrap_err().to_string().contains("busy"));
    std::fs::write(path.parent().unwrap().join("go"), "").unwrap();
    f.ready(&ws.id).await;

    let open = |id: String| {
        let (closed, exited) = std::sync::mpsc::channel();
        f.core.open_terminal(&ws.id, &id, 80, 24, Some("while true; do echo x >> terminal; sleep 0.02; done"), |_| {}, move || closed.send(()).unwrap_or_default()).unwrap();
        exited
    };
    let (own, other) = (open(format!("{}:1", ws.id)), open("another-workspace:1".into()));
    while !path.join("terminal").exists() {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    f.core.archive_workspace(&ws.id).await.unwrap();
    own.recv_timeout(Duration::from_secs(5)).expect("its terminal ended");
    assert!(other.try_recv().is_err(), "the terminal of another workspace goes on");
    assert!(f.core.open_terminal(&ws.id, &format!("{}:2", ws.id), 80, 24, None, |_| {}, || {}).is_err(), "and none opens in the archive");
    f.core.shutdown();
}

#[tokio::test]
async fn the_branch_of_an_archived_workspace_is_named_where_git_refuses_it() {
    let f = fixture().await;
    run(&f.repo, &["branch", "feature"]).await;
    let ws = f.core.create_workspace_from(&f.r.id, Some("feature"), None).await.unwrap();
    f.ready(&ws.id).await;
    f.core.rename_workspace(&ws.id, "Login page").unwrap();
    f.core.archive_workspace(&ws.id).await.unwrap();
    let error = f.core.create_workspace_from(&f.r.id, Some("feature"), None).await.unwrap_err().to_string();
    assert_eq!(error, "`feature` is checked out in the archived workspace Login page. Restore that workspace to go on there.");
    // A new workspace takes neither its name nor its folder.
    let other = f.workspace().await;
    assert!(other.name != ws.name && other.path != ws.path);

    // One from an older version whose branch such a workspace has now.
    let old = f.workspace().await;
    archive_the_old_way(&f, &old).await;
    let again = f.core.create_workspace_from(&f.r.id, Some(&old.branch), None).await.unwrap();
    f.ready(&again.id).await;
    // Without a title of its own, it is called what the lists call it: like its chat.
    let chat = f.core.create_session(&again.id, "claude", None, None).unwrap();
    f.core.archive_workspace(&again.id).await.unwrap();
    f.core.store.set_session_title(&chat.id, "Fix the invoices").unwrap();
    let error = f.core.restore_workspace(&old.id).await.unwrap_err().to_string();
    assert!(error.contains("is checked out in the archived workspace Fix the invoices."), "{error}");
    assert_eq!(f.status(&old.id), "archived");
}
