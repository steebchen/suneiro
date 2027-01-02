//! The archive of this Mac: thirty days after archiving, Suneiro deletes a workspace that it made itself.
//!
//! It is all or nothing. The folder, the branch and the chats with their checkpoints and images go together, and only
//! when nothing in them would be lost: every commit is in the default branch as the remote has it at that moment, or is
//! exactly what GitHub merged with the branch's pull request (`merged_on_github`), and nothing is uncommitted. Whatever
//! isn't certain keeps everything (`Keep`), and the archive says why.
//!
//! What Suneiro made is known from a record written when it made it (`workspace_made`, and `MADE` in git's own folder
//! for the worktree), never from a path or a name. A date is noticed first and acted on a day later at the earliest
//! (`due_since`), so neither a wrong clock nor the first start after a long time deletes anything at once.
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{anyhow, bail, ensure, Context, Result};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

use crate::store::now;
use crate::{forge, git, Core, Event, Repo, Store, Workspace, WorkspaceJob, ARCHIVED_FOLDER};

/// After how many days an archived workspace that Suneiro made is deleted.
pub const DAYS: i64 = 30;
const HOUR: i64 = 3_600_000;
const DAY: i64 = 24 * HOUR;
/// How long the archive shows a date that came later, because there was unsafe work until then.
const LATE_NOTICE: i64 = 7 * DAY;
/// Each archived workspace is looked at about once a day.
const LOOK_AGAIN: i64 = 20 * HOUR;
/// After a longer time without a look, a date that has passed is noticed anew.
const LONG_AWAY: i64 = 14 * DAY;
const AT_ONCE: usize = 3;
/// How long archiving waits for the remote and GitHub, only to name the date at once. A later look asks again.
const ANSWER_AT_ARCHIVING: Duration = Duration::from_secs(12);
const FIRST_LOOK: Duration = Duration::from_secs(600);
/// In git's own folder for a worktree: the ID of the workspace that Suneiro made it for.
const MADE: &str = "suneiro-made";
const LAST_LOOK: &str = "archive_looked_at";

/// Said by Root where it archives workspaces of this Mac.
pub(crate) const RULE: &str = "Suneiro deletes a workspace that it made on this Mac 30 days after archiving: the folder with ignored files such as .env, its branch and its chats. One with work that wasn't merged into the main branch stays. The archive shows each date.";

/// Why a workspace isn't deleted. The sentences are in lib/archive.ts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Keep {
    /// It came from another tool.
    Imported,
    /// There is no record that Suneiro made it: it is older than the record.
    NoRecord,
    /// The project isn't where it was.
    NoProject,
    /// The project has no `origin` with its default branch, so nothing can be compared.
    NoRemote,
    /// What is at the path isn't the folder that Suneiro made.
    NotTheFolder,
    /// Something is uncommitted, or a merge or rebase isn't finished.
    Changes,
    /// A commit isn't in the default branch, and no pull request of the branch was merged.
    Commits,
    /// A pull request was merged, but it isn't certain that it had all of this work, or that it is in the default branch.
    NotAllMerged,
    /// GitHub didn't say whether a commit that isn't in the default branch was merged with a pull request.
    NoAnswer,
    Stash,
    /// Another repository, workspace or disk is inside the folder.
    Inside,
    /// It is locked with `git worktree lock`, or its branch is checked out somewhere else too.
    InUse,
}
impl Keep {
    fn code(self) -> String {
        serde_json::to_value(self).ok().and_then(|v| v.as_str().map(Into::into)).unwrap_or_default()
    }
}

/// What the archive shows about a workspace of this Mac besides its date.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Kept {
    pub workspace_id: String,
    /// Why it isn't deleted (`Keep`), if it isn't.
    pub kept: Option<String>,
    /// What its folder takes on the disk.
    pub bytes: Option<i64>,
}

/// The record of a worktree that Suneiro made.
#[derive(Debug, Clone)]
struct Made {
    path: String,
    /// Git's own folder for it, `<repository>/.git/worktrees/<name>`.
    git_dir: String,
    /// The branch, if Suneiro made that too.
    branch: Option<String>,
}

/// A deletion that has begun. Before the chats are gone it can only go back, after that only on.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Begun {
    path: PathBuf,
    aside: PathBuf,
    inode: u64,
    git_dir: PathBuf,
    /// The repository's `.git`.
    common: PathBuf,
    /// What git's folder says about where the worktree is.
    link: String,
    /// Branch and checkpoints, each with the commit it was looked at with.
    refs: Vec<(String, String)>,
    #[serde(default)]
    images: Vec<PathBuf>,
}

/// GitHub merged exactly this commit of exactly this branch, and the merge is in the default branch.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Merged {
    branch: String,
    commit: String,
}

/// What GitHub says about work that isn't in the default branch itself.
#[derive(Debug, PartialEq, Eq)]
enum Answer {
    Merged(Merged),
    Not(Keep),
    /// Nobody knows: signed out, offline, refused, or an answer that can't be read.
    Unknown,
}

/// What a look at a folder found.
#[derive(Debug)]
enum Look {
    Safe(Box<Begun>),
    Keep(Keep),
}

pub(crate) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS workspace_made (workspace_id TEXT PRIMARY KEY, path TEXT NOT NULL, git_dir TEXT NOT NULL, branch TEXT);
CREATE TABLE IF NOT EXISTS workspace_archive (workspace_id TEXT PRIMARY KEY, kept TEXT, bytes INTEGER, looked_at INTEGER, due_since INTEGER);
CREATE TABLE IF NOT EXISTS workspace_deletions (workspace_id TEXT PRIMARY KEY, chats_gone INTEGER NOT NULL DEFAULT 0, begun TEXT NOT NULL);";

#[derive(Debug, Default, Clone)]
struct Row {
    kept: Option<String>,
    looked_at: Option<i64>,
    due_since: Option<i64>,
}

