//! Optional Phantom cloud backend. Accepted work never depends on this process staying alive.
//! SQLite holds a deduplicated cache; only the OS vault holds account credentials.
mod archive;
pub(crate) use archive::forget_chats;
mod auth;
mod bootstrap;
mod cache;
mod consent;
mod draft;
mod endpoint;
mod http;
mod images;
mod machine;
mod pause;
mod publish;
mod queue;
mod recovery;
mod related;
mod repositories;
mod saved;
mod send;
pub use cache::Phase;
pub use queue::{QueueChange, QueueProblem};
pub use recovery::{
    CloudRecoveryBackup, CloudRecoveryConfirmation, CloudRecoveryPreview, CloudRecoveryRequest,
    CloudRecoveryState, CloudRecoveryStatus,
};
pub use saved::SavedChanges;
pub use send::{Lookup, Unsent};
#[cfg(test)]
mod tests;
mod workspace;
use crate::{
    git,
    supervision::{Admissions, Permit},
    Emitter, Event, Session, Store, Workspace,
};
use anyhow::{bail, ensure, Context, Result};
pub use auth::{NativeVault, SignUp, TokenVault};
use cache::{Link, RemoteEvent};
pub use endpoint::STAGING_CLOUD_ENDPOINT;
use parking_lot::Mutex;
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::Path,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CloudConfig {
    pub endpoint: String,
}
/// Suneiro Cloud production. Accounts live on this deployment (Ploy Auth).
pub const DEFAULT_CLOUD_ENDPOINT: &str = "https://api.cloud.suneiro.com";
impl Default for CloudConfig {
    fn default() -> Self {
        Self {
            endpoint: option_env!("SUNEIRO_CLOUD_ENDPOINT")
                .unwrap_or(DEFAULT_CLOUD_ENDPOINT)
                .trim()
                .trim_end_matches('/')
                .into(),
        }
    }
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudAccount {
    pub configured: bool,
    pub connected: bool,
    pub endpoint: String,
    pub subject: Option<String>,
    pub error: Option<String>,
    /// Tells a person who used an account on the previous deployment that accounts moved.
    pub notice: Option<String>,
}
/// What the UI is told only once the task itself was read.
#[derive(Default)]
struct Held {
    events: Vec<(u64, Value)>,
    /// Questions and permissions that ended with their turn.
    closed: Vec<Value>,
}

pub struct Cloud {
    store: Arc<Store>,
    emitter: Emitter,
    client: reqwest::Client,
    auth: Arc<auth::Auth>,
    watchers: Mutex<HashMap<String, tokio::task::AbortHandle>>,
    reader_epoch: AtomicU64,
    connections: Mutex<HashMap<String, bool>>,
    locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    admissions: Admissions,
    import_gate: tokio::sync::Mutex<()>,
    features: Mutex<Value>,
    attachment_dir: Mutex<Option<std::path::PathBuf>>,
    permits: Mutex<HashMap<String, Permit>>,
    recovery_emitted: Mutex<HashMap<String, Value>>,
    /// After how many days the cloud deletes an archived chat for good. None: it deletes none, or hasn't said yet.
    archive_days: Mutex<Option<u64>>,
    /// How many messages the cloud lets wait in a task, if it says so.
    queue_limit: Mutex<Option<u64>>,
    /// The list of waiting messages that the UI has, by session.
    queues: Mutex<HashMap<String, queue::Shown>>,
    /// The sessions whose task the UI knows as paused.
    paused: Mutex<std::collections::HashSet<String>>,
    /// How often the user pressed Stop, by session.
    stops: Mutex<HashMap<String, u64>>,
    /// When the cloud was last asked whether a chat it can't find still exists, by workspace.
    missing_since: Mutex<HashMap<String, std::time::Instant>>,
}
impl Cloud {
    pub fn new(store: Arc<Store>, emitter: Emitter, admissions: Admissions) -> Result<Arc<Self>> {
        Self::with_vault(store, emitter, admissions, Arc::new(NativeVault))
    }
    /// Inject an ephemeral test vault; production always uses NativeVault.
    pub fn with_vault(
        store: Arc<Store>,
        emitter: Emitter,
        admissions: Admissions,
        vault: Arc<dyn TokenVault>,
    ) -> Result<Arc<Self>> {
        endpoint::leave_staging(&store, vault.as_ref())?;
        let saved_config = store.setting("cloud_config")?;
        // Builds before Suneiro Cloud had no default endpoint and may have saved
        // an empty one; those use the default rather than staying disconnected.
        let config: CloudConfig = saved_config
            .as_deref()
            .and_then(|s| serde_json::from_str::<CloudConfig>(s).ok())
            .filter(|c| !c.endpoint.is_empty())
            .unwrap_or_default();
        let namespace = auth::namespace(&config);
        let discovered =
            store.setting("cloud_config_discovered")?.as_deref() == Some(namespace.as_str());
        let load_credentials = (saved_config.is_some() && !discovered)
            || store.setting("cloud_auth_namespace")?.as_deref() == Some(namespace.as_str());
        let client = http::client()?;
        let auth = Arc::new(auth::Auth::with_saved_credentials(
            client.clone(),
            config,
            vault,
            load_credentials,
        ));
        store.set_setting("cloud_endpoint", &auth.config().endpoint)?;
        if let Some((fingerprint, endpoint)) = auth.identity() {
            store.cloud_remember_account(&fingerprint, &endpoint)?;
        }
        store.cloud_forget_answers()?;
        Ok(Arc::new(Self {
            store,
            emitter,
            client,
            auth,
            watchers: Mutex::new(HashMap::new()),
            reader_epoch: AtomicU64::new(0),
            connections: Mutex::new(HashMap::new()),
            locks: Mutex::new(HashMap::new()),
            admissions,
            import_gate: tokio::sync::Mutex::new(()),
            features: Mutex::new(Value::Null),
            attachment_dir: Mutex::new(None),
            permits: Mutex::new(HashMap::new()),
            recovery_emitted: Mutex::new(HashMap::new()),
            archive_days: Mutex::new(None),
            queue_limit: Mutex::new(None),
            queues: Mutex::new(HashMap::new()),
            paused: Mutex::default(),
            stops: Mutex::new(HashMap::new()),
            missing_since: Mutex::new(HashMap::new()),
        }))
    }
    pub fn config(&self) -> CloudConfig {
        self.auth.config()
    }
    pub fn save_config(&self, config: &CloudConfig) -> Result<()> {
        let config = CloudConfig {
            endpoint: config.endpoint.trim().trim_end_matches('/').into(),
        };
        if !config.endpoint.is_empty() {
            auth::validate_url(&config.endpoint)?;
        }
        if config == self.config() {
            return Ok(());
        }
        let listed = self.store.workspaces()?;
        self.store
            .set_setting("cloud_config", &serde_json::to_string(&config)?)?;
        self.store.set_setting("cloud_endpoint", &config.endpoint)?;
        self.detach();
        self.auth.change_config(config);
        self.emit_account();
        self.emit_listed(&listed)
    }
    fn emit_account(&self) {
        self.emitter.emit_remote(Event::CloudAccount {
            account: self.account(),
        });
    }
    pub async fn connect_key(self: &Arc<Self>, key: &str) -> Result<CloudAccount> {
        self.store
            .set_setting("cloud_auth_namespace", &auth::namespace(&self.config()))?;
        self.detach();
        self.auth.connect_key(key).await?;
        self.remember_account()?;
        self.emit_account();
        self.import_tasks().await?;
        Ok(self.account())
    }
    pub async fn sign_in(self: &Arc<Self>, email: &str, password: &str) -> Result<CloudAccount> {
        self.bootstrap().await?;
        self.store
            .set_setting("cloud_auth_namespace", &auth::namespace(&self.config()))?;
        self.detach();
        let result = self.auth.sign_in(email, password).await;
        self.emit_account();
        result?;
        self.remember_account()?;
        self.signed_in();
        Ok(self.account())
    }
    /// Creates a Suneiro account on this deployment.
    pub async fn sign_up(self: &Arc<Self>, email: &str, password: &str) -> Result<auth::SignUp> {
        self.bootstrap().await?;
        self.store
            .set_setting("cloud_auth_namespace", &auth::namespace(&self.config()))?;
        self.detach();
        let result = self.auth.sign_up(email, password).await;
        self.emit_account();
        if result.as_ref().is_ok_and(|r| *r == auth::SignUp::SignedIn) {
            self.remember_account()?;
            self.signed_in();
        }
        result
    }
    pub async fn resend_verification(&self, email: &str) -> Result<()> {
        self.auth.resend_verification(email).await
    }
    /// The hosted Ploy Auth page for `path`, opened in the browser.
    pub fn account_page(&self, path: &str) -> Result<String> {
        auth::auth_url(&self.config(), path)
    }
    fn signed_in(self: &Arc<Self>) {
        let cloud = self.clone();
        tokio::spawn(async move {
            if cloud.import_tasks().await.is_err() {
                log::warn!("Cloud task import failed; reconnect to retry reading server state");
            }
        });
    }
    pub fn sign_out(&self) -> Result<()> {
        self.detach();
        let result = self.auth.sign_out();
        if result.is_ok() {
            self.store.set_setting("cloud_auth_namespace", "")?;
        }
        self.emit_account();
        result
    }
    /// Detach readers only. Never sends cancellation or expires a cloud lease.
    pub fn detach(&self) {
        self.reader_epoch.fetch_add(1, Ordering::SeqCst);
        for (_, watcher) in self.watchers.lock().drain() {
            watcher.abort();
        }
        self.permits.lock().clear();
        self.recovery_emitted.lock().clear();
        self.queues.lock().clear();
        let sessions: Vec<_> = self.connections.lock().drain().map(|(id, _)| id).collect();
        for session_id in sessions {
            self.emitter.emit_remote(Event::CloudConnection {
                session_id,
                connected: false,
                error: None,
            });
        }
    }
    /// The last prompt or task creation was never confirmed or rejected by the server.
    pub(crate) fn unconfirmed(&self, workspace_id: &str) -> Result<bool> {
        self.store.cloud_unconfirmed(workspace_id)
    }
    pub fn is_running(&self, session_id: &str) -> bool {
        self.permits.lock().contains_key(session_id)
    }
    pub fn running_workspaces(&self) -> Vec<String> {
        self.store
            .cloud_links()
            .unwrap_or_default()
            .into_iter()
            .filter(|l| l.session_id.as_deref().is_some_and(|s| self.is_running(s)))
            .map(|l| l.workspace_id)
            .collect()
    }
    pub async fn connections(&self) -> Result<Value> {
        self.read("/v1/connections", None).await
    }
    pub async fn connect_provider(
        &self,
        family: &str,
        provider: &str,
        api_key: &str,
    ) -> Result<Value> {
        ensure!(
            matches!(
                (family, provider),
                ("claude", "anthropic")
                    | ("codex", "openai")
                    | ("opencode", "anthropic" | "openai")
            ),
            "Unsupported cloud agent/provider pair"
        );
        ensure!(
            !api_key.trim().is_empty() && api_key.len() <= 32768 && !api_key.contains(['\r', '\n']),
            "A provider API key is required"
        );
        let fingerprint = self.auth.fingerprint()?;
        let caps = self.capabilities().await?;
        ensure!(
            caps.pointer("/features/providerConnections")
                .and_then(Value::as_bool)
                == Some(true),
            "Provider connections are not advertised by this cloud service; no secret was sent"
        );
        let body =
            json!({"authMode":"api_key","provider":provider,"secret":api_key,"consent":true});
        // Secrets are deliberately excluded from the persisted cloud command ledger.
        // A lost acknowledgement is reconciled by listing connection metadata, never by replaying the secret.
        http::request(
            &self.client,
            &self.auth,
            Method::POST,
            &format!("/v1/connections/{family}/authorize"),
            Some(&body),
            Some(&uuid::Uuid::new_v4().to_string()),
            Some(&fingerprint),
        )
        .await
    }
    pub async fn disconnect_provider(&self, family: &str) -> Result<()> {
        ensure!(
            matches!(family, "claude" | "codex" | "opencode"),
            "Unsupported cloud agent family"
        );
        let fingerprint = self.auth.fingerprint()?;
        let result = http::request(
            &self.client,
            &self.auth,
            Method::DELETE,
            &format!("/v1/connections/{family}"),
            Some(&json!({"confirm":family})),
            Some(&uuid::Uuid::new_v4().to_string()),
            Some(&fingerprint),
        )
        .await?;
        ensure!(
            result["disconnected"] == true,
            "Provider disconnection is not confirmed; refresh connected providers before retrying"
        );
        Ok(())
    }
    pub async fn capabilities(&self) -> Result<Value> {
        self.read("/v1/capabilities", None).await
    }
    async fn read(&self, path: &str, fingerprint: Option<&str>) -> Result<Value> {
        let result = http::request(
            &self.client,
            &self.auth,
            Method::GET,
            path,
            None,
            None,
            fingerprint,
        )
        .await;
        if path == "/v1/capabilities" {
            if let Ok(value) = &result {
                *self.features.lock() = value["features"].clone();
                *self.archive_days.lock() = archive::days(value);
                self.queue_offered(value);
            }
        }
        if result.is_err() {
            self.emit_account();
        }
        result
    }
    fn lock(&self, id: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.locks.lock().entry(id.to_owned()).or_default().clone()
    }
    fn session_link(&self, session_id: &str) -> Result<Link> {
        let session = self.store.session(session_id)?;
        ensure!(
            self.store
                .setting(&format!("review_session:{session_id}"))?
                .is_none(),
            "Restricted sessions cannot run in cloud without an advertised remote restriction"
        );
        let workspace = self.store.workspace(&session.workspace_id)?;
        ensure!(
            workspace.path.starts_with("phantom://"),
            "Not a cloud task"
        );
        let link = self.store.cloud_link(&workspace.id)?;
        ensure!(
            self.auth.fingerprint()? == link.fingerprint,
            "Cloud task belongs to a different endpoint or account; reconnect its original account"
        );
        self.store.cloud_attach(&workspace.id, session_id)?;
        self.store.cloud_link(&workspace.id)
    }
    pub fn events(&self, session_id: &str) -> Result<Vec<Value>> {
        // Offline cached history remains available after sign-out; it cannot authorize writes.
        let session = self.store.session(session_id)?;
        let link = self.store.cloud_link(&session.workspace_id)?;
        ensure!(
            link.session_id.as_deref() == Some(session_id),
            "Cloud task belongs to a different chat"
        );
        self.store.cloud_history(session_id)
    }
    pub async fn create_workspace(
        self: &Arc<Self>,
        repo_id: &str,
        branch: Option<&str>,
        pr: Option<u64>,
    ) -> Result<Workspace> {
        ensure!(
            branch.is_none() || pr.is_none(),
            "Choose either a branch or a pull request"
        );
        let repo = self.store.repo(repo_id)?;
        let cwd = Path::new(&repo.path);
        ensure!(git::git(cwd,&["status","--porcelain","--untracked-files=normal"]).await?.trim().is_empty(),"Cloud does not upload local changes or untracked files. Commit and push them first, or choose a clean repository.");
        let remote = git::git(cwd, &["remote", "get-url", "origin"])
            .await?
            .trim()
            .to_owned();
        let canonical = repository_url(&remote).context(
            "Origin must be a supported HTTPS or SSH repository remote without embedded secrets",
        )?;
        let caps = self.capabilities().await?;
        let repository = caps["repositories"]
            .as_array()
            .and_then(|rs| {
                rs.iter().find(|r| {
                    r["url"].as_str().and_then(repository_url).as_deref()
                        == Some(canonical.as_str())
                })
            })
            .context("This repository is not authorized for the connected cloud account")?;
        ensure!(repository["visibility"]!="private" || (caps["auth"]["nativeOwner"]==true && caps["features"]["privateRepositories"]==true && repository["permissions"].as_array().is_some_and(|scopes|scopes.iter().any(|scope|scope=="read"))),"Private repository access is not advertised by this cloud service; local credentials were not copied");
        let repository_id = repository["id"]
            .as_str()
            .context("Cloud repository omitted ID")?
            .to_owned();
        let name = branch.unwrap_or(&repo.default_branch);
        ensure!(
            !name.is_empty()
                && !name.starts_with('-')
                && !name.contains(['\r', '\n'])
                && name.len() < 300,
            "Invalid branch name"
        );
        git::git(cwd, &["check-ref-format", "--branch", name])
            .await
            .context("Invalid cloud source branch")?;
        let ref_name = pr.map_or_else(
            || format!("refs/heads/{name}"),
            |n| format!("refs/pull/{n}/head"),
        );
        let advertised = git::git(cwd, &["ls-remote", "--exit-code", "origin", &ref_name])
            .await
            .context("Cloud tasks require a pushed revision on origin")?;
        let revision = advertised
            .split_whitespace()
            .next()
            .filter(|sha| valid_sha(sha))
            .context("Origin did not advertise a committed SHA")?
            .to_owned();
        if pr.is_none() {
            if let Ok(local) = git::git(
                cwd,
                &[
                    "rev-parse",
                    "--verify",
                    "--end-of-options",
                    &format!("refs/heads/{name}^{{commit}}"),
                ],
            )
            .await
            {
                ensure!(local.trim() == revision,"Cloud requires the selected branch's current commit to be pushed to origin; push it first");
            }
        }
        let id = uuid::Uuid::new_v4().to_string();
        let workspace = Workspace {
            id: id.clone(),
            repo_id: repo_id.into(),
            name: format!(
                "Cloud · {}",
                pr.map_or_else(|| name.to_owned(), |n| format!("PR #{n}"))
            ),
            branch: name.into(),
            base_branch: repo.default_branch,
            path: format!("phantom://{id}"),
            status: "ready".into(),
            created_at: crate::store::now(),
            title: String::new(),
            archived_at: None,
            delete_at: None,
            unread: false,
        };
        let settings: crate::setup::Settings = self
            .store
            .setting("settings")?
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        let agents = caps["agents"]
            .as_array()
            .context("Cloud capabilities omitted agents")?;
        let preferred = settings.loadout.first();
        let selected = agents
            .iter()
            .find(|a| {
                a["available"] == true
                    && preferred.is_some_and(|p| {
                        a["family"] == p.agent
                            && a["models"]
                                .as_array()
                                .is_some_and(|ms| ms.iter().any(|m| m == &p.model))
                    })
            })
            .or_else(|| {
                agents.iter().find(|a| {
                    a["available"] == true
                        && a["models"].as_array().is_some_and(|ms| !ms.is_empty())
                })
            })
            .context("No cloud agent/model is available; local agents remain usable")?;
        let family = selected["family"]
            .as_str()
            .context("Cloud agent omitted family")?;
        let model = preferred
            .filter(|p| {
                p.agent == family
                    && selected["models"]
                        .as_array()
                        .is_some_and(|ms| ms.iter().any(|m| m == &p.model))
            })
            .map(|p| p.model.clone())
            .or_else(|| selected["models"][0].as_str().map(str::to_owned));
        let session = Session {
            id: uuid::Uuid::new_v4().to_string(),
            workspace_id: id.clone(),
            agent_id: family.into(),
            acp_session_id: None,
            title: String::new(),
            created_at: crate::store::now(),
            model,
            effort: None,
            parent_session_id: None,
        };
        let link = Link {
            workspace_id: id,
            session_id: Some(session.id.clone()),
            task_id: None,
            fingerprint: self.auth.fingerprint()?,
            repository_id,
            remote_url: canonical,
            revision,
            cursor: 0,
            projection: json!({}),
        };
        self.store.cloud_create(&workspace, &link, Some(&session))?;
        self.store.set_setting(
            &format!("cloud_plan:{}", session.id),
            if settings.plan_by_default {
                "true"
            } else {
                "false"
            },
        )?;
        self.emitter.emit_remote(Event::WorkspaceAdded {
            workspace: workspace.clone(),
        });
        self.emitter.emit_remote(Event::SessionAdded { session });
        Ok(workspace)
    }
    pub async fn connect(self: &Arc<Self>, session_id: &str) -> Result<()> {
        let epoch = self.reader_epoch.load(Ordering::SeqCst);
        let link = self.session_link(session_id)?;
        self.emit_recovery_state(&link, true)?;
        // A validated cached projection is useful offline. Hydrate it before the
        // first await; transport failure must not erase server-owned questions/status.
        if link.task_id.is_some() && link.projection["task"]["status"].as_str().is_some() {
            self.emit_snapshot(session_id, &link.projection, &json!({}), false)?;
            self.emit_queue(session_id, true)?;
            let status = link.projection["task"]["status"].as_str().unwrap_or("");
            let terminal = matches!(
                status,
                "idle" | "cancelled" | "failed" | "interrupted" | "expired" | "archived"
            );
            let caught_up = link.projection["lastSeq"]
                .as_u64()
                .is_some_and(|seq| seq <= link.cursor);
            if !(terminal && caught_up) && !self.permits.lock().contains_key(session_id) {
                let workspace = self.store.workspace(&link.workspace_id)?;
                if let Some(permit) = self
                    .admissions
                    .observe_running(session_id, &workspace.repo_id)
                {
                    self.permits.lock().insert(session_id.into(), permit);
                }
            }
        }
        self.start_watcher(session_id, epoch);
        let result = self.connect_online(session_id).await;
        if result.is_err() {
            self.set_connection(session_id, false);
        }
        self.show_unclear(session_id);
        result
    }
    async fn connect_online(self: &std::sync::Arc<Self>, session_id: &str) -> Result<()> {
        let link = self.session_link(session_id)?;
        self.reconcile_commands(&link).await?;
        self.find_given_up(&link).await?;
        let link = self.session_link(session_id)?;
        if link.task_id.is_some() {
            // Catalog admission is optional when reading an already-owned task.
            if !self.features.lock().is_object() {
                let _ = self.capabilities().await;
            }
            return self.sync_once(&link, true).await;
        }
        let caps = self.capabilities().await?;
        let lock = self.lock(session_id);
        let guard = lock.lock().await;
        let link = self.session_link(session_id)?;
        if link.task_id.is_some() {
            drop(guard);
            return self.sync_once(&link, true).await;
        }
        let session = self.store.session(session_id)?;
        let agent = draft::draft_agent(&caps, &session.agent_id)?;
        self.emit_draft_configuration(&session, agent, &caps["features"]);
        self.emitter.emit_remote(Event::SessionMode {
            session_id: session_id.into(),
            plan: self
                .store
                .setting(&format!("cloud_plan:{session_id}"))?
                .as_deref()
                == Some("true"),
        });
        self.emit_machine(session_id)?;
        self.set_connection(session_id, true);
        Ok(())
    }
    fn set_connection(&self, session_id: &str, connected: bool) {
        let changed =
            self.connections.lock().insert(session_id.into(), connected) != Some(connected);
        if changed {
            self.emitter.emit_remote(Event::CloudConnection {session_id:session_id.into(),connected,error:if connected {None} else {Some("Cloud connection interrupted. Accepted work may still be running; no prompt was replayed.".into())}});
        }
    }
    fn start_watcher(self: &Arc<Self>, session_id: &str, epoch: u64) {
        let mut watchers = self.watchers.lock();
        if !self.account().connected
            || epoch != self.reader_epoch.load(Ordering::SeqCst)
            || watchers.get(session_id).is_some_and(|h| !h.is_finished())
        {
            return;
        }
        let weak = Arc::downgrade(self);
        let session = session_id.to_owned();
        let handle = tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(1)).await;
                let Some(cloud) = weak.upgrade() else {
                    return;
                };
                if epoch != cloud.reader_epoch.load(Ordering::SeqCst) {
                    return;
                }
                let local = cloud
                    .store
                    .session(&session)
                    .ok()
                    .and_then(|s| cloud.store.cloud_link(&s.workspace_id).ok());
                if local.is_none() {
                    cloud.permits.lock().remove(&session);
                    cloud.watchers.lock().remove(&session);
                    return;
                }
                let result = async {
                    let link = cloud.session_link(&session)?;
                    cloud.reconcile_commands(&link).await?;
                    cloud.sync_once(&cloud.session_link(&session)?, false).await
                }
                .await;
                if let Err(error) = result {
                    cloud.set_connection(&session, false);
                    // A refused session: read again after a sign-in or a reconnect by the user.
                    if http::has_status(&error, 401) {
                        return;
                    }
                    tokio::time::sleep(Duration::from_secs(4)).await;
                }
            }
        });
        watchers.insert(session_id.into(), handle.abort_handle());
    }
    pub async fn steer(
        self: &Arc<Self>,
        session_id: &str,
        text: String,
        images: Vec<String>,
    ) -> Result<&'static str> {
        ensure!(
            (!text.trim().is_empty() || !images.is_empty()) && text.len() <= 100000,
            "Cloud reply requires text or explicit images, at most 100000 text bytes"
        );
        let link = self.session_link(session_id)?;
        self.ensure_recovery_writes_allowed(&link)?;
        let Some(task) = link.task_id.as_deref() else {
            self.prompt(session_id, text, images).await?;
            return Ok("sent");
        };
        let snapshot = self
            .read(
                &format!("/v1/tasks/{}", http::segment(task)),
                Some(&link.fingerprint),
            )
            .await?;
        if snapshot["task"]["status"] == "idle" {
            self.prompt(session_id, text, images).await?;
            return Ok("sent");
        }
        ensure!(
            images.is_empty(),
            "Live cloud steering is text-only; send images as an explicit follow-up after the turn"
        );
        self.require_feature(&link, "steering", Some("tasks:write"))
            .await?;
        ensure!(
            snapshot["task"]["status"] == "running"
                && snapshot["task"]["runtimeCapabilities"]["steering"] == true
                && snapshot["task"]["runtimeCapabilities"]["steeringMode"] == "session_steering",
            "This cloud session did not advertise safe live steering"
        );
        let accepted = self
            .mutate(
                &link,
                "steer",
                "steer",
                Method::POST,
                json!({"prompt":text}),
            )
            .await?;
        let command = accepted["commandId"].as_str().context(
            "Cloud steering acknowledgement omitted command ID; reconnect, do not replay",
        )?;
        loop {
            let state=self.command(&link.workspace_id,command).await.with_context(||format!("Cloud steering command {command} was accepted; reconnect to observe it, do not resend automatically"))?;
            ensure!(
                state["kind"] == "steer",
                "Cloud steering command kind mismatch"
            );
            match state["status"].as_str(){
                Some("completed")=>match state["result"]["outcome"].as_str(){Some("injected")=>{self.acknowledge_recovery_send(&link);return Ok("injected");},Some("promptRequired")=>bail!("The cloud turn finished before injection; send an explicit follow-up. Nothing was replayed."),_=>bail!("Cloud steering was rejected; no follow-up was submitted")},
                Some("interrupted")=>bail!("Cloud steering command was interrupted; it was not replayed"),
                Some("accepted"|"dispatched")=>tokio::time::sleep(Duration::from_millis(250)).await,
                _=>bail!("Invalid cloud steering command state"),
            }
        }
    }
    /// The user's Stop. Where messages wait in the cloud, it holds them all in the same write.
    pub async fn cancel(&self, session_id: &str) -> Result<()> {
        self.count_stop(session_id);
        self.stop_task(session_id).await
    }
    async fn stop_task(&self, session_id: &str) -> Result<()> {
        let link = self.session_link(session_id)?;
        if link.task_id.is_none() {
            self.reconcile_commands(&link).await?;
        }
        let link = self.session_link(session_id)?;
        if link.task_id.is_none() {
            bail!(
                "Cloud task admission is not confirmed; reconnect to reconcile before cancelling"
            );
        }
        self.mutate(&link, "cancel", "cancel", Method::POST, json!({}))
            .await?;
        Ok(())
    }
    pub async fn set_config(&self, session_id: &str, config_id: &str, value: Value) -> Result<()> {
        let lock = self.lock(session_id);
        let _guard = lock.lock().await;
        let link = self.session_link(session_id)?;
        self.ensure_recovery_writes_allowed(&link)?;
        let field = match config_id {
            "model" => "model",
            "effort" | "reasoning_effort" => "effort",
            _ => bail!("Cloud config option is not supported by this protocol"),
        };
        let text = value
            .as_str()
            .filter(|s| !s.is_empty())
            .context("Cloud config option requires a string value")?;
        if field == "model" {
            let session = self.store.session(session_id)?;
            let caps = self.capabilities().await?;
            ensure!(
                caps["agents"]
                    .as_array()
                    .is_some_and(|a| a.iter().any(|a| a["family"] == session.agent_id
                        && a["available"] == true
                        && a["models"]
                            .as_array()
                            .is_some_and(|ms| ms.iter().any(|m| m.as_str() == Some(text))))),
                "Selected cloud model is unavailable"
            );
        }
        if link.task_id.is_some() {
            self.mutate(
                &link,
                "config",
                "config",
                Method::PATCH,
                json!({(field):value}),
            )
            .await?;
        }
        self.store
            .cloud_cached_config(&link.workspace_id, config_id, &value)?;
        Ok(())
    }
    pub async fn set_plan_mode(&self, session_id: &str, plan: bool) -> Result<()> {
        let lock = self.lock(session_id);
        let _guard = lock.lock().await;
        let link = self.session_link(session_id)?;
        self.ensure_recovery_writes_allowed(&link)?;
        if link.task_id.is_some() {
            self.mutate(
                &link,
                "config",
                "config",
                Method::PATCH,
                json!({"plan":plan}),
            )
            .await?;
        }
        self.store.set_setting(
            &format!("cloud_plan:{session_id}"),
            if plan { "true" } else { "false" },
        )?;
        self.emitter.emit_remote(Event::SessionMode {
            session_id: session_id.into(),
            plan,
        });
        Ok(())
    }
    pub async fn answer_question(
        &self,
        session_id: &str,
        request_id: &str,
        response: Value,
    ) -> Result<()> {
        self.answer(session_id, request_id, "question", response)
            .await
    }
    pub async fn respond_permission(
        &self,
        session_id: &str,
        request_id: &str,
        option_id: Option<String>,
    ) -> Result<()> {
        let response = match option_id {
            Some(id) => json!({"outcome":{"outcome":"selected","optionId":id}}),
            None => json!({"outcome":{"outcome":"cancelled"}}),
        };
        self.answer(session_id, request_id, "permission", response)
            .await
    }
    async fn answer(
        &self,
        session_id: &str,
        request_id: &str,
        kind: &str,
        response: Value,
    ) -> Result<()> {
        ensure!(
            response.is_object(),
            "Cloud answer must be a response object"
        );
        let link = self.session_link(session_id)?;
        self.ensure_recovery_writes_allowed(&link)?;
        let task = link.task_id.as_deref().context("Cloud task not started")?;
        let snapshot = self
            .read(
                &format!("/v1/tasks/{}", http::segment(task)),
                Some(&link.fingerprint),
            )
            .await?;
        let pending = snapshot["pendingRequests"].as_array().and_then(|rs|rs.iter().find(|r|r["id"]==request_id && r["kind"]==kind && r["resolvedAt"].is_null())).context("Cloud request was resolved or is no longer pending; reconnect for current questions")?;
        let version = pending["version"]
            .as_u64()
            .filter(|n| *n > 0)
            .context("Invalid cloud pending-request version")?;
        if kind == "permission" {
            if let Some(id) = response
                .pointer("/outcome/optionId")
                .and_then(Value::as_str)
            {
                ensure!(
                    pending["options"]
                        .as_array()
                        .is_some_and(|os| os.iter().any(|o| o["optionId"] == id)),
                    "Permission option is not offered by the pending cloud request"
                );
            }
        }
        let route = format!(
            "{}/{}/answer",
            if kind == "question" {
                "questions"
            } else {
                "permissions"
            },
            http::segment(request_id)
        );
        self.mutate(
            &link,
            "answer",
            &route,
            Method::POST,
            json!({"expectedVersion":version,"response":response}),
        )
        .await?;
        Ok(())
    }
    async fn mutate(
        &self,
        link: &Link,
        kind: &str,
        suffix: &str,
        method: Method,
        request: Value,
    ) -> Result<Value> {
        let task = link
            .task_id
            .as_deref()
            .context("Cloud task has not been created")?;
        let command = self
            .store
            .cloud_command(&link.workspace_id, kind, &request)?;
        let result = http::request(
            &self.client,
            &self.auth,
            method,
            &format!("/v1/tasks/{}/{suffix}", http::segment(task)),
            Some(&request),
            Some(&command),
            Some(&link.fingerprint),
        )
        .await;
        match result {
            Ok(value) => {
                self.store
                    .cloud_command_result(&command, Some(&value), false)?;
                Ok(value)
            }
            Err(e) => {
                self.store
                    .cloud_command_result(&command, None, definite_rejection(&e))?;
                Err(e)
            }
        }
    }
    fn accepted_snapshot(&self, workspace_id: &str, response: &Value) -> Result<()> {
        let mut task = response["task"].clone();
        if task.is_object() {
            // Only an answer about a waiting message has the list. In any other its absence says nothing.
            if !response["queuedId"].is_string() && task["queue"].is_null() {
                let known = self.store.cloud_link(workspace_id)?.projection["task"]["queue"].take();
                if known.is_array() {
                    task["queue"] = known;
                }
            }
            self.store.cloud_snapshot(workspace_id,&json!({"task":task,"lastSeq":task["lastSeq"],"pendingRequests":task["pendingRequests"]}))?;
        }
        Ok(())
    }
    async fn reconcile_commands(&self, link: &Link) -> Result<()> {
        let commands = {
            let conn = self.store.conn.lock();
            let mut stmt = conn.prepare("SELECT id,kind,state FROM cloud_commands WHERE workspace_id=?1 AND state IN ('pending','uncertain','recovery_stopping','recovery_reserved') ORDER BY created_at")?;
            let rows = stmt
                .query_map([&link.workspace_id], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            rows
        };
        for (command, kind, state) in commands {
            if kind == "recovery" {
                self.observe_recovery_operation(link, &command).await?;
                continue;
            }
            // Read before asking: what the chat has by now is not a message the cloud doesn't have.
            let seen = self.store.cloud_link(&link.workspace_id)?.cursor;
            let result = self
                .read(
                    &format!("/v1/operations/{}", http::segment(&command)),
                    Some(&link.fingerprint),
                )
                .await;
            match result {
                Ok(value) => {
                    let result = value
                        .get("result")
                        .context("Cloud operation reconciliation omitted result")?;
                    // The user gave it up meanwhile: `find_given_up` asks for it, and only that may take its task.
                    let message = self.store.cloud_prompt(&command)?;
                    if message.is_some_and(|m| m.state == "given_up") {
                        continue;
                    }
                    self.accept(link, &kind, &command, result)?;
                }
                // A 404 can race an in-flight request and is NOT proof of rejection.
                Err(error) if http::has_status(&error, 404) => {
                    let message = matches!(kind.as_str(), "create" | "message");
                    if let (true, Some(session)) =
                        (message && state == "uncertain", link.session_id.as_deref())
                    {
                        self.emit_lookup(session, &command, seen, Lookup::Missing);
                    }
                }
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }
    async fn sync_once(&self, link: &Link, force_snapshot: bool) -> Result<()> {
        let Some(task) = link.task_id.as_deref() else {
            return Ok(());
        };
        let session = link
            .session_id
            .as_deref()
            .context("Cloud chat not attached")?;
        let lock = self.lock(session);
        let _guard = lock.lock().await;
        let result = self.sync_task(link, task, session, force_snapshot).await;
        match result {
            // The cloud may have deleted it: then there is nothing left to read, and nothing to report.
            Err(error) if archive::may_be_gone(&error) && self.forget_if_gone_now(link).await? => Ok(()),
            result => result,
        }
    }
    async fn sync_task(
        &self,
        link: &Link,
        task: &str,
        session: &str,
        force_snapshot: bool,
    ) -> Result<()> {
        let link = self.store.cloud_link(&link.workspace_id)?;
        // An event that the task has ended, and those after it, wait until the task says whether it is only paused.
        let mut held = Held::default();
        let read = self.read_all(link, task, session, &mut held).await;
        let paused = read
            .as_ref()
            .is_ok_and(|(_, snapshot)| pause::state(&snapshot["task"]).is_some());
        for (seq, mut event) in held.events {
            if paused {
                pause::without_end(&mut event);
            }
            self.emit_event(session, seq, event);
        }
        for request in &held.closed {
            self.emit_resolved(session, request);
        }
        let (link, snapshot) = read?;
        if self.is_gone(&link, &snapshot["task"])? {
            return self.forget(&link);
        }
        ensure!(
            snapshot["task"]["source"]["repositoryId"] == link.repository_id
                && snapshot["task"]["source"]["revision"] == link.revision,
            "Cloud snapshot source does not match pinned repository/revision"
        );
        self.validate_recovery_snapshot(&link, &snapshot)?;
        let previous = link.projection.clone();
        self.queue_switched(&previous["task"], &snapshot["task"])
            .await;
        if self.store.cloud_snapshot(&link.workspace_id, &snapshot)? || force_snapshot {
            self.emit_snapshot(session, &snapshot, &previous, true)?;
        }
        self.emit_queue(session, force_snapshot)?;
        self.emit_recovery_state(&self.store.cloud_link(&link.workspace_id)?, false)?;
        let status = snapshot["task"]["status"].as_str().unwrap_or("interrupted");
        if matches!(
            status,
            "idle" | "cancelled" | "failed" | "interrupted" | "expired" | "archived"
        ) && snapshot["lastSeq"]
            .as_u64()
            .is_some_and(|seq| seq <= link.cursor)
        {
            self.permits.lock().remove(session);
        } else if !self.permits.lock().contains_key(session) {
            let local_session = self.store.session(session)?;
            let workspace = self.store.workspace(&local_session.workspace_id)?;
            if let Some(permit) = self.admissions.observe_running(session, &workspace.repo_id) {
                self.permits.lock().insert(session.into(), permit);
            }
        }
        self.set_connection(session, true);
        Ok(())
    }
    /// The task's events up to its last one, and then the task.
    async fn read_all(
        &self,
        link: Link,
        task: &str,
        session: &str,
        held: &mut Held,
    ) -> Result<(Link, Value)> {
        let mut link = self.sync_events(link, task, session, held).await?;
        let mut snapshot = self.task_snapshot(&link, task).await?;
        // A message left the list: its event is in the chat before that, so it is never in neither, nor taken for deleted.
        for _ in 0..2 {
            if snapshot["lastSeq"]
                .as_u64()
                .is_none_or(|seq| seq <= link.cursor)
                || !queue::left(&link.projection["task"], &snapshot["task"])
            {
                break;
            }
            link = self.sync_events(link, task, session, held).await?;
            snapshot = self.task_snapshot(&link, task).await?;
        }
        Ok((link, snapshot))
    }
    fn emit_event(&self, session: &str, seq: u64, event: Value) {
        self.emitter.emit_remote(Event::CloudEvent {
            session_id: session.into(),
            seq,
            event,
        });
    }
    /// The task's name in the cloud is the chat's here. A name that the user gave it on this Mac is the workspace's, and wins.
    fn take_title(&self, session: &Session, task: &Value) -> Result<()> {
        let title = task["title"].as_str().unwrap_or("");
        let title = title
            .split(|c: char| c.is_whitespace() || c.is_control())
            .filter(|word| !word.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        // An older cloud has none, or takes the marker of Root's messages for one.
        if title.is_empty() || title.starts_with("[From Root]") || title == session.title {
            return Ok(());
        }
        self.store.set_session_title(&session.id, &title)?;
        self.emitter.emit_remote(Event::SessionTitle {
            session_id: session.id.clone(),
            title,
        });
        Ok(())
    }
    async fn task_snapshot(&self, link: &Link, task: &str) -> Result<Value> {
        let snapshot = self
            .read(
                &format!("/v1/tasks/{}", http::segment(task)),
                Some(&link.fingerprint),
            )
            .await?;
        ensure!(
            snapshot["task"]["id"].as_str() == Some(task),
            "Cloud snapshot task mismatch"
        );
        Ok(snapshot)
    }
    /// Reads the task's events up to its last one. `held`: from the first that says the task has ended.
    async fn sync_events(
        &self,
        mut link: Link,
        task: &str,
        session: &str,
        held: &mut Held,
    ) -> Result<Link> {
        loop {
            let page = self
                .read(
                    &format!(
                        "/v1/tasks/{}/events?after={}",
                        http::segment(task),
                        link.cursor
                    ),
                    Some(&link.fingerprint),
                )
                .await?;
            let events: Vec<RemoteEvent> = serde_json::from_value(page["events"].clone())
                .context("Invalid cloud event page")?;
            let more = page["hasMore"]
                .as_bool()
                .context("Cloud event page omitted hasMore")?;
            let highwater = page["lastSeq"]
                .as_u64()
                .context("Cloud event page omitted lastSeq")?;
            let before = link.cursor;
            let asked = cache::open_requests(&link.projection, &events);
            for (seq, event) in self.store.cloud_cache_page(&link, &events)? {
                if held.events.is_empty() && !pause::is_end(&event) {
                    self.emit_event(session, seq, event);
                } else {
                    held.events.push((seq, event));
                }
            }
            link = self.store.cloud_link(&link.workspace_id)?;
            // Closed by the end of their turn: no event of their own says so.
            let open = cache::open_requests(&link.projection, &[]);
            for request in asked
                .iter()
                .filter(|r| !open.iter().any(|o| o["id"] == r["id"]))
            {
                // Never before the question itself.
                if held.events.is_empty() {
                    self.emit_resolved(session, request);
                } else {
                    held.closed.push(request.clone());
                }
            }
            ensure!(
                highwater >= link.cursor,
                "Cloud server returned an invalid highwater cursor"
            );
            ensure!(
                !more || link.cursor > before,
                "Cloud replay made no progress"
            );
            if !more {
                return Ok(link);
            }
        }
    }
    /// A question or permission that nobody can answer any more leaves the chat.
    fn emit_resolved(&self, session: &str, request: &Value) {
        let session_id = session.into();
        let request_id = request["id"].as_str().unwrap_or("").into();
        self.emitter
            .emit_remote(if request["kind"] == "permission" {
                Event::PermissionResolved {
                    session_id,
                    request_id,
                }
            } else {
                Event::QuestionResolved {
                    session_id,
                    request_id,
                }
            });
    }
    fn emit_snapshot(
        &self,
        session: &str,
        snapshot: &Value,
        previous: &Value,
        persist_metadata: bool,
    ) -> Result<()> {
        let task = &snapshot["task"];
        let negotiated = self.features.lock().clone();
        let status = task["status"].as_str().unwrap_or("interrupted");
        let local_session = self.store.session(session)?;
        let workspace = self.store.workspace(&local_session.workspace_id)?;
        if persist_metadata {
            self.take_archive(&workspace, task)?;
            self.take_title(&local_session, task)?;
        }
        let paused = pause::state(task).is_some();
        if !paused {
            self.emit_pause(session, &local_session.workspace_id, task)?;
        }
        self.emitter.emit_remote(Event::SessionState {
            session_id: session.into(),
            // A paused task can have any status, and nothing failed.
            state: if paused { "idle" } else { cache::state(status) }.into(),
            error: if paused {
                None
            } else if matches!(status, "failed" | "interrupted" | "expired") {
                Some(
                    if let Some(message) =
                        self.store.cloud_never_started(&local_session.workspace_id)?
                    {
                        message
                    } else {
                        cache::allocation_message(task["availabilityReason"].as_str())
                            .map(str::to_owned)
                            .unwrap_or_else(|| {
                                format!("Cloud task {status}; no prompt was replayed")
                            })
                    },
                )
            } else {
                None
            },
            phase: if paused {
                None
            } else {
                Some(self.store.cloud_start(&local_session.workspace_id, task)?)
            },
        });
        if paused {
            self.emit_pause(session, &local_session.workspace_id, task)?;
        }
        self.emitter.emit_remote(publish::task_event(session, task));
        self.emitter.emit_remote(Event::SessionCapabilities {
            session_id: session.into(),
            capabilities: crate::capabilities::SessionCapabilities {
                images: negotiated["imageUploads"] == true
                    && task["runtimeCapabilities"]["images"] == true,
                steering: negotiated["steering"] == true
                    && task["runtimeCapabilities"]["steering"] == true
                    && task["runtimeCapabilities"]["steeringMode"] == "session_steering",
                ..Default::default()
            },
        });
        if let Some(options) = task["configOptions"].as_array() {
            self.emitter.emit_remote(Event::SessionConfig {
                session_id: session.into(),
                config_options: json!(options),
            });
        }
        if let Some(plan) = task["agent"]["plan"].as_bool() {
            self.emitter.emit_remote(Event::SessionMode {
                session_id: session.into(),
                plan,
            });
        }
        if let Some(model) = task["agent"]["model"].as_str().filter(|_| persist_metadata) {
            self.store
                .set_session_model(session, Some(model), task["agent"]["effort"].as_str())?;
        }
        let empty = Vec::new();
        let pending = snapshot["pendingRequests"].as_array().unwrap_or(&empty);
        if let Some(old) = previous["pendingRequests"].as_array() {
            for request in old {
                if !pending
                    .iter()
                    .any(|r| r["id"] == request["id"] && r["resolvedAt"].is_null())
                {
                    self.emit_resolved(session, request);
                }
            }
        }
        for request in pending.iter().filter(|r| r["resolvedAt"].is_null()) {
            let id = request["id"]
                .as_str()
                .context("Cloud pending request omitted ID")?
                .to_owned();
            if request["kind"] == "permission" {
                self.emitter.emit_remote(Event::PermissionRequest {
                    session_id: session.into(),
                    request_id: id,
                    tool_call: request["acpRequest"]["toolCall"].clone(),
                    options: request["options"].clone(),
                });
            } else if request["kind"] == "question" {
                self.emitter.emit_remote(Event::Question {
                    session_id: session.into(),
                    request_id: id,
                    message: request["message"].as_str().unwrap_or("").into(),
                    schema: request["schema"].clone(),
                    tool_call_id: request["acpRequest"]["toolCallId"]
                        .as_str()
                        .map(str::to_owned),
                    auto_resolve_ms: None,
                });
            }
        }
        Ok(())
    }
    pub async fn changes(&self, workspace_id: &str) -> Result<Vec<git::ChangedFile>> {
        let data = self.changes_data(workspace_id).await?;
        let files = data["files"]
            .as_array()
            .context("Recorded cloud review omitted file metadata; availability is unknown")?;
        files
            .iter()
            .map(|f| {
                let path = f
                    .as_str()
                    .or_else(|| f["path"].as_str())
                    .context("Cloud changed file omitted path")?;
                let patch = file_patch(data["diff"].as_str().unwrap_or(""), path);
                let status = if patch.contains("\nnew file mode ") {
                    "A"
                } else if patch.contains("\ndeleted file mode ") {
                    "D"
                } else if patch.contains("\nrename from ") {
                    "R"
                } else {
                    "M"
                };
                Ok(git::ChangedFile {
                    path: path.into(),
                    status: f["status"].as_str().unwrap_or(status).into(),
                    additions: f["additions"].as_u64().and_then(|n| u32::try_from(n).ok()),
                    deletions: f["deletions"].as_u64().and_then(|n| u32::try_from(n).ok()),
                })
            })
            .collect()
    }
    async fn changes_data(&self, workspace_id: &str) -> Result<Value> {
        let link = self.owned_workspace(workspace_id)?;
        if link.task_id.is_none() {
            return Ok(json!({"diff":"","files":[],"revision":link.revision}));
        }
        let result=self.store.cloud_workspace_result(workspace_id,"review")?.context("Cloud changes have no recorded immutable review yet. Open the cloud review while its existing runtime is available; passive reads never wake a task.")?;
        ensure!(
            result["files"].is_array() && result["diff"].is_string(),
            "Cached cloud review content is unavailable; no live runtime was woken"
        );
        Ok(result)
    }
    pub async fn file_diff(&self, workspace_id: &str, path: &str) -> Result<String> {
        let data = self.changes_data(workspace_id).await?;
        if let Some(file) = data["files"]
            .as_array()
            .and_then(|fs| fs.iter().find(|f| f["path"] == path))
        {
            if let Some(diff) = file["diff"].as_str() {
                return Ok(diff.into());
            }
        }
        // The API returns a full patch. Split by file boundary without interpreting paths as shell syntax.
        let diff = data["diff"]
            .as_str()
            .context("Recorded cloud diff is unavailable")?;
        Ok(file_patch(diff, path))
    }
    pub async fn list_files(&self, workspace_id: &str) -> Result<Vec<String>> {
        let link = self.owned_workspace(workspace_id)?;
        if link.task_id.is_none() {
            return Ok(Vec::new());
        }
        let cached=self.store.cloud_workspace_result(workspace_id,"list")?.context("Cloud file index is not cached. Passive file lookup never starts or resumes a runtime.")?;
        let files = cached["files"]
            .as_array()
            .context("Cached cloud file index is unavailable")?;
        ensure!(files.len() <= 20000, "Cloud file index exceeds safe limits");
        let mut paths = Vec::new();
        for file in files {
            let path = file.as_str().context("Invalid cached cloud file path")?;
            ensure!(
                safe_relative_path(path),
                "Cloud file index contains an unsafe path"
            );
            paths.push(path.to_owned());
        }
        paths.sort();
        paths.dedup();
        Ok(paths)
    }

    pub async fn import_tasks(self: &Arc<Self>) -> Result<()> {
        let _import = self.import_gate.lock().await;
        let caps = self.capabilities().await?;
        let fingerprint = self.auth.fingerprint()?;
        let repositories = caps["repositories"]
            .as_array()
            .context("Cloud capabilities omitted authorized repositories")?;
        let mut local = HashMap::new();
        for repo in self.store.repos()? {
            if let Ok(url) = git::git(Path::new(&repo.path), &["remote", "get-url", "origin"]).await
            {
                if let Some(url) = repository_url(url.trim()) {
                    local.insert(url, repo);
                }
            }
        }
        // Before the list, which gives a task without a chat one of its own.
        for link in self.store.cloud_links()? {
            if link.fingerprint == fingerprint && self.find_given_up(&link).await.is_err() {
                log::warn!("Cloud could not say whether a given-up message arrived; importing tasks anyway");
            }
        }
        let mut listed = std::collections::HashSet::new();
        let mut refused = None;
        let mut cursor: Option<String> = None;
        loop {
            let path = cursor.as_ref().map_or_else(
                || "/v1/tasks?limit=100".into(),
                |c| format!("/v1/tasks?limit=100&cursor={}", http::segment(c)),
            );
            let page = self.read(&path, Some(&fingerprint)).await?;
            let tasks = page["tasks"]
                .as_array()
                .context("Cloud task list omitted tasks")?;
            for task in tasks {
                let id = task["id"].as_str().context("Cloud task omitted ID")?;
                uuid::Uuid::parse_str(id)?;
                listed.insert(id.to_owned());
                for link in self
                    .store
                    .cloud_links()?
                    .iter()
                    .filter(|l| l.fingerprint == fingerprint)
                {
                    self.reconcile_commands(link).await?;
                }
                let existing = self
                    .store
                    .cloud_links()?
                    .into_iter()
                    .find(|l| l.fingerprint == fingerprint && l.task_id.as_deref() == Some(id));
                if let Some(existing) = existing {
                    if let Some(session) = existing.session_id {
                        match self.connect(&session).await {
                            // Only this chat can't be read: the others still can.
                            Err(error) if http::code(&error).is_some() => {
                                refused.get_or_insert(error);
                            }
                            result => result?,
                        }
                    }
                    continue;
                }
                // Deleted already: some clouds go on listing it until its data is erased.
                if archive::is_deleted(task, crate::store::now()) {
                    continue;
                }
                let repository = repositories
                    .iter()
                    .find(|r| r["id"] == task["source"]["repositoryId"]);
                let Some((url, repo)) = repository
                    .and_then(|r| r["url"].as_str())
                    .and_then(repository_url)
                    .and_then(|url| local.get(&url).map(|r| (url, r)))
                else {
                    continue;
                };
                let revision = task["source"]["revision"]
                    .as_str()
                    .filter(|s| valid_sha(s))
                    .context("Invalid imported cloud revision")?;
                let wid = uuid::Uuid::new_v4().to_string();
                let state = archive::State::of(task, None);
                let workspace = Workspace {
                    id: wid.clone(),
                    repo_id: repo.id.clone(),
                    name: format!("Cloud · {}", &id[..8]),
                    // The cloud names no branch yet; the task's own one exists only once it is pushed.
                    branch: task["source"]["branch"]
                        .as_str()
                        .filter(|branch| workspace::valid_branch(branch))
                        .unwrap_or(&repo.default_branch)
                        .to_owned(),
                    base_branch: repo.default_branch.clone(),
                    path: format!("phantom://{wid}"),
                    status: state.status.into(),
                    created_at: crate::store::now(),
                    title: String::new(),
                    archived_at: state.archived_at,
                    delete_at: state.delete_at,
                    unread: false,
                };
                let session = Session {
                    id: uuid::Uuid::new_v4().to_string(),
                    workspace_id: wid.clone(),
                    agent_id: task["agent"]["family"]
                        .as_str()
                        .context("Imported task omitted agent family")?
                        .into(),
                    acp_session_id: None,
                    title: String::new(),
                    created_at: crate::store::now(),
                    model: task["agent"]["model"].as_str().map(str::to_owned),
                    effort: task["agent"]["effort"].as_str().map(str::to_owned),
                    parent_session_id: None,
                };
                let link = Link {
                    workspace_id: wid,
                    session_id: Some(session.id.clone()),
                    task_id: Some(id.into()),
                    fingerprint: fingerprint.clone(),
                    repository_id: task["source"]["repositoryId"].as_str().unwrap_or("").into(),
                    remote_url: url,
                    revision: revision.into(),
                    cursor: 0,
                    projection: json!({}),
                };
                ensure!(
                    self.auth.fingerprint()? == fingerprint,
                    "Cloud account changed during import"
                );
                self.store.cloud_create(&workspace, &link, Some(&session))?;
                self.emitter
                    .emit_remote(Event::WorkspaceAdded { workspace });
                self.emitter.emit_remote(Event::SessionAdded {
                    session: session.clone(),
                });
                self.connect(&session.id).await?;
            }
            let next = page["nextCursor"].as_str().map(str::to_owned);
            if next.is_none() {
                break;
            }
            ensure!(next != cursor, "Cloud task pagination made no progress");
            cursor = next;
        }
        self.look_for_missing(&fingerprint, &listed).await?;
        refused.map_or(Ok(()), Err)
    }
}
fn safe_relative_path(path: &str) -> bool {
    !path.is_empty()
        && path.len() < 4096
        && !path.starts_with('/')
        && !path.contains(['\0', '\\'])
        && path.split('/').all(|p| !matches!(p, "" | "." | ".."))
}
fn file_patch(diff: &str, path: &str) -> String {
    let mut sections = Vec::new();
    let mut section = String::new();
    for line in diff.lines() {
        if line.starts_with("diff --git ") && !section.is_empty() {
            sections.push(std::mem::take(&mut section));
        }
        section.push_str(line);
        section.push('\n');
    }
    if !section.is_empty() {
        sections.push(section);
    }
    sections
        .into_iter()
        .find(|section| {
            let new = section
                .lines()
                .find_map(|l| l.strip_prefix("+++ ").and_then(decode_git_path));
            let old = section
                .lines()
                .find_map(|l| l.strip_prefix("--- ").and_then(decode_git_path));
            let name = new.filter(|n| n != "/dev/null").or(old).or_else(|| {
                section
                    .lines()
                    .find_map(|line| line.strip_prefix("rename to ").and_then(decode_git_path))
            });
            if let Some(name) = name {
                return name
                    .strip_prefix("b/")
                    .or_else(|| name.strip_prefix("a/"))
                    .unwrap_or(&name)
                    == path;
            }
            // Binary patches have no ---/+++ lines; match the exact encoded header.
            let raw = format!("diff --git a/{path} b/{path}");
            let quoted = format!(
                "diff --git {} {}",
                encode_git_path(&format!("a/{path}")),
                encode_git_path(&format!("b/{path}"))
            );
            section
                .lines()
                .next()
                .is_some_and(|h| h == raw || h == quoted)
        })
        .unwrap_or_default()
}
fn decode_git_path(value: &str) -> Option<String> {
    if !value.starts_with('"') {
        return Some(value.split('\t').next()?.to_owned());
    }
    let mut bytes = value.as_bytes().iter().copied().skip(1);
    let mut out = Vec::new();
    loop {
        match bytes.next()? {
            b'"' => return String::from_utf8(out).ok(),
            b'\\' => match bytes.next()? {
                b'n' => out.push(b'\n'),
                b't' => out.push(b'\t'),
                b'r' => out.push(b'\r'),
                b'b' => out.push(8),
                b'f' => out.push(12),
                b'v' => out.push(11),
                b'a' => out.push(7),
                c @ b'0'..=b'7' => {
                    let b = bytes.next()?;
                    let d = bytes.next()?;
                    if !(b'0'..=b'7').contains(&b) || !(b'0'..=b'7').contains(&d) {
                        return None;
                    }
                    let n = (u16::from(c - b'0') * 64)
                        + (u16::from(b - b'0') * 8)
                        + u16::from(d - b'0');
                    out.push(u8::try_from(n).ok()?);
                }
                c @ (b'\\' | b'"') => out.push(c),
                _ => return None,
            },
            b => out.push(b),
        }
    }
}
fn encode_git_path(value: &str) -> String {
    let mut out = String::from("\"");
    for b in value.bytes() {
        match b {
            b'"' => out.push_str("\\\""),
            b'\\' => out.push_str("\\\\"),
            b'\n' => out.push_str("\\n"),
            b'\t' => out.push_str("\\t"),
            b'\r' => out.push_str("\\r"),
            32..=126 => out.push(char::from(b)),
            _ => out.push_str(&format!("\\{b:03o}")),
        }
    }
    out.push('"');
    out
}
fn definite_rejection(error: &anyhow::Error) -> bool {
    http::definite_rejection(error)
}
fn valid_sha(sha: &str) -> bool {
    sha.len() == 40
        && sha
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}
fn repository_url(remote: &str) -> Option<String> {
    let remote = remote.trim();
    let (host, path) = if let Some(rest) = remote.strip_prefix("git@") {
        let (host, path) = rest.split_once(':')?;
        (host.to_ascii_lowercase(), path.to_owned())
    } else {
        let url = reqwest::Url::parse(remote).ok()?;
        if !matches!(url.scheme(), "https" | "ssh")
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
            || url.port().is_some()
            || (!url.username().is_empty() && !(url.scheme() == "ssh" && url.username() == "git"))
        {
            return None;
        }
        (
            url.host_str()?.to_ascii_lowercase(),
            url.path().trim_start_matches('/').into(),
        )
    };
    let path = path
        .trim_end_matches('/')
        .strip_suffix(".git")
        .unwrap_or(path.trim_end_matches('/'));
    if host.is_empty()
        || !path.contains('/')
        || path
            .split('/')
            .any(|p| p.is_empty() || p == ".." || p == ".")
        || path.contains(['?', '#', '\\', '\r', '\n'])
    {
        return None;
    }
    Some(format!(
        "{host}/{}",
        if host == "github.com" {
            path.to_ascii_lowercase()
        } else {
            path.to_owned()
        }
    ))
}
