//! Suneiro core: repos, git worktree workspaces, ACP agent sessions, terminals
//! and GitHub integration. Deliberately free of any UI framework so it can back
//! the desktop app, a CLI or a headless daemon.

pub mod accounts;
pub mod acp;
pub mod agent;
pub mod archive;
pub mod attachments;
pub mod catalog;
pub mod computer_use;
pub mod cloud;
mod backend;

pub mod capabilities;
pub mod conductor;
pub mod opencode;
mod codex;

pub mod delegation;
pub mod delegation_bridge;

pub mod env;
pub mod events;
mod handoff;
pub mod mcp;
pub mod mobile;
pub mod forge;
mod hidden;
pub mod git;
pub mod pty;
pub mod recent;
pub mod root;
pub mod setup;
pub mod storage;
pub mod store;
pub mod supervision;
pub mod title;
pub mod usage;
pub mod workspace;
pub mod verification;
pub mod review;

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;

use anyhow::{anyhow, bail, Result};
use serde_json::Value;
use tokio::io::AsyncReadExt;

pub use agent::{builtin_agents, AgentDef, Agents, TakenBack};
pub use events::{Event, Sink};
pub use store::{Repo, Session, Store, Workspace};

use crate::env::{tokio_command, user_shell};
use crate::setup::Settings;
use crate::store::now;
use crate::workspace::{load_file_config, merge_config, pick_name, script_env, RepoConfig};

/// The stash in which older versions kept a workspace's uncommitted work while it was archived.
fn archive_marker(workspace_id: &str) -> String {
    format!("runner-archive:{workspace_id}")
}

/// In git's own folder for a worktree: the ID of the workspace that was archived with its folder in place.
const ARCHIVED_FOLDER: &str = "suneiro-archived";

/// What came of archiving a workspace.
#[derive(Debug, Default, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Archived {
    /// The project's archive script failed, with the last thing it said. The workspace is archived anyway.
    pub script_failed: Option<String>,
    /// When it is deleted for good: a cloud chat by Suneiro Cloud, as it said itself, and a workspace of this Mac by Suneiro.
    pub delete_at: Option<i64>,
    /// Why a workspace of this Mac isn't deleted (`archive::Keep`).
    pub kept: Option<String>,
}

/// Work in progress that a restart would interrupt (e.g. to install an update).
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, serde::Serialize)]
pub struct Activity {
    /// Chats in the middle of a turn (including ones waiting for an answer).
    pub agents: usize,
    /// Workspaces with a running agent, or being set up or archived.
    pub workspaces: usize,
}

impl Activity {
    pub fn is_idle(&self) -> bool {
        self.agents == 0 && self.workspaces == 0
    }
}

/// Marks a workspace busy (setup or archive script, worktree changes) until dropped.
struct WorkspaceJob {
    jobs: Arc<parking_lot::Mutex<std::collections::HashMap<String, usize>>>,
    workspace_id: String,
}

impl WorkspaceJob {
    fn start(jobs: &Arc<parking_lot::Mutex<std::collections::HashMap<String, usize>>>, workspace_id: &str) -> Self {
        *jobs.lock().entry(workspace_id.to_string()).or_default() += 1;
        Self {
            jobs: jobs.clone(),
            workspace_id: workspace_id.to_string(),
        }
    }
}

impl Drop for WorkspaceJob {
    fn drop(&mut self) {
        let mut jobs = self.jobs.lock();
        if let Some(n) = jobs.get_mut(&self.workspace_id) {
            *n -= 1;
            if *n == 0 {
                jobs.remove(&self.workspace_id);
            }
        }
    }
}

/// Persists transcript events, then forwards everything to the UI sink.
#[derive(Clone)]
pub struct Emitter {
    store: Arc<Store>,
    sink: Sink,
}

impl Emitter {
    pub fn emit(&self, event: Event) {
        let changes = self.store.observe_supervision(&event).unwrap_or_else(|e| {
            log::error!("supervision persistence: {e:#}");
            Vec::new()
        });
        if let Some(session_id) = event.persist_key() {
            if let Ok(v) = serde_json::to_value(&event) {
                self.store.append_event(session_id, v);
            }
        }
        root::observe(&self.store, &event);
        mobile::observe(&self.store, &event);
        (self.sink)(event);
        for change in changes {
            mobile::observe(&self.store, &change);
            (self.sink)(change);
        }
    }
}

pub struct Core {
    pub store: Arc<Store>,
    data_dir: PathBuf,
    pub agents: Arc<Agents>,
    pub terminals: pty::Terminals,
    pub cloud: Arc<cloud::Cloud>,
    pub accounts: Arc<accounts::Accounts>,
    pub mcp: Arc<mcp::Mcp>,
    emitter: Emitter,
    /// Last PR info sent per workspace, to only emit changes.
    prs: parking_lot::Mutex<std::collections::HashMap<String, Value>>,
    /// How often GitHub refused each repo. Held while `prs` changes and the UI is told, so both happen in one order.
    pr_refusals: parking_lot::Mutex<std::collections::HashMap<String, u64>>,
    pr_refresh: tokio::sync::Notify,
    /// When each repo's base branch was last fetched, to fetch at most once a minute.
    fetched: parking_lot::Mutex<std::collections::HashMap<String, std::time::Instant>>,
    /// Workspaces with a setup/archive in progress (count per workspace).
    jobs: Arc<parking_lot::Mutex<std::collections::HashMap<String, usize>>>,
    pub delegation: Arc<delegation::Delegation>,
    #[cfg(unix)]
    pub chrome: Arc<computer_use::bridge::Chrome>,
    verification: verification::Runner,
    /// The archive's clean-up may delete outside of the data folder (`storage::RELEASE`).
    deletes_anywhere: std::sync::atomic::AtomicBool,
}

impl Core {
    pub fn new(data_dir: &Path, sink: Sink) -> Result<Arc<Self>> {
        let store = Arc::new(Store::open(&storage::database_path(data_dir))?);

        store.recover_inbox()?;
        let accounts = Arc::new(accounts::Accounts::new(store.clone(), data_dir));
        let sink = accounts.watch(sink);
        let emitter = Emitter {
            store: store.clone(),
            sink,
        };
        let delegation = Arc::new(delegation::Delegation::open(&storage::database_path(data_dir))?);
        let agents = Arc::new(Agents::new(store.clone(), emitter.clone()));
        let cloud = cloud::Cloud::new(store.clone(), emitter.clone(), agents.admissions.clone())?;
        let attachment_root = if data_dir.is_absolute() { data_dir.join("attachments") } else { std::env::current_dir()?.join(data_dir).join("attachments") };
        cloud.configure_attachments(attachment_root)?;
        std::thread::spawn(|| {
            env::login_env();
        });
        let core = Arc::new(Self {
            #[cfg(unix)]
            chrome: computer_use::bridge::Chrome::new(emitter.clone()),
            mcp: Arc::new(mcp::Mcp::new(store.clone())),
            store,
            data_dir: data_dir.to_path_buf(),
            agents,
            terminals: Default::default(),
            cloud,
            accounts,
            emitter,
            prs: Default::default(),
            pr_refusals: Default::default(),
            pr_refresh: tokio::sync::Notify::new(),
            fetched: Default::default(),
            jobs: Default::default(),
            delegation,
            verification: Default::default(),
            deletes_anywhere: storage::RELEASE.into(),
        });
        core.agents.attach_core(Arc::downgrade(&core));
        core.reconcile_delegation_reports()?;
        mobile::spawn(&core)?;
        Ok(core)
    }

