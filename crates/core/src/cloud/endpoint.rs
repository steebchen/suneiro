//! Which deployment's cloud chats this app shows, and the one-time move from
//! staging to production. Accounts belong to one deployment: a session, a task or
//! a cached chat of one endpoint is never sent to or listed under another.
use super::{auth, Cloud, CloudAccount, CloudConfig, TokenVault, DEFAULT_CLOUD_ENDPOINT};
use crate::{Event, Store, Workspace};
use anyhow::Result;

/// The default endpoint of builds up to v0.12.0. Still reachable for development
/// (`SUNEIRO_CLOUD_ENDPOINT` at build time, or Advanced connection settings).
pub const STAGING_CLOUD_ENDPOINT: &str = "https://cloud.suneiro.com";

/// Shown to everybody who used an account on staging, until they sign in. Some were
/// signed out before the move, or have a production account that staging refused:
/// the text has to be true for them too.
const MOVED: &str = "Suneiro Cloud has moved, and accounts from the earlier version don't work here. Sign in with your app.suneiro.com account, or create one. Earlier Cloud chats are no longer listed; agents and chats on your Mac are unchanged.";

/// Leaves staging once per install: a saved staging endpoint goes back to the
/// default and the staging session is removed from the credential store. Nothing
/// is sent anywhere. An endpoint saved after this move is a deliberate choice.
pub(super) fn leave_staging(store: &Store, vault: &dyn TokenVault) -> Result<()> {
    if CloudConfig::default().endpoint == DEFAULT_CLOUD_ENDPOINT
        || store.setting("cloud_default_endpoint")?.as_deref() == Some(DEFAULT_CLOUD_ENDPOINT)
    {
        return Ok(());
    }
    let saved = store
        .setting("cloud_config")?
        .and_then(|s| serde_json::from_str::<CloudConfig>(&s).ok())
        .map(|c| c.endpoint)
        .filter(|e| !e.is_empty());
    let on_staging = saved
        .as_deref()
        .is_none_or(|e| e.trim_end_matches('/') == STAGING_CLOUD_ENDPOINT);
    let mut notify = false;
    if on_staging {
        let namespace = auth::namespace(&CloudConfig {
            endpoint: STAGING_CLOUD_ENDPOINT.into(),
        });
        let is_staging = |key: &str| -> Result<bool> {
            Ok(store.setting(key)?.as_deref() == Some(namespace.as_str()))
        };
        // Sign-in, sign-up and a developer key write this marker before the answer is
        // known, and signing out empties it. Without it, no account was tried here,
        // except on the older builds below.
        let tried_account = store.setting("cloud_auth_namespace")?.is_some();
        let mut signed_in = is_staging("cloud_auth_namespace")?;
        // Older builds loaded a saved endpoint's credential without this marker.
        if !signed_in && saved.is_some() && !is_staging("cloud_config_discovered")? {
            signed_in = !matches!(vault.load(&namespace), Ok(None));
        }
        if signed_in && vault.remove(&namespace).is_err() {
            // Unused from here on: credentials are looked up per endpoint.
            log::warn!(
                "Could not remove the previous Suneiro Cloud session from the credential store"
            );
        }
        notify = tried_account || signed_in || !store.cloud_links()?.is_empty();
    }
    store.cloud_left_staging(on_staging, notify, DEFAULT_CLOUD_ENDPOINT)
}

impl Cloud {
    pub fn account(&self) -> CloudAccount {
        let mut account = self.auth.account();
        if !account.connected
            && account.endpoint == DEFAULT_CLOUD_ENDPOINT
            && matches!(self.store.setting("cloud_moved"), Ok(Some(_)))
        {
            account.notice = Some(MOVED.into());
        }
        account
    }
    /// Files the signed-in account under its endpoint, which makes its cached chats visible.
    pub(super) fn remember_account(&self) -> Result<()> {
        let Some((fingerprint, endpoint)) = self.auth.identity() else {
            return Ok(());
        };
        let before = self.store.workspaces()?;
        self.store.cloud_remember_account(&fingerprint, &endpoint)?;
        self.emit_listed(&before)
    }
    /// Tells the UI which cloud chats appeared or disappeared with the endpoint.
    pub(super) fn emit_listed(&self, before: &[Workspace]) -> Result<()> {
        let after = self.store.workspaces()?;
        let missing = |from: &[Workspace], id: &str| !from.iter().any(|w| w.id == id);
        for workspace in before.iter().filter(|w| missing(&after, &w.id)) {
            // Only takes it off the lists; the cached task itself is untouched.
            self.emitter.emit_remote(Event::WorkspaceStatus {
                workspace_id: workspace.id.clone(),
                status: "archived".into(),
            });
        }
        for workspace in after.iter().filter(|w| missing(before, &w.id)) {
            self.emitter.emit_remote(Event::WorkspaceAdded {
                workspace: workspace.clone(),
            });
            for session in self.store.sessions(&workspace.id)? {
                self.emitter.emit_remote(Event::SessionAdded { session });
            }
        }
        Ok(())
    }
}