impl Store {
    /// Suneiro made this worktree just now.
    pub(crate) async fn record_made(&self, ws: &Workspace, repo: &Path, new_branch: bool) -> Result<()> {
        let dir = git::worktree_dir(repo, Path::new(&ws.path)).await.context("no worktree there")?;
        std::fs::write(dir.join(MADE), &ws.id)?;
        self.conn.lock().execute(
            "INSERT OR REPLACE INTO workspace_made (workspace_id, path, git_dir, branch) VALUES (?1, ?2, ?3, ?4)",
            params![ws.id, ws.path, dir.to_string_lossy(), new_branch.then_some(&ws.branch)],
        )?;
        Ok(())
    }
    /// Suneiro renamed the branch that it made.
    pub(crate) fn made_branch_renamed(&self, workspace_id: &str, from: &str, to: &str) -> Result<()> {
        self.conn.lock().execute("UPDATE workspace_made SET branch = ?3 WHERE workspace_id = ?1 AND branch = ?2", params![workspace_id, from, to])?;
        Ok(())
    }
    fn made(&self, workspace_id: &str) -> Result<Option<Made>> {
        let row = |r: &rusqlite::Row| Ok(Made { path: r.get(0)?, git_dir: r.get(1)?, branch: r.get(2)? });
        Ok(self.conn.lock().query_row("SELECT path, git_dir, branch FROM workspace_made WHERE workspace_id = ?1", [workspace_id], row).optional()?)
    }
    fn archive_row(&self, workspace_id: &str) -> Result<Row> {
        let row = |r: &rusqlite::Row| Ok(Row { kept: r.get(0)?, looked_at: r.get(1)?, due_since: r.get(2)? });
        Ok(self.conn.lock().query_row("SELECT kept, looked_at, due_since FROM workspace_archive WHERE workspace_id = ?1", [workspace_id], row).optional()?.unwrap_or_default())
    }
    /// What a look found, for exactly this archiving. False when the workspace was restored in the meantime.
    fn set_archive_row(&self, ws: &Workspace, delete_at: Option<i64>, row: &Row, bytes: Option<i64>) -> Result<bool> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        if tx.execute(
            "UPDATE workspaces SET delete_at = ?3 WHERE id = ?1 AND status = 'archived' AND archived_at IS ?2",
            params![ws.id, ws.archived_at, delete_at],
        )? == 0
        {
            return Ok(false);
        }
        tx.execute(
            "INSERT INTO workspace_archive (workspace_id, kept, bytes, looked_at, due_since) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(workspace_id) DO UPDATE SET kept = excluded.kept, bytes = COALESCE(excluded.bytes, bytes), looked_at = excluded.looked_at, due_since = excluded.due_since",
            params![ws.id, row.kept, bytes, row.looked_at, row.due_since],
        )?;
        tx.commit()?;
        Ok(true)
    }
    /// A restored workspace has no date, and the next archiving counts anew.
    pub(crate) fn out_of_archive(&self, workspace_id: &str) -> Result<()> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        tx.execute("UPDATE workspaces SET archived_at = NULL, delete_at = NULL WHERE id = ?1", [workspace_id])?;
        tx.execute("DELETE FROM workspace_archive WHERE workspace_id = ?1", [workspace_id])?;
        tx.commit()?;
        Ok(())
    }
    pub(crate) fn kept(&self) -> Result<Vec<Kept>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare("SELECT a.workspace_id, a.kept, a.bytes FROM workspace_archive a JOIN workspaces w ON w.id = a.workspace_id WHERE w.status = 'archived'")?;
        let rows = stmt.query_map([], |r| Ok(Kept { workspace_id: r.get(0)?, kept: r.get(1)?, bytes: r.get(2)? }))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    fn begin_deletion(&self, workspace_id: &str, begun: &Begun) -> Result<()> {
        self.conn.lock().execute("INSERT INTO workspace_deletions (workspace_id, begun) VALUES (?1, ?2)", params![workspace_id, serde_json::to_string(begun)?])?;
        Ok(())
    }
    fn end_deletion(&self, workspace_id: &str) -> Result<()> {
        self.conn.lock().execute("DELETE FROM workspace_deletions WHERE workspace_id = ?1", [workspace_id])?;
        Ok(())
    }
    /// Deletions that have begun: workspace, whether its chats are gone, and what is meant.
    fn deletions(&self) -> Result<Vec<(String, bool, Begun)>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare("SELECT workspace_id, chats_gone, begun FROM workspace_deletions")?;
        let rows: Vec<(String, bool, String)> = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.collect::<rusqlite::Result<_>>()?;
        rows.into_iter().map(|(id, gone, begun)| Ok((id, gone, serde_json::from_str(&begun)?))).collect()
    }
    /// Removes the workspace and its chats, if it is still in the very archiving that was looked at. Returns the chats.
    fn forget_archived(&self, ws: &Workspace, begun: &Begun, attachments: &Path) -> Result<Vec<String>> {
        self.flush_events();
        let mut conn = self.conn.lock();
        conn.execute_batch("PRAGMA secure_delete=ON;")?;
        let result = (|| {
            let tx = conn.transaction()?;
            let same: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM workspaces WHERE id = ?1 AND path = ?2 AND status = 'archived' AND archived_at IS ?3 AND delete_at IS ?4 AND delete_at IS NOT NULL)",
                params![ws.id, ws.path, ws.archived_at, ws.delete_at],
                |r| r.get(0),
            )?;
            ensure!(same && !ws.is_cloud(), "the workspace isn't in this archive any more");
            let forgotten = crate::cloud::forget_chats(&tx, &ws.id)?;
            for table in ["workspace_made", "workspace_archive"] {
                tx.execute(&format!("DELETE FROM {table} WHERE workspace_id = ?1"), [&ws.id])?;
            }
            let mut begun = begun.clone();
            begun.images = forgotten.images.iter().map(|name| attachments.join(name)).collect();
            tx.execute("UPDATE workspace_deletions SET chats_gone = 1, begun = ?2 WHERE workspace_id = ?1", params![ws.id, serde_json::to_string(&begun)?])?;
            tx.commit()?;
            Ok(forgotten.sessions)
        })();
        let _ = conn.execute_batch("PRAGMA secure_delete=FAST; PRAGMA wal_checkpoint(TRUNCATE);");
        for chat in result.iter().flatten() {
            let _ = std::fs::remove_dir_all(self.handoff_dir(chat));
        }
        result
    }
}