    /// What a restart would interrupt right now.
    pub fn activity(&self) -> Activity {
        let mut workspaces: std::collections::HashSet<String> = self.jobs.lock().keys().cloned().collect();
        let running = self.agents.running_workspaces();
        let agents = running.len();
        workspaces.extend(running);
        Activity {
            agents,
            workspaces: workspaces.len(),
        }
    }

    pub fn shutdown(&self) {
        self.cloud.detach();
        self.verification.cancel_all();
        #[cfg(unix)]
        self.chrome.turn_off(None);
        self.agents.shutdown();
        self.terminals.kill_all();
    }

    // ---- settings ----

    pub fn settings(&self) -> Settings {
        self.store
            .setting("settings")
            .ok()
            .flatten()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }

    pub fn save_settings(&self, settings: &Settings) -> Result<()> {
        anyhow::ensure!(
            (1..=8).contains(&settings.max_tab_depth),
            "maximum tab depth must be between 1 and 8"
        );
        self.store.set_setting("settings", &serde_json::to_string(settings)?)
    }

    // ---- repos ----

    pub async fn add_repo(&self, path: &str) -> Result<Repo> {
        let root = git::repo_root(Path::new(path))
            .await
            .map_err(|_| anyhow!("{path} is not a git repository"))?;
        if let Some(existing) = self.store.repo_by_path(&root)? {
            return Ok(existing);
        }
        let repo = Repo {
            id: uuid::Uuid::new_v4().to_string(),
            name: Path::new(&root)
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_default(),
            default_branch: git::default_branch(Path::new(&root)).await,
            path: root,
        };
        self.store.add_repo(&repo)?;
        Ok(repo)
    }

    /// Branches to start a workspace from.
    pub async fn branches(&self, repo_id: &str) -> Result<Vec<git::Branch>> {
        let repo = self.store.repo(repo_id)?;
        git::branches(Path::new(&repo.path)).await
    }

    /// The same once origin was asked which branches it has now.
    pub async fn fetched_branches(&self, repo_id: &str) -> Result<Vec<git::Branch>> {
        let repo = self.store.repo(repo_id)?;
        let path = Path::new(&repo.path);
        if git::git(path, &["remote"]).await?.lines().any(|name| name == "origin") {
            let fetch = git::git(path, &["fetch", "-q", "origin"]);
            tokio::time::timeout(std::time::Duration::from_secs(60), fetch).await.map_err(|_| anyhow!("origin didn't answer"))??;
        }
        git::branches(path).await
    }

    /// Open pull requests to start a workspace from.
    pub async fn open_prs(&self, repo_id: &str) -> Result<Vec<Value>> {
        let repo = self.store.repo(repo_id)?;
        forge::open_prs(Path::new(&repo.path)).await
    }

    /// Repositories the user recently used with coding agents, not yet added.
    pub async fn recent_projects(&self, limit: usize) -> Result<Vec<recent::RecentProject>> {
        let added: Vec<String> = self.store.repos()?.into_iter().map(|r| r.path).collect();
        Ok(tokio::task::spawn_blocking(move || recent::recent_projects(&added, limit)).await?)
    }

    /// Clone `owner/repo` (or a URL) with `gh` into ~/projects (or ~) and add it.
    pub async fn clone_repo(&self, spec: &str) -> Result<Repo> {
        let source = forge::CloneSource::parse(spec).await?;
        let home = dirs::home_dir().ok_or_else(|| anyhow!("no home directory"))?;
        let parent = if home.join("projects").is_dir() {
            home.join("projects")
        } else {
            home
        };
        let dest = source.clone_into(&parent).await?;
        self.add_repo(&dest.to_string_lossy()).await
    }

    // ---- workspaces ----

    pub async fn create_workspace(self: &Arc<Self>, repo_id: &str) -> Result<Workspace> {
        self.new_workspace(repo_id, None).await
    }

    /// Start a workspace on an existing branch (local or only on origin) or
    /// on a pull request's branch.
    pub async fn create_workspace_from(
        self: &Arc<Self>,
        repo_id: &str,
        branch: Option<&str>,
        pr: Option<u64>,
    ) -> Result<Workspace> {
        let repo = self.store.repo(repo_id)?;
        let repo_path = PathBuf::from(&repo.path);
        let (branch, base, title) = match (branch, pr) {
            (_, Some(n)) => {
                let head = forge::pr_head(&repo_path, n).await?;
                let base = head["baseRefName"].as_str().unwrap_or(&repo.default_branch).to_string();
                let title = head["title"].as_str().unwrap_or_default().to_string();
                if head["isCrossRepository"].as_bool() == Some(true) {
                    // A fork's branch: fetch the PR head into a local branch.
                    let local = format!("pr-{n}");
                    // Fast-forwards an existing pr-<n> to the PR's latest head.
                    let fetched = git::git(
                        &repo_path,
                        &["fetch", "-q", "origin", &format!("pull/{n}/head:{local}")],
                    )
                    .await;
                    if !git::branch_exists(&repo_path, &local).await {
                        fetched?;
                    }
                    (local, base, title)
                } else {
                    let b = head["headRefName"]
                        .as_str()
                        .ok_or_else(|| anyhow!("PR #{n} has no branch"))?;
                    (b.to_string(), base, title)
                }
            }
            (Some(b), None) => (b.trim().to_string(), repo.default_branch.clone(), String::new()),
            (None, None) => bail!("choose a branch or pull request"),
        };
        if let Some(open) = self
            .store
            .workspaces()?
            .iter()
            // A cloud task has no checkout here.
            .find(|w| w.repo_id == repo.id && w.branch == branch && !w.is_cloud())
        {
            bail!(
                "`{branch}` is already open in workspace {}",
                if open.title.is_empty() { &open.name } else { &open.title }
            );
        }
        if let Some(at) = git::checked_out_at(&repo_path, &branch).await {
            bail!("{}", self.checked_out(&branch, &at));
        }
        self.new_workspace(repo_id, Some((branch, base, title))).await
    }

    /// Why git refuses `branch`, which is checked out at `at`. The folder of an archived workspace stays, and with it its branch.
    fn checked_out(&self, branch: &str, at: &str) -> String {
        let real = |path: &str| std::fs::canonicalize(path).unwrap_or_else(|_| path.into());
        let archived = self.store.all_workspaces().unwrap_or_default().into_iter().find(|w| w.status == "archived" && !w.is_cloud() && real(&w.path) == real(at));
        match archived {
            Some(ws) => {
                // What the lists call it.
                let chat = self.store.sessions(&ws.id).unwrap_or_default().into_iter().map(|s| s.title).find(|t| !t.is_empty());
                let name = Some(ws.title).filter(|t| !t.is_empty()).or(chat).unwrap_or(ws.name);
                format!("`{branch}` is checked out in the archived workspace {name}. Restore that workspace to go on there.")
            }
            None => format!("`{branch}` is checked out at {at}; switch that checkout to another branch first"),
        }
    }