// ---- git, with nothing in the user's settings that could hide a change ----

async fn ask_with(at: &Path, args: &[&str], envs: &[(&str, &str)]) -> Result<String> {
    let mut command = git::command();
    for name in ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"] {
        command.env_remove(name);
    }
    command
        .args(["-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false"])
        .args(args)
        .current_dir(at)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_NO_REPLACE_OBJECTS", "1")
        .envs(envs.iter().copied())
        .kill_on_drop(true);
    let out = command.output().await.context("failed to run git")?;
    if !out.status.success() {
        return Err(git::failed(&format!("git {}", args.join(" ")), &out.stderr));
    }
    Ok(String::from_utf8(out.stdout)?)
}
async fn ask(at: &Path, args: &[&str]) -> Result<String> {
    ask_with(at, args, &[]).await
}
async fn commit_of(at: &Path, name: &str) -> Option<String> {
    ask(at, &["rev-parse", "--verify", "--quiet", &format!("{name}^{{commit}}")]).await.ok().map(|out| out.trim().to_string())
}

/// The commit that the default branch has at the remote right now, with everything in it fetched.
async fn fresh_base(repo: &Path, branch: &str) -> Result<String> {
    let name = format!("refs/heads/{branch}");
    let fetch = async {
        let listed = ask(repo, &["ls-remote", "origin", &name]).await?;
        let commit = listed.lines().find_map(|line| line.split_once('\t').filter(|(_, found)| *found == name)).map(|(commit, _)| commit.to_string());
        let commit = commit.ok_or_else(|| anyhow!("origin has no {branch}"))?;
        ask(repo, &["fetch", "-q", "--no-tags", "--no-write-fetch-head", "origin", &name]).await?;
        commit_of(repo, &commit).await.ok_or_else(|| anyhow!("{branch} moved while it was fetched"))
    };
    tokio::time::timeout(Duration::from_secs(120), fetch).await.map_err(|_| anyhow!("origin didn't answer"))?
}

#[cfg(unix)]
fn inode(meta: &std::fs::Metadata) -> Option<u64> {
    Some(std::os::unix::fs::MetadataExt::ino(meta))
}
#[cfg(not(unix))]
fn inode(_: &std::fs::Metadata) -> Option<u64> {
    None
}

/// The merge commit, if `prs` (all pull requests of the branch) are one that merged exactly `commit` from exactly this
/// branch of `repo` into a branch of the same repository. Which branch that was, only its history can say.
fn merged_exactly(prs: &[serde_json::Value], repo: &str, branch: &str, commit: &str) -> std::result::Result<String, Keep> {
    let merged = |pr: &serde_json::Value| pr["merged_at"].is_string();
    let no = if prs.iter().any(merged) { Keep::NotAllMerged } else { Keep::Commits };
    // A name that was used twice says nothing for certain about either.
    let [pr] = prs else { return Err(no) };
    let here = |side: &str| pr[side]["repo"]["full_name"].as_str().is_some_and(|name| name.eq_ignore_ascii_case(repo));
    let same = merged(pr) && pr["state"] == "closed" && here("base") && here("head") && pr["head"]["ref"] == branch && pr["head"]["sha"] == commit;
    let merge = pr["merge_commit_sha"].as_str().filter(|sha| sha.len() >= 40 && sha.bytes().all(|b| b.is_ascii_hexdigit()));
    merge.filter(|_| same).map(Into::into).ok_or(no)
}

/// Whether anything inside the folder isn't its own: another repository or worktree, or another disk. And its size.
fn walk(top: &Path) -> std::io::Result<(bool, i64)> {
    #[cfg(unix)]
    use std::os::unix::fs::MetadataExt;
    #[cfg(unix)]
    let disk = std::fs::symlink_metadata(top)?.dev();
    let (mut foreign, mut bytes, mut dirs) = (false, 0, vec![top.to_path_buf()]);
    while let Some(dir) = dirs.pop() {
        if dir != top && dir.join("HEAD").is_file() && dir.join("objects").is_dir() && dir.join("refs").is_dir() {
            foreign = true;
        }
        for entry in std::fs::read_dir(&dir)? {
            let entry = entry?;
            // Of the entry itself: links are not followed.
            let meta = entry.metadata()?;
            foreign |= dir != top && entry.file_name() == ".git";
            #[cfg(unix)]
            {
                foreign |= meta.dev() != disk;
                bytes += meta.blocks() as i64 * 512;
            }
            #[cfg(not(unix))]
            {
                bytes += meta.len() as i64;
            }
            if meta.is_dir() {
                dirs.push(entry.path());
            }
        }
    }
    Ok((foreign, bytes))
}