    /// New workspace on a fresh branch, or on `existing` (branch, base, title).
    async fn new_workspace(self: &Arc<Self>, repo_id: &str, existing: Option<(String, String, String)>) -> Result<Workspace> {
        self.new_workspace_at(repo_id, existing, None).await
    }
    async fn new_workspace_at(
        self: &Arc<Self>,
        repo_id: &str,
        existing: Option<(String, String, String)>,
        start_ref: Option<String>,

    ) -> Result<Workspace> {
        let repo = self.store.repo(repo_id)?;
        let repo_path = PathBuf::from(&repo.path);
        let settings = self.settings();
        let root = PathBuf::from(&settings.workspaces_root).join(&repo.name);
        let prefix = settings.branch_prefix.trim();
        let taken = self.store.workspace_names(repo_id)?;
        let mut name = pick_name(&taken, now() as u64);
        let mut n = 2;

        while git::git(
            &repo_path,
            &["rev-parse", "--verify", "--quiet", &format!("{prefix}{name}")],
        )
        .await
        .is_ok()

            || root.join(&name).exists()
        {
            name = format!("{}-{n}", pick_name(&taken, now() as u64));
            n += 1;
        }
        let path = root.join(&name);
        let new_branch = existing.is_none();
        let (branch, base_branch, title) =
            existing.unwrap_or_else(|| (format!("{prefix}{name}"), repo.default_branch.clone(), String::new()));
        let ws = Workspace {
            id: uuid::Uuid::new_v4().to_string(),
            repo_id: repo.id.clone(),
            branch,
            name,
            base_branch,
            path: path.to_string_lossy().to_string(),
            status: "creating".into(),
            created_at: now(),
            title,
            archived_at: None,
            delete_at: None,
            unread: false,
        };
        self.store.add_workspace(&ws)?;

        // Fetching and checking out can take a while on big repos; return right
        // away and let the UI show progress via WorkspaceStatus events.
        self.spawn_worktree_setup_at(ws.clone(), repo, new_branch, start_ref);
        Ok(ws)
    }

    /// Create (or re-create) the worktree in the background, then run setup.
    fn spawn_worktree_setup(self: &Arc<Self>, ws: Workspace, repo: Repo, new_branch: bool) {
        self.spawn_worktree_setup_at(ws, repo, new_branch, None)
    }
    fn spawn_worktree_setup_at(self: &Arc<Self>, ws: Workspace, repo: Repo, new_branch: bool, start_ref: Option<String>) {
        let this = self.clone();
        let job = WorkspaceJob::start(&self.jobs, &ws.id);
        tokio::spawn(async move {
            let _job = job;
            let repo_path = PathBuf::from(&repo.path);
            let status = match this.prepare_worktree_at(&ws, &repo_path, new_branch, start_ref.as_deref()).await {
                Ok(Some(setup)) => {
                    this.set_status(&ws.id, "setting_up");
                    if this.run_script(&ws, &repo.path, &setup).await.is_ok() {
                        "ready"
                    } else {
                        "setup_failed"
                    }
                }
                Ok(None) => "ready",
                Err(e) => {

                    this.emitter.emit(Event::ScriptOutput {
                        workspace_id: ws.id.clone(),
                        data: format!("Failed to create worktree: {e:#}\n"),
                    });

                    "failed"
                }
            };
            this.set_status(&ws.id, status);
        });
    }

    /// Bring an archived workspace back, with its folder exactly as it is. One that has no folder any more
    /// (an older version archived it) is checked out from its branch again. Chat history is kept, so sessions can continue.
    pub async fn restore_workspace(self: &Arc<Self>, workspace_id: &str) -> Result<Workspace> {
        let mut ws = self.store.workspace(workspace_id)?;
        if ws.is_cloud() {
            self.cloud.restore(workspace_id).await?;
            return self.store.workspace(workspace_id);
        }
        let _held = self.hold_archive(workspace_id).await?;
        ws = self.store.workspace(workspace_id)?;
        if ws.status != "archived" {
            bail!("workspace is not archived");
        }
        let repo = self.store.repo(&ws.repo_id)?;
        if let Some(source) = self.store.import_source(&ws.id)? {
            if !Path::new(&ws.path).join(".git").exists() {
                bail!("the {source} worktree at {} is gone, so this workspace can't be restored", ws.path);
            }
            return self.show_again(ws);
        }
        let (repo_path, path) = (Path::new(&repo.path), Path::new(&ws.path));
        if path.symlink_metadata().is_ok() {
            // Only the folder that archiving left there, never another one in its place.
            let kept = git::worktree_dir(repo_path, path).await.and_then(|dir| std::fs::read_to_string(dir.join(ARCHIVED_FOLDER)).ok());
            if kept.as_deref() != Some(ws.id.as_str()) {
                bail!("{} already exists; move it away and try again", ws.path);
            }
            return self.show_again(ws);
        }
        if !git::branch_exists(repo_path, &ws.branch).await {
            bail!(
                "branch `{}` no longer exists, so this workspace can't be restored",
                ws.branch
            );
        }
        if let Some(at) = git::checked_out_at(repo_path, &ws.branch).await.filter(|at| Path::new(at).exists()) {
            bail!("{}", self.checked_out(&ws.branch, &at));
        }
        self.store.set_workspace_status(&ws.id, "creating")?;
        self.store.out_of_archive(&ws.id)?;
        ws.delete_at = None;
        ws.status = "creating".into();
        ws.archived_at = None;
        self.spawn_worktree_setup(ws.clone(), repo, false);
        Ok(ws)
    }

    /// The workspace's folder is still there: nothing is checked out and no script runs.
    fn show_again(&self, mut ws: Workspace) -> Result<Workspace> {
        self.store.out_of_archive(&ws.id)?;
        self.set_status(&ws.id, "ready");
        ws.status = "ready".into();
        ws.delete_at = None;
        ws.archived_at = None;
        Ok(ws)
    }

    fn set_status(&self, workspace_id: &str, status: &str) {
        let _ = self.store.set_workspace_status(workspace_id, status);
        self.emitter.emit(Event::WorkspaceStatus {
            workspace_id: workspace_id.into(),
            status: status.into(),
        });
    }

    /// GitHub refused the latest commits: the work goes on with what is on this Mac, and the setup log says so.
    fn say_stale(&self, ws: &Workspace, why: Option<anyhow::Error>) {
        if let Some(why) = why {
            let data = format!("Started from what this Mac last fetched, which may be out of date. {why}\n");
            self.emitter.emit(Event::ScriptOutput { workspace_id: ws.id.clone(), data });
        }
    }

    /// Create the worktree and copy configured files. Returns the setup script, if any.
    async fn prepare_worktree_at(
        &self,
        ws: &Workspace,
        repo_path: &Path,
        new_branch: bool,
        start_ref: Option<&str>,
    ) -> Result<Option<String>> {
        anyhow::ensure!(!ws.is_cloud(), "cloud checkouts must be provisioned by the cloud backend");
        let path = PathBuf::from(&ws.path);
        tokio::fs::create_dir_all(path.parent().unwrap()).await?;
        if new_branch {
            if let Some(start) = start_ref {
                git::git(repo_path, &["worktree", "add", "--no-track", "-b", &ws.branch, &path.to_string_lossy(), start]).await?;
            } else {
            let stale = git::create_worktree(repo_path, &path, &ws.branch, &ws.base_branch).await?;
            self.say_stale(ws, stale);
            }
        } else {
            let stale = git::ensure_local_branch(repo_path, &ws.branch).await?;
            self.say_stale(ws, stale);
            git::add_worktree(repo_path, &path, &ws.branch).await?;
            if let Some(stash) = git::stash_find(repo_path, &archive_marker(&ws.id)).await {
                if let Err(e) = git::stash_pop(&path, &stash).await {
                    self.emitter.emit(Event::ScriptOutput {
                        workspace_id: ws.id.clone(),
                        data: format!(
                            "Couldn't re-apply the changes saved when archiving ({e:#}). They're kept in `git stash` as {stash}.\n"
                        ),
                    });
                }
            }
        }
        // Without the record it is never deleted.
        if let Err(e) = self.store.record_made(ws, repo_path, new_branch).await {
            log::warn!("no record of {}: {e:#}", ws.path);
        }
        let config = self.config_for(&ws.repo_id, &path);
        for file in &config.copy {
            let (from, to) = (repo_path.join(file), path.join(file));
            if from.exists() && !to.exists() {
                if let Some(dir) = to.parent() {
                    let _ = tokio::fs::create_dir_all(dir).await;
                }
                let _ = tokio::fs::copy(&from, &to).await;
            }
        }
        Ok(config.scripts.setup)
    }

    /// Run a repo script inside the worktree, streaming output as `ScriptOutput`. The error is the last line it wrote.
    async fn run_script(&self, ws: &Workspace, repo_path: &str, script: &str) -> std::result::Result<(), String> {
        if ws.is_cloud() { return Err("not on this Mac".into()); }
        let emit = |data: String| {
            self.emitter.emit(Event::ScriptOutput {
                workspace_id: ws.id.clone(),
                data,
            })
        };
        emit(format!("$ {script}\n"));
        let child = tokio_command(&user_shell())
            .args(["-lc", script])
            .current_dir(&ws.path)
            .envs(script_env(repo_path, &ws.name, &ws.path, &ws.id))
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn();
        let mut child = match child {
            Ok(c) => c,
            Err(e) => {
                emit(format!("failed to start: {e}\n"));
                return Err(e.to_string());
            }
        };
        // The end of what it wrote, to say why it failed.
        let (mut out_tail, mut err_tail) = (Vec::new(), Vec::new());
        let said = |tail: &mut Vec<u8>, bytes: &[u8]| {
            tail.extend_from_slice(bytes);
            tail.drain(..tail.len().saturating_sub(2000));
            emit(String::from_utf8_lossy(bytes).into_owned());
        };
        let (mut out, mut err) = (child.stdout.take().unwrap(), child.stderr.take().unwrap());
        let (mut b1, mut b2) = (vec![0u8; 16384], vec![0u8; 16384]);
        let (mut out_done, mut err_done) = (false, false);
        while !(out_done && err_done) {
            tokio::select! {
                r = out.read(&mut b1), if !out_done => match r {
                    Ok(0) | Err(_) => out_done = true,
                    Ok(n) => said(&mut out_tail, &b1[..n]),
                },
                r = err.read(&mut b2), if !err_done => match r {
                    Ok(0) | Err(_) => err_done = true,
                    Ok(n) => said(&mut err_tail, &b2[..n]),
                },
            }
        }
        let ok = child.wait().await.map(|s| s.success()).unwrap_or(false);
        emit(if ok {
            "\n✓ done\n".into()
        } else {
            "\n✗ script failed\n".into()
        });
        if ok {
            return Ok(());
        }
        let last = |tail: &[u8]| String::from_utf8_lossy(tail).lines().rev().map(str::trim).find(|l| !l.is_empty()).map(|l| l.chars().take(300).collect::<String>());
        Err(last(&err_tail).or_else(|| last(&out_tail)).unwrap_or_else(|| "it said nothing".into()))
    }

    /// Hides a workspace. Everything in its folder stays where and as it is, also what git ignores or nobody
    /// committed. Its agents and terminals end, and the project's archive script runs.
    pub async fn archive_workspace(&self, workspace_id: &str) -> Result<Archived> {
        if self.store.workspace(workspace_id)?.is_cloud() {
            return Ok(Archived { delete_at: self.cloud.archive(workspace_id).await?, ..Default::default() });
        }
        let lock = self.agents.workspace_lock(workspace_id);
        let _guard = lock.try_lock().map_err(|_| anyhow!("workspace operation already running"))?;
        self.ensure_verification_idle(workspace_id)?;
        let ws = self.store.workspace(workspace_id)?;
        if ws.status == "archived" {
            return Ok(Archived::default());
        }
        let _job = WorkspaceJob::start(&self.jobs, &ws.id);
        let repo = self.store.repo(&ws.repo_id)?;
        let path = Path::new(&ws.path);
        // Imported worktrees belong to the tool they came from (e.g. Conductor): archiving never runs scripts there.
        let imported = self.store.import_source(&ws.id)?.is_some();
        // Restoring shows only the folder that has this, so it is there before anything ends.
        let own = path.exists() && !imported;
        if own {
            let dir = git::worktree_dir(Path::new(&repo.path), path)
                .await
                .ok_or_else(|| anyhow!("{} is no worktree of {} any more, so the workspace can't be archived", ws.path, repo.path))?;
            std::fs::write(dir.join(ARCHIVED_FOLDER), &ws.id)?;
        }
        for s in self.store.sessions(&ws.id)? {
            self.agents.close(&s.id);
        }
        self.terminals.kill_workspace(&ws.id);
        let mut done = Archived::default();
        if own {
            if let Some(script) = self.config_for(&ws.repo_id, path).scripts.archive {
                done.script_failed = self.run_script(&ws, &repo.path, &script).await.err();
            }
        }
        self.store.set_workspace_status(&ws.id, "archived")?;
        self.store.set_archived_at(&ws.id, Some(now()))?;
        // Archived is archived, also when nobody can say now whether it will be deleted: a later look does.
        match self.date_archived(&self.store.workspace(&ws.id)?).await {
            Ok((delete_at, kept)) => (done.delete_at, done.kept) = (delete_at, kept),
            Err(e) => log::warn!("archive: {}: {e:#}", ws.id),
        }
        Ok(done)
    }

    // ---- Conductor import ----

    /// Conductor worktrees on this machine, marking ones already imported.
    /// Read-only: see `conductor.rs`.
    pub async fn conductor_scan(&self) -> Result<conductor::Scan> {
        let Some(paths) = conductor::Paths::for_user() else { return Ok(conductor::Scan::default()) };
        self.conductor_scan_at(paths).await
    }