/// Whether `at` holds nothing that would be lost with it. `at` is the worktree, in its place or moved aside.
/// `merged`: what GitHub has just confirmed. `thorough`: compares every file, instead of trusting what git remembers
/// about them.
async fn unsafe_work(ws: &Workspace, made: &Made, at: &Path, base: &str, merged: Option<&Merged>, thorough: bool) -> Result<Option<Keep>> {
    let git_dir = Path::new(&made.git_dir);
    const STATUS: [&str; 5] = ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none", "--no-renames"];
    if !ask(at, &STATUS).await?.is_empty() {
        return Ok(Some(Keep::Changes));
    }
    for name in ["MERGE_HEAD", "MERGE_AUTOSTASH", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-merge", "rebase-apply", "sequencer"] {
        if git_dir.join(name).symlink_metadata().is_ok() {
            return Ok(Some(Keep::Changes));
        }
    }
    if !ask(at, &["for-each-ref", "--format=%(refname)", "refs/worktree", "refs/bisect", "refs/rewritten"]).await?.is_empty() {
        return Ok(Some(Keep::Changes));
    }
    if thorough {
        // Files can be marked so that git doesn't look at them (`--assume-unchanged`): a new index has no marks.
        let index = std::env::temp_dir().join(format!("suneiro-index-{}", uuid::Uuid::new_v4()));
        let name = index.to_string_lossy();
        let own_index = [("GIT_INDEX_FILE", name.as_ref())];
        let status = match ask_with(at, &["read-tree", "HEAD"], &own_index).await {
            Ok(_) => ask_with(at, &STATUS, &own_index).await,
            Err(e) => Err(e),
        };
        let _ = std::fs::remove_file(&index);
        if !status?.is_empty() {
            return Ok(Some(Keep::Changes));
        }
    }
    let head = commit_of(at, "HEAD").await.ok_or_else(|| anyhow!("no commit is checked out"))?;
    let mut commits = vec![head];
    if let Some(branch) = &made.branch {
        commits.extend(commit_of(at, &format!("refs/heads/{branch}")).await);
    }
    let not_in_base = format!("^{base}");
    let mut args = vec!["rev-list", "--max-count=1"];
    args.extend(commits.iter().map(String::as_str));
    args.push(&not_in_base);
    let on = ask(at, &["branch", "--show-current"]).await?;
    if !ask(at, &args).await?.is_empty() {
        // Not one commit more or less than what was merged, on the branch it was merged from.
        let all_merged = merged.is_some_and(|m| on.trim() == m.branch && commits.iter().all(|commit| *commit == m.commit));
        if !all_merged {
            return Ok(Some(Keep::Commits));
        }
    }
    let marker = crate::archive_marker(&ws.id);
    for subject in ask(at, &["stash", "list", "--format=%gs"]).await?.lines() {
        let from = subject.strip_prefix("WIP on ").or_else(|| subject.strip_prefix("On ")).and_then(|rest| rest.split_once(':')).map(|(branch, _)| branch);
        // Also from the time before the branch got its name from the task.
        let own = from.is_some_and(|from| from == on.trim() || Some(from) == made.branch.as_deref() || from == ws.branch || from.rsplit('/').next() == Some(&ws.name));
        if own || subject.contains(&marker) {
            return Ok(Some(Keep::Stash));
        }
    }
    Ok(None)
}

/// Deletes branch and checkpoints together, each only if it still has the commit it was looked at with.
/// Dropped before `commit`, nothing has changed.
struct Refs {
    git: tokio::process::Child,
    input: tokio::process::ChildStdin,
    output: tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
}
impl Refs {
    async fn prepare(common: &Path, refs: &[(String, String)]) -> Result<Self> {
        let mut git = git::command()
            .args(["update-ref", "--stdin"])
            .current_dir(common)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let mut this = Self { input: git.stdin.take().unwrap(), output: BufReader::new(git.stdout.take().unwrap()).lines(), git };
        this.say("start", "start").await?;
        for (name, commit) in refs {
            this.input.write_all(format!("option no-deref\ndelete {name} {commit}\n").as_bytes()).await?;
        }
        this.say("prepare", "prepare").await?;
        Ok(this)
    }
    async fn say(&mut self, command: &str, answer: &str) -> Result<()> {
        self.input.write_all(format!("{command}\n").as_bytes()).await?;
        self.input.flush().await?;
        let line = tokio::time::timeout(Duration::from_secs(30), self.output.next_line()).await.map_err(|_| anyhow!("git didn't answer"))??;
        ensure!(line.as_deref() == Some(&format!("{answer}: ok")), "the branch or a checkpoint has changed");
        Ok(())
    }
    async fn commit(mut self) -> Result<()> {
        self.say("commit", "commit").await?;
        drop(self.input);
        self.git.wait().await?;
        Ok(())
    }
}

/// Removes a folder that was moved aside. Links are removed, never followed.
fn remove_tree(dir: &Path) -> std::io::Result<()> {
    match std::fs::remove_dir_all(dir) {
        #[cfg(unix)]
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
            // Some tools write folders that nobody may write to.
            use std::os::unix::fs::PermissionsExt;
            let mut dirs = vec![dir.to_path_buf()];
            while let Some(dir) = dirs.pop() {
                let mut mode = std::fs::symlink_metadata(&dir)?.permissions();
                mode.set_mode(mode.mode() | 0o700);
                std::fs::set_permissions(&dir, mode)?;
                for entry in std::fs::read_dir(&dir)?.flatten() {
                    if entry.file_type().is_ok_and(|t| t.is_dir()) {
                        dirs.push(entry.path());
                    }
                }
            }
            std::fs::remove_dir_all(dir)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        done => done,
    }
}