    pub async fn conductor_scan_at(&self, paths: conductor::Paths) -> Result<conductor::Scan> {
        let mut scan = tokio::task::spawn_blocking(move || conductor::scan(&paths)).await?;
        let imported = self.store.imported_workspaces(conductor::SOURCE)?;
        for w in &mut scan.workspaces {
            w.imported = match imported.get(&w.key) {
                Some(id) => Some(id.clone()),
                None => self.store.workspace_by_path(&w.path)?,
            };
        }
        Ok(scan)
    }

    /// Import the chosen Conductor worktrees (by `key` from `conductor_scan`)
    /// as Suneiro workspaces that point at the existing worktree. Already
    /// imported ones are skipped, so running it again doesn't duplicate.
    pub async fn conductor_import(&self, keys: &[String], history: bool) -> Result<conductor::ImportReport> {
        let paths = conductor::Paths::for_user().ok_or_else(|| anyhow!("no home directory"))?;
        self.conductor_import_at(paths, keys, history).await
    }

    pub async fn conductor_import_at(&self, paths: conductor::Paths, keys: &[String], history: bool) -> Result<conductor::ImportReport> {
        let scan = self.conductor_scan_at(paths.clone()).await?;
        let mut report = conductor::ImportReport::default();
        let settings = self.settings();
        for key in keys {
            let skip = |reason: String| conductor::Skipped { key: key.clone(), reason };
            let Some(cw) = scan.workspaces.iter().find(|w| &w.key == key) else {
                report.skipped.push(skip("not a Conductor worktree (anymore)".into()));
                continue;
            };
            if cw.imported.is_some() {
                report.skipped.push(skip("already in Suneiro".into()));
                continue;
            }
            let repo = match self.add_repo(&cw.repo_path).await {
                Ok(r) => r,
                Err(e) => {
                    report.skipped.push(skip(format!("{e:#}")));
                    continue;
                }
            };
            // Conductor's database scripts become the repo's app settings,
            // unless the repo already has scripts in Suneiro or a committed file.
            if let Some(scripts) = scan.repo_scripts.get(&cw.repo_path) {
                let mut config = self.repo_settings(&repo.id);
                let empty = config.scripts.setup.is_none() && config.scripts.run.is_none() && config.scripts.archive.is_none();
                if empty && load_file_config(Path::new(&repo.path)).is_none() {
                    config.scripts = scripts.clone();
                    self.save_repo_settings(&repo.id, &config)?;
                    if !report.scripts_for.contains(&repo.name) {
                        report.scripts_for.push(repo.name.clone());
                    }
                }
            }
            let ws = Workspace {
                id: uuid::Uuid::new_v4().to_string(),
                repo_id: repo.id.clone(),
                name: cw.name.clone(),
                branch: cw.branch.clone(),
                base_branch: cw.base_branch.clone().unwrap_or_else(|| repo.default_branch.clone()),
                path: cw.path.clone(),
                status: "ready".into(),
                created_at: cw.created_at.unwrap_or_else(now),
                // Always set, so the first prompt doesn't rename the branch.
                title: if cw.title.trim().is_empty() { cw.branch.clone() } else { cw.title.clone() },
                archived_at: None,
                delete_at: None,
                unread: false,
            };
            let mut chats: Vec<(Session, Vec<Value>)> = Vec::new();
            if let (true, Some(cid)) = (history && paths.db.is_file(), cw.conductor_id.clone()) {
                let (db, ws_id) = (paths.db.clone(), ws.id.clone());
                match tokio::task::spawn_blocking(move || conductor::load_chats(&db, &cid, &ws_id)).await? {
                    Ok(list) => chats.extend(list.into_iter().filter(|c| self.agents.def(&c.session.agent_id).is_ok()).map(|c| (c.session, c.events))),
                    Err(e) => log::warn!("conductor chats for {key}: {e:#}"),
                }
            }
            // A workspace always has a chat: a fresh one with the default model.
            let mut fresh = None;
            if chats.is_empty() {
                let first = settings.loadout.first();
                let session = Session {
                    id: uuid::Uuid::new_v4().to_string(),
                    workspace_id: ws.id.clone(),
                    agent_id: first.map(|l| l.agent.clone()).unwrap_or_else(|| settings.default_agent.clone()),
                    acp_session_id: None,
                    title: String::new(),
                    created_at: now(),
                    model: first.map(|l| l.model.clone()),
                    effort: first.and_then(|l| l.effort.clone()),
                    parent_session_id: None,
                };
                fresh = Some(session.clone());
                chats.push((session, Vec::new()));
            }
            if let Err(e) = self.store.import_workspace(&ws, conductor::SOURCE, key, &chats) {
                report.skipped.push(skip(format!("{e:#}")));
                continue;
            }
            for (s, _) in &chats {
                let (model, effort) = if fresh.as_ref().is_some_and(|f| f.id == s.id) { (s.model.clone(), s.effort.clone()) } else { (None, None) };
                let _ = self.agents.preset(&s.id, settings.plan_by_default, model, effort);
            }
            self.emitter.emit(Event::WorkspaceAdded { workspace: ws.clone() });
            report.imported.push(ws);
        }
        Ok(report)
    }

    /// User-chosen title; replaces any auto-generated one.
    pub fn rename_workspace(&self, workspace_id: &str, title: &str) -> Result<()> {
        let title = title.trim();
        self.store.set_workspace_title(workspace_id, title)?;
        self.emitter.emit(Event::WorkspaceTitle {
            workspace_id: workspace_id.into(),
            title: title.into(),
        });
        Ok(())
    }

    /// The effective config for a workspace (committed file + app settings).
    pub fn repo_config(&self, workspace_id: &str) -> Result<RepoConfig> {
        let ws = self.store.workspace(workspace_id)?;
        Ok(self.config_for(&ws.repo_id, Path::new(&ws.path)))
    }

    fn config_for(&self, repo_id: &str, checkout: &Path) -> RepoConfig {
        merge_config(load_file_config(checkout).map(|(_, c)| c), self.repo_settings(repo_id))
    }

    /// Scripts and files to copy set in the app for a repository.
    pub fn repo_settings(&self, repo_id: &str) -> RepoConfig {
        self.store
            .setting(&format!("repo_config:{repo_id}"))
            .ok()
            .flatten()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }

    pub fn save_repo_settings(&self, repo_id: &str, config: &RepoConfig) -> Result<()> {
        self.store
            .set_setting(&format!("repo_config:{repo_id}"), &serde_json::to_string(config)?)
    }

    /// The config file committed in the repository's main checkout, if any.
    pub fn repo_file_config(&self, repo_id: &str) -> Result<Option<(String, RepoConfig)>> {
        let repo = self.store.repo(repo_id)?;
        Ok(load_file_config(Path::new(&repo.path)).map(|(n, c)| (n.to_string(), c)))
    }

    // ---- sessions ----

    /// New chat. `model`/`effort` are applied once the agent starts; plan
    /// mode follows the user's default.
    pub fn create_session(
        &self,
        workspace_id: &str,
        agent_id: &str,
        model: Option<String>,
        effort: Option<String>,
    ) -> Result<Session> {
        self.create_linked_session(workspace_id, agent_id, model, effort, None)
    }

    pub fn create_child_session(
        &self,
        parent_session_id: &str,
        workspace_id: &str,
        agent_id: &str,
        model: Option<String>,
        effort: Option<String>,
    ) -> Result<Session> {
        self.create_linked_session(workspace_id, agent_id, model, effort, Some(parent_session_id.into()))
    }

    pub fn create_sibling_session(
        &self,
        sibling_session_id: &str,
        workspace_id: &str,
        agent_id: &str,
        model: Option<String>,
        effort: Option<String>,
    ) -> Result<Session> {
        let sibling = self.store.session(sibling_session_id)?;
        let source = self.store.workspace(&sibling.workspace_id)?;
        let target = self.store.workspace(workspace_id)?;
        anyhow::ensure!(
            source.repo_id == target.repo_id,
            "sibling chats must belong to the same repository"
        );
        self.create_linked_session(workspace_id, agent_id, model, effort, sibling.parent_session_id)
    }

    fn create_linked_session(
        &self,
        workspace_id: &str,
        agent_id: &str,
        model: Option<String>,
        effort: Option<String>,
        parent_session_id: Option<String>,
    ) -> Result<Session> {
        self.agents.def(agent_id)?;
        let cloud = self.store.workspace(workspace_id)?.is_cloud();
        anyhow::ensure!(
            !cloud || self.store.sessions(workspace_id)?.is_empty(),
            "each cloud task has one primary chat; create a related cloud task for another checkout"
        );
        let settings = self.settings();
        let session = Session {
            id: uuid::Uuid::new_v4().to_string(),
            workspace_id: workspace_id.into(),
            agent_id: agent_id.into(),
            acp_session_id: None,
            title: String::new(),
            created_at: now(),
            model: model.clone(),
            effort: effort.clone(),
            parent_session_id,
        };
        self.store.add_session_with_depth(&session, settings.max_tab_depth)?;
        self.emitter.emit(Event::SessionAdded {
            session: session.clone(),
        });
        if cloud {
            self.store.set_setting(&format!("cloud_plan:{}", session.id), if settings.plan_by_default { "true" } else { "false" })?;
            self.emitter.emit(Event::SessionMode { session_id: session.id.clone(), plan: settings.plan_by_default && cloud::can_plan(&session.agent_id) });
        } else {
            self.agents.preset(&session.id, settings.plan_by_default, model, effort)?;
            self.agents.warm_up(&session.id);
        }
        Ok(session)
    }

    pub fn detach_session(&self, session_id: &str) -> Result<Session> {
        self.store.detach_session(session_id)?;
        self.emitter.emit(Event::SessionHierarchyChanged {
            session_id: session_id.into(),
            parent_session_id: None,
        });
        self.store.session(session_id)
    }

    pub fn delete_session(&self, session_id: &str) -> Result<()> {
        let session = self.store.session(session_id)?;
        let children = self.store.delete_session(session_id)?;
        self.agents.close(session_id);
        for id in children {
            self.emitter.emit(Event::SessionHierarchyChanged {
                session_id: id,
                parent_session_id: None,
            });
        }
        self.emitter.emit(Event::SessionRemoved {
            session_id: session_id.into(),
            workspace_id: session.workspace_id.clone(),
        });
        if self.store.workspace(&session.workspace_id)?.is_cloud() {
            return Ok(());
        }
        // The chat's checkpoints go with it (in the background; it's only cleanup).
        // Refs are shared by the repo, so this works even when the workspace
        // is archived (no worktree).
        let repo = self
            .store
            .workspace(&session.workspace_id)
            .and_then(|w| self.store.repo(&w.repo_id));
        if let Ok(repo) = repo {
            let prefix = format!("refs/runner/checkpoints/{session_id}/");
            std::thread::spawn(move || {
                let git = |args: &[&str]| env::std_command("git").args(args).current_dir(&repo.path).output();
                if let Ok(out) = git(&["for-each-ref", "--format=%(refname)", &prefix]) {
                    for r in String::from_utf8_lossy(&out.stdout).lines().filter(|r| !r.is_empty()) {
                        let _ = git(&["update-ref", "-d", r]);
                    }
                }
            });
        }
        Ok(())
    }

    /// Put the workspace's files back to a checkpoint taken before one of
    /// the chat's messages. Returns a checkpoint of the current state, so
    /// the restore can be undone.
    pub async fn restore_checkpoint(&self, session_id: &str, commit: &str) -> Result<String> {
        let session = self.store.session(session_id)?;
        if self.store.workspace(&session.workspace_id)?.is_cloud() {
            bail!("cloud checkpoint restore requires an explicitly reviewed revision/content binding; no local process was started");
        }
        let (_, path) = self.ws_path(&session.workspace_id)?;
        let lock = self.agents.workspace_lock(&session.workspace_id);
        let _guard = lock.try_lock().map_err(|_| anyhow!("workspace operation already running"))?;
        self.ensure_verification_idle(&session.workspace_id)?;
        git::git(&path, &["cat-file", "-e", &format!("{commit}^{{commit}}")])
            .await
            .map_err(|_| anyhow!("this checkpoint no longer exists"))?;
        let undo = git::checkpoint(&path, &format!("refs/runner/checkpoints/{session_id}/{}", now())).await?;
        git::restore_checkpoint(&path, commit).await?;
        self.agents.add_note(
            &session.workspace_id,
            "The user restored this workspace's files (and git HEAD) to how they were before one of their earlier \
             messages. Changes made after that point are gone; re-read files instead of relying on what you saw before.",
        );
        self.emitter.emit(Event::CheckpointRestored {
            session_id: session_id.into(),
            commit: commit.into(),
            undo: Some(undo.clone()),
            ts: now(),
        });

        self.emitter.emit(Event::WorkspaceStatus {
            workspace_id: session.workspace_id,
            status: "dirty".into(),
        });

        Ok(undo)
    }

    // ---- attachments ----

    fn attachments_dir(&self) -> PathBuf {
        self.data_dir.join("attachments")
    }

    /// Store a pasted image (base64). Returns the path to attach to a prompt.
    pub fn save_attachment(&self, mime_type: &str, data: &str) -> Result<String> {
        attachments::save(&self.attachments_dir(), mime_type, data)
    }

    /// Attach an image file by copying it. Returns the copy's path.
    pub fn import_attachment(&self, path: &str) -> Result<String> {
        attachments::import(&self.attachments_dir(), path)
    }

    pub async fn attachment_data_url(&self, path: &str) -> Result<String> {
        if path.starts_with("phantom-attachment:") {
            return self.cloud.attachment_data(path).await;
        }
        attachments::data_url(&self.attachments_dir(), path)
    }

    // ---- usage & cost ----

    /// Usage since `since` (ms) with costs reported or estimated.
    pub fn usage(&self, since: i64) -> Result<Vec<usage::PricedUsage>> {
        Ok(self.store.usage_since(since)?.into_iter().map(usage::price).collect())
    }

    // ---- model catalog ----