/// Held by one app at a time, also over two apps with the same data folder.
pub(crate) struct FileLock(std::fs::File);
impl Drop for FileLock {
    /// Closing isn't enough: a program that is being started right now has the file open too, for a moment.
    fn drop(&mut self) {
        let _ = self.0.unlock();
    }
}
impl FileLock {
    fn try_get(path: &Path) -> Result<Option<Self>> {
        let file = std::fs::File::options().create(true).truncate(false).write(true).open(path)?;
        match file.try_lock() {
            Ok(()) => Ok(Some(Self(file))),
            Err(std::fs::TryLockError::WouldBlock) => Ok(None),
            Err(std::fs::TryLockError::Error(e)) => Err(e.into()),
        }
    }
    async fn get(path: &Path) -> Result<Self> {
        for _ in 0..200 {
            if let Some(lock) = Self::try_get(path)? {
                return Ok(lock);
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        bail!("Suneiro is working on the archive. Try again in a moment.")
    }
}

impl Core {
    /// Looks through the archive of this Mac some minutes after the start and then every hour.
    /// Must be called inside a tokio runtime.
    pub fn start_archive(self: &Arc<Self>) {
        let this = Arc::downgrade(self);
        tokio::spawn(async move {
            tokio::time::sleep(FIRST_LOOK).await;
            while let Some(core) = this.upgrade() {
                if let Err(e) = core.look_through_archive(now()).await {
                    log::warn!("archive: {e:#}");
                }
                drop(core);
                tokio::time::sleep(Duration::from_secs(3600)).await;
            }
        });
    }

    /// Why archived workspaces of this Mac stay, and what they take on the disk.
    pub fn kept_in_archive(&self) -> Result<Vec<Kept>> {
        self.store.kept()
    }

    /// The folders of a repository's archived workspaces that are still on this Mac.
    pub fn archived_folders(&self, repo_id: &str) -> Result<Vec<String>> {
        let archived = self.store.all_workspaces()?.into_iter().filter(|w| w.repo_id == repo_id && w.status == "archived" && !w.is_cloud());
        Ok(archived.map(|w| w.path).filter(|path| Path::new(path).is_dir()).collect())
    }

    /// Right after archiving: the date, or why there is none. What the remote has now is asked before the date comes.
    pub(crate) async fn date_archived(&self, ws: &Workspace) -> Result<(Option<i64>, Option<String>)> {
        let (mut look, bytes) = self.look(ws, None, None).await?;
        if matches!(look, Look::Keep(Keep::Commits)) {
            let repo = self.store.repo(&ws.repo_id)?;
            let asked = async {
                let Some(base) = self.base_of(&repo).await? else { return Ok(None) };
                anyhow::Ok(match self.look(ws, Some(&base), None).await?.0 {
                    Look::Keep(Keep::Commits) => self.look_merged(ws, &repo, &base).await?.map(|(look, _)| look),
                    look => Some(look),
                })
            };
            let answer = tokio::time::timeout(ANSWER_AT_ARCHIVING, asked).await.unwrap_or(Ok(None)).unwrap_or_else(|e| {
                log::warn!("archive: {}: {e:#}", ws.id);
                None
            });
            look = match answer {
                Some(look) => look,
                None if self.github_repo(&repo).await.is_some() => Look::Keep(Keep::NoAnswer),
                None => look,
            };
        }
        let (delete_at, kept) = match look {
            Look::Safe(_) => (ws.archived_at.map(|at| at + DAYS * DAY), None),
            Look::Keep(why) => (None, Some(why.code())),
        };
        self.store.set_archive_row(ws, delete_at, &Row { kept: kept.clone(), ..Default::default() }, bytes)?;
        Ok((delete_at, kept))
    }

    /// Whether everything of an archived workspace could be deleted now. `fresh`: the default branch as the remote has
    /// it right now; without it, as it was when it was last fetched. `merged`: what GitHub has just confirmed.
    async fn look(&self, ws: &Workspace, fresh: Option<&str>, merged: Option<&Merged>) -> Result<(Look, Option<i64>)> {
        let keep = |why| Ok((Look::Keep(why), None));
        if ws.is_cloud() || self.store.import_source(&ws.id)?.is_some() {
            return keep(Keep::Imported);
        }
        let Some(made) = self.store.made(&ws.id)? else { return keep(Keep::NoRecord) };
        let repo = self.store.repo(&ws.repo_id)?;
        let (repo_path, path, git_dir) = (Path::new(&repo.path), Path::new(&ws.path), PathBuf::from(&made.git_dir));
        if !repo_path.is_dir() || git::repo_root(repo_path).await.is_err() {
            return keep(Keep::NoProject);
        }
        // The very folder: no link, linked to the record's place in this repository and from there, with both marks.
        let there = std::fs::symlink_metadata(path).ok().filter(|m| m.is_dir());
        let inode = there.as_ref().and_then(inode);
        let real = std::fs::canonicalize(path).ok();
        let (Some(inode), Some(real), Some(name)) = (inode, real, path.file_name()) else { return keep(Keep::NotTheFolder) };
        let mark = |name: &str| std::fs::read_to_string(git_dir.join(name)).unwrap_or_default();
        let link = mark("gitdir");
        let points_out = std::fs::symlink_metadata(path.join(".git")).is_ok_and(|m| m.is_file())
            && std::fs::read_to_string(path.join(".git")).ok().and_then(|text| std::fs::canonicalize(text.strip_prefix("gitdir: ")?.trim_end()).ok()).as_deref() == Some(&git_dir);
        let points_back = Path::new(link.trim_end()).parent().and_then(|p| std::fs::canonicalize(p).ok()).as_deref() == Some(&real);
        let ours = made.path == ws.path
            && real.file_name() == Some(name)
            && points_out
            && points_back
            && git_dir.parent().and_then(Path::file_name) == Some("worktrees".as_ref())
            && git::worktree_dir(repo_path, path).await.as_deref() == Some(&git_dir)
            && mark(MADE) == ws.id
            && mark(ARCHIVED_FOLDER) == ws.id;
        if !ours {
            return keep(Keep::NotTheFolder);
        }
        let common = git_dir.parent().and_then(Path::parent).context("no repository")?.to_path_buf();
        if git_dir.join("locked").symlink_metadata().is_ok() {
            return keep(Keep::InUse);
        }
        // Nothing of Suneiro's or of another workspace may be inside.
        let others = self.store.all_workspaces()?.into_iter().filter(|w| w.id != ws.id && !w.is_cloud()).map(|w| w.path);
        let repos = self.store.repos()?.into_iter().map(|r| r.path);
        let mut paths: Vec<PathBuf> = others.chain(repos).map(PathBuf::from).collect();
        paths.extend([self.data_dir.clone(), common.clone(), PathBuf::from(self.settings().workspaces_root)]);
        if paths.iter().any(|p| p.starts_with(path) || std::fs::canonicalize(p).is_ok_and(|p| p.starts_with(&real))) {
            return keep(Keep::Inside);
        }
        let top = path.to_path_buf();
        let (foreign, bytes) = tokio::task::spawn_blocking(move || walk(&top)).await??;
        let keep = |why| Ok((Look::Keep(why), Some(bytes)));
        if foreign {
            return keep(Keep::Inside);
        }
        let known = match fresh {
            Some(commit) => Some(commit.to_string()),
            None => commit_of(repo_path, &format!("refs/remotes/origin/{}", repo.default_branch)).await,
        };
        let Some(base) = known else { return keep(Keep::NoRemote) };
        if let Some(why) = unsafe_work(ws, &made, path, &base, merged, fresh.is_some()).await? {
            return keep(why);
        }
        let mut refs = Vec::new();
        if let Some(branch) = &made.branch {
            let name = format!("refs/heads/{branch}");
            if let Some(commit) = commit_of(&common, &name).await {
                let mut at = PathBuf::new();
                for line in ask(repo_path, &["worktree", "list", "--porcelain"]).await?.lines() {
                    if let Some(path) = line.strip_prefix("worktree ") {
                        at = path.into();
                    } else if line == format!("branch {name}") && std::fs::canonicalize(&at).ok().as_deref() != Some(&real) {
                        return keep(Keep::InUse);
                    }
                }
                ensure!(*branch != repo.default_branch, "the default branch is never deleted");
                refs.push((name, commit));
            }
        }
        for session in self.store.sessions(&ws.id)? {
            let list = ask(&common, &["for-each-ref", "--format=%(refname) %(objectname)", &format!("refs/runner/checkpoints/{}/", session.id)]).await?;
            refs.extend(list.lines().filter_map(|line| line.split_once(' ')).map(|(name, commit)| (name.to_string(), commit.to_string())));
        }
        let aside = path.with_file_name(format!(".suneiro-deleting-{}", ws.id));
        Ok((Look::Safe(Box::new(Begun { path: path.into(), aside, inode, git_dir, common, link, refs, images: vec![] })), Some(bytes)))
    }

    /// `owner/repo`, if `origin` is on github.com: the address that git itself uses for it.
    async fn github_repo(&self, repo: &Repo) -> Option<String> {
        forge::github_repo(ask(Path::new(&repo.path), &["remote", "get-url", "origin"]).await.ok()?.trim())
    }

    /// Whether GitHub, asked right now, merged exactly what is checked out here with the pull request of its branch.
    /// A squashed or rebased merge makes new commits, so git alone can't tell. `base`: the default branch, just fetched.
    async fn merged_on_github(&self, ws: &Workspace, repo: &Repo, base: &str) -> Result<Answer> {
        let (at, repo_path) = (Path::new(&ws.path), Path::new(&repo.path));
        let Some(name) = self.github_repo(repo).await else { return Ok(Answer::Not(Keep::Commits)) };
        let made = self.store.made(&ws.id)?.context("no record")?;
        let branch = ask(at, &["branch", "--show-current"]).await?.trim().to_string();
        // Without a branch, or on another one than Suneiro made, there is more than one place with work.
        if branch.is_empty() || made.branch.is_some_and(|made| made != branch) {
            return Ok(Answer::Not(Keep::Commits));
        }
        let commit = commit_of(at, "HEAD").await.context("no commit is checked out")?;
        let full = format!("refs/heads/{branch}");
        let asked = async {
            let prs = forge::prs_of_branch(repo_path, &name, &branch).await?;
            let there = tokio::time::timeout(forge::ANSWER, ask(repo_path, &["ls-remote", "origin", &full])).await.map_err(|_| anyhow!("origin didn't answer"))??;
            anyhow::Ok((prs, there))
        };
        let (prs, there) = match asked.await {
            Ok(answer) => answer,
            Err(e) => {
                log::warn!("archive: {}: {e:#}", ws.id);
                return Ok(Answer::Unknown);
            }
        };
        let merge = match merged_exactly(&prs, &name, &branch, &commit) {
            Ok(merge) => merge,
            Err(why) => return Ok(Answer::Not(why)),
        };
        // Pushed to after the merge. Mostly the branch is deleted there by then.
        let pushed_later = there.lines().filter_map(|line| line.split_once('\t')).any(|(at, name)| name == full && at != commit);
        // Merged into the default branch, or into one that is in it by now. Everything of `base` is here.
        let in_base = match commit_of(repo_path, &merge).await {
            Some(merge) => ask(repo_path, &["rev-list", "--max-count=1", &merge, &format!("^{base}")]).await?.is_empty(),
            None => false,
        };
        Ok(if pushed_later || !in_base { Answer::Not(Keep::NotAllMerged) } else { Answer::Merged(Merged { branch, commit }) })
    }
    /// The look at a workspace with commits that aren't in the default branch. `None` when GitHub doesn't answer.
    async fn look_merged(&self, ws: &Workspace, repo: &Repo, base: &str) -> Result<Option<(Look, Option<i64>)>> {
        Ok(match self.merged_on_github(ws, repo, base).await? {
            Answer::Merged(merged) => Some(self.look(ws, Some(base), Some(&merged)).await?),
            Answer::Not(why) => Some((Look::Keep(why), None)),
            Answer::Unknown => None,
        })
    }

    /// Another build than the released one may work on a copy of its database: what that names stays, unless it is in the build's own data folder.
    fn may_delete(&self, begun: &Begun) -> bool {
        let own = std::fs::canonicalize(&self.data_dir).ok();
        let inside = |p: &Path| own.as_ref().is_some_and(|own| std::fs::canonicalize(p).is_ok_and(|p| p.starts_with(own)));
        self.deletes_anywhere.load(std::sync::atomic::Ordering::SeqCst) || (begun.path.parent().is_some_and(inside) && inside(&begun.common))
    }

    /// One look through the archive of this Mac: takes up what a crash left half done, updates dates and reasons, and
    /// deletes a few of the workspaces whose date has passed. Returns the deleted ones.
    pub async fn look_through_archive(self: &Arc<Self>, now: i64) -> Result<Vec<String>> {
        let Some(_only) = FileLock::try_get(&self.data_dir.join("archive-look.lock"))? else { return Ok(vec![]) };
        for (id, chats_gone, begun) in self.store.deletions()?.into_iter().filter(|(_, _, begun)| self.may_delete(begun)) {
            let _changing = FileLock::get(&self.data_dir.join("archive.lock")).await?;
            if chats_gone {
                self.clean_up(&id, &begun).await;
            } else if let Err(e) = self.take_back(&id, &begun) {
                log::warn!("archive: {id}: {e:#}");
            }
        }
        let last: Option<i64> = self.store.setting(LAST_LOOK)?.and_then(|at| at.parse().ok());
        self.store.set_setting(LAST_LOOK, &now.to_string())?;
        // Also when the clock went back: whatever was noted is from the future then.
        let away = last.is_none_or(|last| !(0..=LONG_AWAY).contains(&(now - last)));

        let mut bases: HashMap<String, Option<String>> = HashMap::new();
        let mut deleted = Vec::new();
        for ws in self.store.all_workspaces()?.into_iter().filter(|w| w.status == "archived" && !w.is_cloud()) {
            if deleted.len() == AT_ONCE {
                break;
            }
            match self.look_at(&ws, now, away, &mut bases).await {
                Ok(true) => deleted.push(ws.id),
                Ok(false) => {}
                // Nothing is known, so nothing changes.
                Err(e) => log::warn!("archive: {}: {e:#}", ws.id),
            }
        }
        Ok(deleted)
    }

    async fn look_at(self: &Arc<Self>, ws: &Workspace, now: i64, away: bool, bases: &mut HashMap<String, Option<String>>) -> Result<bool> {
        let mut row = self.store.archive_row(&ws.id)?;
        if away {
            row.due_since = None;
        }
        let ripe = row.due_since.is_some_and(|since| now - since >= DAY);
        let to_notice = row.due_since.is_none() && ws.delete_at.is_some_and(|at| at <= now);
        if !ripe && !to_notice && !away && row.looked_at.is_some_and(|at| now - at < LOOK_AGAIN) {
            return Ok(false);
        }
        let repo = self.store.repo(&ws.repo_id)?;
        // Only what could be deleted at all needs the remote.
        let (mut look, mut bytes) = self.look(ws, None, None).await?;
        let mut through_github = false;
        if matches!(look, Look::Safe(_) | Look::Keep(Keep::Commits | Keep::NoRemote)) {
            if !bases.contains_key(&repo.id) {
                bases.insert(repo.id.clone(), self.base_of(&repo).await?);
            }
            (look, bytes) = match &bases[&repo.id] {
                Some(base) => {
                    let (look, bytes) = self.look(ws, Some(base), None).await?;
                    through_github = matches!(look, Look::Keep(Keep::Commits));
                    match through_github {
                        false => (look, bytes),
                        true => match self.look_merged(ws, &repo, base).await? {
                            Some((look, again)) => (look, again.or(bytes)),
                            // A date stays, and nothing is deleted until GitHub answers.
                            None if ws.delete_at.is_some() => return self.not_now(ws, &Row { looked_at: Some(now), ..row }),
                            None => (Look::Keep(Keep::NoAnswer), bytes),
                        },
                    }
                }
                None if self.has_remote(&repo).await => return self.not_now(ws, &row),
                None => (Look::Keep(Keep::NoRemote), bytes),
            };
        }
        row.looked_at = Some(now);
        let (delete_at, kept) = match &look {
            Look::Keep(why) => (None, Some(why.code())),
            Look::Safe(_) => {
                let archived_at = ws.archived_at.context("no date of archiving")?;
                (Some(ws.delete_at.unwrap_or((archived_at + DAYS * DAY).max(now + LATE_NOTICE)).max(archived_at + DAYS * DAY)), None)
            }
        };
        let due = delete_at.is_some_and(|at| at <= now) && ws.archived_at.is_some_and(|at| at <= now);
        row.due_since = if due { row.due_since.or(Some(now)) } else { None };
        let changed = delete_at != ws.delete_at || kept != row.kept;
        row.kept = kept;
        if !self.store.set_archive_row(ws, delete_at, &row, bytes)? {
            return Ok(false);
        }
        if changed {
            self.emitter.emit(Event::WorkspaceArchive { workspace_id: ws.id.clone(), archived_at: ws.archived_at, delete_at });
        }
        if !(due && ripe && delete_at == ws.delete_at) {
            return Ok(false);
        }
        self.delete_archived(ws, &repo, through_github).await
    }
    /// The remote or GitHub can't be asked: nothing is deleted, and the day of waiting starts again.
    fn not_now(&self, ws: &Workspace, row: &Row) -> Result<bool> {
        self.store.set_archive_row(ws, ws.delete_at, &Row { due_since: None, ..row.clone() }, None)?;
        Ok(false)
    }
    async fn has_remote(&self, repo: &Repo) -> bool {
        ask(Path::new(&repo.path), &["remote", "get-url", "origin"]).await.is_ok()
    }
    async fn base_of(&self, repo: &Repo) -> Result<Option<String>> {
        Ok(match fresh_base(Path::new(&repo.path), &repo.default_branch).await {
            Ok(base) => Some(base),
            Err(e) => {
                log::warn!("archive: {}: {e:#}", repo.id);
                None
            }
        })
    }

    /// Whether anything of Suneiro's is at work in the repository.
    fn repo_busy(&self, repo_id: &str) -> Result<bool> {
        Ok(self.store.all_workspaces()?.iter().filter(|w| w.repo_id == repo_id && !w.is_cloud()).any(|w| self.ensure_verification_idle(&w.id).is_err() || self.terminals.open_in(&w.id)))
    }

    /// Deletes everything of the workspace, or nothing. Every check is made again here, with the remote asked again, and
    /// GitHub too if it was needed (`through_github`).
    async fn delete_archived(self: &Arc<Self>, seen: &Workspace, repo: &Repo, through_github: bool) -> Result<bool> {
        let lock = self.agents.workspace_lock(&seen.id);
        let Ok(_guard) = lock.try_lock() else { return Ok(false) };
        if self.repo_busy(&repo.id)? {
            return Ok(false);
        }
        let Some(base) = self.base_of(repo).await? else { return Ok(false) };
        let merged = match through_github {
            false => None,
            true => match self.merged_on_github(seen, repo, &base).await? {
                Answer::Merged(merged) => Some(merged),
                Answer::Not(_) | Answer::Unknown => return Ok(false),
            },
        };
        let _changing = FileLock::get(&self.data_dir.join("archive.lock")).await?;
        let ws = self.store.workspace(&seen.id)?;
        if self.repo_busy(&repo.id)? || (ws.status.as_str(), ws.archived_at, ws.delete_at) != ("archived", seen.archived_at, seen.delete_at) {
            return Ok(false);
        }
        let _job = WorkspaceJob::start(&self.jobs, &ws.id);
        // The next look says why it stays.
        let (Look::Safe(begun), _) = self.look(&ws, Some(&base), merged.as_ref()).await? else { return Ok(false) };
        if !self.may_delete(&begun) {
            return Ok(false);
        }
        ensure!(begun.aside.symlink_metadata().is_err(), "{} is in the way", begun.aside.display());
        self.store.begin_deletion(&ws.id, &begun)?;
        let sessions = match self.delete_chats(&ws, &begun, &base, merged.as_ref()).await {
            Ok(sessions) => sessions,
            Err(e) => {
                self.take_back(&ws.id, &begun)?;
                return Err(e);
            }
        };
        self.emitter.emit(Event::WorkspaceDeleted { workspace_id: ws.id.clone(), session_ids: sessions, elsewhere: true, from_archive: true });
        for (id, chats_gone, begun) in self.store.deletions()? {
            if id == ws.id && chats_gone {
                self.clean_up(&id, &begun).await;
            }
        }
        Ok(true)
    }
    /// Up to the point of no return. After an error nothing is gone, and the folder has to go back.
    async fn delete_chats(&self, ws: &Workspace, begun: &Begun, base: &str, merged: Option<&Merged>) -> Result<Vec<String>> {
        std::fs::rename(&begun.path, &begun.aside)?;
        // Nobody finds the folder any more: what was true a moment ago has to be true of exactly this one.
        let moved = std::fs::symlink_metadata(&begun.aside)?;
        ensure!(moved.is_dir() && inode(&moved) == Some(begun.inode), "another folder was in its place");
        let made = self.store.made(&ws.id)?.context("no record")?;
        if let Some(why) = unsafe_work(ws, &made, &begun.aside, base, merged, true).await? {
            bail!("something came into the folder: {}", why.code());
        }
        let refs = Refs::prepare(&begun.common, &begun.refs).await?;
        let sessions = self.store.forget_archived(ws, begun, &self.data_dir.join("attachments"))?;
        if let Err(e) = refs.commit().await {
            log::warn!("archive: {e:#}");
        }
        Ok(sessions)
    }
    /// Puts a folder back that was moved aside, while its chats are still there.
    fn take_back(&self, workspace_id: &str, begun: &Begun) -> Result<()> {
        let is_it = std::fs::symlink_metadata(&begun.aside).is_ok_and(|m| m.is_dir() && inode(&m) == Some(begun.inode));
        if is_it {
            ensure!(begun.path.symlink_metadata().is_err(), "{} is in the way of {}", begun.path.display(), begun.aside.display());
            std::fs::rename(&begun.aside, &begun.path)?;
        }
        // Git corrects this by itself when it runs in a moved worktree.
        let link = begun.git_dir.join("gitdir");
        if std::fs::read_to_string(&link).is_ok_and(|text| text != begun.link) {
            std::fs::write(&link, &begun.link)?;
        }
        self.store.end_deletion(workspace_id)
    }
    /// Removes what is left once the chats are gone. Can be repeated: what fails now is tried at the next look.
    async fn clean_up(&self, workspace_id: &str, begun: &Begun) {
        let work = async {
            for (name, commit) in &begun.refs {
                // Only what still has the commit that was looked at.
                let now = ask(&begun.common, &["for-each-ref", "--format=%(objectname)", name]).await?;
                if now.trim() == commit {
                    ask(&begun.common, &["update-ref", "--no-deref", "-d", name, commit]).await?;
                }
                if let Some(branch) = name.strip_prefix("refs/heads/").filter(|_| now.trim().is_empty() || now.trim() == commit) {
                    // Its upstream. Mostly there is none.
                    let _ = ask(&begun.common, &["config", "--local", "--remove-section", &format!("branch.{branch}")]).await;
                }
            }
            let (id, begun) = (workspace_id.to_string(), begun.clone());
            tokio::task::spawn_blocking(move || -> Result<()> {
                if let Ok(meta) = std::fs::symlink_metadata(&begun.aside) {
                    ensure!(meta.is_dir() && inode(&meta) == Some(begun.inode), "{} isn't the folder that was moved there", begun.aside.display());
                    remove_tree(&begun.aside)?;
                }
                // Git's own folder for the worktree. The mark goes last, so that this can be repeated.
                if std::fs::read_to_string(begun.git_dir.join(MADE)).is_ok_and(|made| made == id) {
                    for entry in std::fs::read_dir(&begun.git_dir)?.flatten().filter(|e| e.file_name() != MADE) {
                        if entry.file_type()?.is_dir() { remove_tree(&entry.path())? } else { std::fs::remove_file(entry.path())? }
                    }
                    std::fs::remove_file(begun.git_dir.join(MADE))?;
                    std::fs::remove_dir(&begun.git_dir)?;
                }
                for image in begun.images.iter().collect::<HashSet<_>>() {
                    let _ = std::fs::remove_file(image);
                }
                Ok(())
            })
            .await??;
            self.store.end_deletion(workspace_id)
        };
        if let Err(e) = work.await {
            log::warn!("archive: {workspace_id}: {e:#}");
        }
    }

    /// Before a workspace of this Mac is restored: waits for a deletion, and takes one back that a crash left half done.
    pub(crate) async fn hold_archive(&self, workspace_id: &str) -> Result<FileLock> {
        let lock = FileLock::get(&self.data_dir.join("archive.lock")).await?;
        for (_, _, begun) in self.store.deletions()?.into_iter().filter(|(id, gone, _)| id == workspace_id && !gone) {
            self.take_back(workspace_id, &begun)?;
        }
        Ok(lock)
    }
}

#[cfg(test)]
mod tests;