    pub fn catalogs(&self) -> std::collections::HashMap<String, catalog::Catalog> {
        self.agents
            .defs()
            .into_iter()
            .filter_map(|d| catalog::load(&self.store, &d.id).map(|c| (d.id, c)))
            .collect()
    }

    /// Discover an agent's models by starting it briefly (no prompt is sent).
    pub async fn refresh_catalog(&self, agent_id: &str) -> Result<catalog::Catalog> {
        let def = self.agents.def(agent_id)?;
        let c = catalog::discover(&def).await?;
        catalog::save(&self.store, agent_id, &c);
        Ok(c)
    }

    // ---- pull requests ----

    /// Poll GitHub for the PRs of every active workspace: once a minute, or
    /// right away after `refresh_prs`. Must be called inside a tokio runtime.
    pub fn start_pr_poller(self: &Arc<Self>) {
        let this = self.clone();
        tokio::spawn(async move {
            loop {
                this.poll_prs().await;
                tokio::select! {
                    _ = this.pr_refresh.notified() => {}
                    _ = tokio::time::sleep(std::time::Duration::from_secs(60)) => {}
                }
            }
        });
    }

    pub fn refresh_prs(&self) {
        self.pr_refresh.notify_one();
    }

    /// Current PR info for all workspaces (for a UI that just (re)loaded).
    pub fn cached_prs(&self) -> std::collections::HashMap<String, Value> {
        self.prs.lock().clone()
    }

    /// Access to their repository ended: nothing that was read with it stays, nor what can be done with it. A poll that
    /// is still on its way is from before that, and its answer won't count.
    fn forget_prs(&self, repo_id: &str, workspaces: &[&Workspace]) {
        let mut refusals = self.pr_refusals.lock();
        *refusals.entry(repo_id.into()).or_default() += 1;
        for ws in workspaces {
            let known = self.prs.lock().remove(&ws.id).is_some();
            if known {
                self.emitter.emit(Event::WorkspacePr { workspace_id: ws.id.clone(), pr: Value::Null, refused: true });
            }
        }
    }

    pub async fn poll_prs(&self) {
        let Ok(workspaces) = self.store.workspaces() else {
            return;
        };
        let Ok(repos) = self.store.repos() else { return };
        for repo in repos {
            let mine: Vec<&Workspace> = workspaces.iter().filter(|w| w.repo_id == repo.id && !w.is_cloud()).collect();
            if mine.is_empty() {
                continue;
            }
            let before = self.pr_refusals.lock().get(&repo.id).copied().unwrap_or_default();
            let prs = match forge::list_prs(Path::new(&repo.path)).await {
                Ok(prs) => prs,
                Err(e) if forge::is_refused(&e) => {
                    self.forget_prs(&repo.id, &mine);
                    continue;
                }
                // Not a GitHub repo, or no connection.
                Err(_) => continue,
            };
            let refusals = self.pr_refusals.lock();
            if refusals.get(&repo.id).copied().unwrap_or_default() != before {
                continue;
            }
            for ws in mine {
                let pr = prs
                    .iter()
                    .find(|p| p["headRefName"] == ws.branch.as_str())
                    .cloned()
                    .unwrap_or(Value::Null);
                let changed = self.prs.lock().get(&ws.id) != Some(&pr);
                if changed {
                    self.prs.lock().insert(ws.id.clone(), pr.clone());
                    self.emitter.emit(Event::WorkspacePr {
                        workspace_id: ws.id.clone(),
                        pr,
                        refused: false,
                    });
                }
            }
        }
    }

    // ---- git / review ----

    fn ws_path(&self, workspace_id: &str) -> Result<(Workspace, PathBuf)> {
        let ws = self.store.workspace(workspace_id)?;
        anyhow::ensure!(!ws.is_cloud(), "this operation is not available for cloud tasks; no local process was started");
        // Its folder is still there, but nothing works in it until it is restored.
        anyhow::ensure!(ws.status != "archived", "this workspace is archived; restore it first");
        let path = PathBuf::from(&ws.path);
        Ok((ws, path))
    }

    pub async fn changed_files(&self, workspace_id: &str) -> Result<Vec<git::ChangedFile>> {
        if self.store.workspace(workspace_id)?.is_cloud() {
            return self.cloud.changes(workspace_id).await;
        }
        let (ws, path) = self.ws_path(workspace_id)?;
        git::changed_files(&path, &ws.base_branch).await
    }

    pub async fn list_files(&self, workspace_id: &str) -> Result<Vec<String>> {
        if self.store.workspace(workspace_id)?.is_cloud() {
            return self.cloud.list_files(workspace_id).await;
        }
        let (_, path) = self.ws_path(workspace_id)?;
        git::list_files(&path).await
    }

    pub async fn file_diff(&self, workspace_id: &str, file: &str) -> Result<String> {
        if self.store.workspace(workspace_id)?.is_cloud() {
            return self.cloud.file_diff(workspace_id, file).await;
        }
        let (ws, path) = self.ws_path(workspace_id)?;
        git::file_diff(&path, &ws.base_branch, file).await
    }

    pub async fn revert_file(&self, workspace_id: &str, file: &str) -> Result<()> {
        if self.store.workspace(workspace_id)?.is_cloud() {
            bail!("cloud revert requires an explicitly reviewed revision/content binding; no local process was started");
        }
        let lock = self.agents.workspace_lock(workspace_id);
        let _guard = lock.try_lock().map_err(|_| anyhow!("workspace operation already running"))?;
        self.ensure_verification_idle(workspace_id)?;
        let (ws, path) = self.ws_path(workspace_id)?;
        git::revert_file(&path, &ws.base_branch, file).await
    }

    pub async fn commit_all(&self, workspace_id: &str, message: &str) -> Result<()> {
        if self.store.workspace(workspace_id)?.is_cloud() {
            bail!("cloud commit requires an explicitly reviewed revision/content binding; no local process was started");
        }
        let lock = self.agents.workspace_lock(workspace_id);
        let _guard = lock.try_lock().map_err(|_| anyhow!("workspace operation already running"))?;
        self.ensure_verification_idle(workspace_id)?;
        let (_, path) = self.ws_path(workspace_id)?;
        if !git::has_uncommitted(&path).await? {
            bail!("nothing to commit");
        }
        git::commit_all(&path, message).await
    }

    /// Fetch the base branch, unless that happened recently (or `force`).
    async fn fetch_base(&self, ws: &Workspace, path: &Path, force: bool) -> Result<()> {
        let key = format!("{}\0{}", ws.repo_id, ws.base_branch);
        let fresh = self
            .fetched
            .lock()
            .get(&key)
            .is_some_and(|t| t.elapsed().as_secs() < 60);
        if fresh && !force {
            return Ok(());
        }
        let fetched = git::git(path, &["fetch", "-q", "origin", &ws.base_branch]).await;
        self.fetched.lock().insert(key, std::time::Instant::now());
        fetched.map(|_| ())
    }

    /// Ahead/behind the base branch, and any merge in progress.
    pub async fn sync_status(&self, workspace_id: &str) -> Result<git::SyncStatus> {
        let (ws, path) = self.ws_path(workspace_id)?;
        let _ = self.fetch_base(&ws, &path, false).await;
        git::sync_status(&path, &ws.base_branch).await
    }

    /// Merge the latest base branch in. Returns conflicted files, if any.
    pub async fn merge_base_branch(&self, workspace_id: &str) -> Result<Vec<String>> {
        let lock = self.agents.workspace_lock(workspace_id);
        let _guard = lock.try_lock().map_err(|_| anyhow!("workspace operation already running"))?;
        self.ensure_verification_idle(workspace_id)?;
        let (ws, path) = self.ws_path(workspace_id)?;
        // Merging an old base would look like being up to date. Without a connection or an origin the known one is merged.
        if let Some(refused) = self.fetch_base(&ws, &path, true).await.err().filter(forge::is_refused) {
            return Err(refused);
        }
        let result = git::merge_base_branch(&path, &ws.base_branch).await;
        self.emitter.emit(Event::WorkspaceStatus {
            workspace_id: ws.id,
            status: "dirty".into(),
        });
        result
    }

    pub async fn abort_merge(&self, workspace_id: &str) -> Result<()> {
        let lock = self.agents.workspace_lock(workspace_id);
        let _guard = lock.try_lock().map_err(|_| anyhow!("workspace operation already running"))?;
        self.ensure_verification_idle(workspace_id)?;
        let (ws, path) = self.ws_path(workspace_id)?;
        git::abort_merge(&path).await?;
        self.emitter.emit(Event::WorkspaceStatus {
            workspace_id: ws.id,
            status: "dirty".into(),
        });
        Ok(())
    }

    pub async fn pr_status(&self, workspace_id: &str) -> Result<Option<Value>> {
        let (ws, path) = self.ws_path(workspace_id)?;
        forge::pr_status(&path, &ws.branch).await
    }

    /// Why there are no pull requests to see for a workspace whose repository is on GitHub: gh is missing or signed
    /// out, or GitHub refuses. `None` for every other reason.
    pub async fn github_problem(&self, workspace_id: &str) -> Result<Option<String>> {
        let (ws, path) = self.ws_path(workspace_id)?;
        if !git::on_github(&path).await {
            return Ok(None);
        }
        let asked = tokio::time::timeout(forge::ANSWER, forge::pr_status(&path, &ws.branch)).await;
        Ok(asked.ok().and_then(Result::err).filter(forge::is_refused).map(|e| e.to_string()))
    }

    /// Commit pending changes (using the title as message), push, open a PR.
    pub async fn create_pr(&self, workspace_id: &str, title: &str, body: &str) -> Result<String> {
        let lock = self.agents.workspace_lock(workspace_id);
        let _guard = lock.try_lock().map_err(|_| anyhow!("workspace operation already running"))?;
        self.ensure_verification_idle(workspace_id)?;
        let (ws, path) = self.ws_path(workspace_id)?;
        if git::has_uncommitted(&path).await? {
            git::commit_all(&path, title).await?;
        }
        git::push(&path, &ws.branch).await?;
        let url = forge::create_pr(&path, &ws.base_branch, title, body).await?;
        self.refresh_prs();
        Ok(url)
    }

    /// Commit pending changes with a written message (falling back to the
    /// workspace title), then push.
    pub async fn commit_and_push(&self, workspace_id: &str) -> Result<()> {
        let lock = self.agents.workspace_lock(workspace_id);
        let _guard = lock.try_lock().map_err(|_| anyhow!("workspace operation already running"))?;
        self.ensure_verification_idle(workspace_id)?;
        let (ws, path) = self.ws_path(workspace_id)?;
        if git::has_uncommitted(&path).await? {
            let summary = git::uncommitted_summary(&path).await?;
            let message = match title::commit_message(&summary).await {
                Some(m) => m,
                None if !ws.title.is_empty() => ws.title.clone(),
                None => "Update".into(),
            };
            git::commit_all(&path, &message).await?;
        }
        self.push(workspace_id).await
    }

    /// A PR title and description for the workspace's changes, written by
    /// Claude Haiku with the user's login.
    pub async fn draft_pr(&self, workspace_id: &str) -> Result<(String, String)> {
        let (ws, path) = self.ws_path(workspace_id)?;
        let mut summary = git::branch_summary(&path, &ws.base_branch).await?;
        if git::has_uncommitted(&path).await? {
            summary = format!(
                "{summary}\n\nNot committed yet:\n{}",
                git::uncommitted_summary(&path).await?
            );
        }

        title::pr_text(&summary).await.ok_or_else(|| {
            anyhow!("couldn't write a description (this uses Claude Code; is it installed and signed in?)")
        })

    }

    pub async fn push(&self, workspace_id: &str) -> Result<()> {
        let (ws, path) = self.ws_path(workspace_id)?;
        git::push(&path, &ws.branch).await?;
        self.refresh_prs();
        Ok(())
    }

    /// The pull request, or `{"refused": why}` when GitHub doesn't let this account see it any more; then what is known
    /// of the repository's pull requests goes at once. An error, such as a lost connection, changes nothing.
    pub async fn pr_details(&self, workspace_id: &str) -> Result<Value> {
        let (ws, path) = self.ws_path(workspace_id)?;
        match forge::pr_details(&path, &ws.branch).await {
            Err(e) if forge::is_refused(&e) => {
                let all = self.store.workspaces()?;
                self.forget_prs(&ws.repo_id, &all.iter().filter(|w| w.repo_id == ws.repo_id && !w.is_cloud()).collect::<Vec<_>>());
                Ok(serde_json::json!({ "refused": e.to_string() }))
            }
            details => details,
        }
    }

    pub async fn merge_pr(&self, workspace_id: &str) -> Result<()> {
        let (ws, path) = self.ws_path(workspace_id)?;
        forge::merge_pr(&path, &ws.branch).await?;
        self.refresh_prs();
        Ok(())
    }

    // ---- terminals ----

    #[allow(clippy::too_many_arguments)]
    pub fn open_terminal(
        &self,
        workspace_id: &str,
        terminal_id: &str,
        cols: u16,
        rows: u16,
        command: Option<&str>,
        on_output: impl Fn(Vec<u8>) + Send + 'static,
        on_exit: impl FnOnce() + Send + 'static,
    ) -> Result<()> {
        let (ws, path) = self.ws_path(workspace_id)?;
        let root = self.store.repo(&ws.repo_id).map(|r| r.path).unwrap_or_default();
        let env = script_env(&root, &ws.name, &ws.path, &ws.id);
        self.terminals
            .spawn(terminal_id, &path, cols, rows, command, &env, on_output, on_exit)
    }

    /// Terminal outside any workspace (used for agent install/login flows).
    pub fn open_home_terminal(
        &self,
        terminal_id: &str,
        cols: u16,
        rows: u16,
        command: &str,
        on_output: impl Fn(Vec<u8>) + Send + 'static,
        on_exit: impl FnOnce() + Send + 'static,
    ) -> Result<()> {
        let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("/"));
        self.terminals
            .spawn(terminal_id, &home, cols, rows, Some(command), &[], on_output, on_exit)
    }
}
