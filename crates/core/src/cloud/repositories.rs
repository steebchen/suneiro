//! Repository consent is a server capability, never inferred from local gh/git credentials.
use super::{repository_url, Cloud};
use anyhow::{Context, Result};
use serde_json::{json, Value};
use std::path::Path;
impl Cloud {
    pub async fn register_public_repository(&self, url: &str) -> Result<Value> {
        ensure_public_url(url)?;
        let canonical = repository_url(url).context("Invalid public GitHub repository URL")?;
        let normalized = format!("https://{canonical}");
        let fingerprint = self.auth.fingerprint()?;
        let caps = self.read("/v1/capabilities", Some(&fingerprint)).await?;
        anyhow::ensure!(caps["auth"]["nativeOwner"]==true,"Public repository onboarding requires verified native-owner authorization from the cloud service");
        anyhow::ensure!(
            caps["features"]["publicRepositories"] == true
                && caps["repositoryAccess"]["publicRegistration"] == true
                && caps["auth"]["capabilities"]
                    .as_array()
                    .is_some_and(|list| list.iter().any(|scope| scope == "repositories:write")),
            "Public repository onboarding is not authorized by this cloud service"
        );
        let key = format!(
            "public_repo_{}",
            super::auth::digest(&format!("{fingerprint}\n{normalized}"))
        );
        let response = super::http::request(
            &self.client,
            &self.auth,
            reqwest::Method::POST,
            "/v1/repositories/public",
            Some(&json!({"url":normalized})),
            Some(&key),
            Some(&fingerprint),
        )
        .await?;
        let repository = &response["repository"];
        let id = repository["id"]
            .as_str()
            .context("Public repository registration omitted ID")?;
        anyhow::ensure!(
            id.strip_prefix("github_")
                .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
                && repository["visibility"] == "public",
            "Server did not confirm an immutable public GitHub repository identity"
        );
        let confirmed = repository["url"]
            .as_str()
            .context("Public repository registration omitted canonical URL")?;
        ensure_public_url(confirmed)?;
        anyhow::ensure!(repository_url(confirmed).as_deref().is_some_and(|url|url.eq_ignore_ascii_case(&canonical)),"GitHub resolved a different canonical repository URL; review its canonical origin before creating a cloud task");
        Ok(response)
    }
    pub async fn repository_access(&self, repo_id: &str) -> Result<Value> {
        let repo = self.store.repo(repo_id)?;
        if !self.account().connected {
            return Ok(
                json!({"provider":"github","available":false,"status":"disconnected","reason":"Sign in to cloud to check repository authorization","connectUrl":null}),
            );
        }
        let remote =
            crate::git::git(Path::new(&repo.path), &["remote", "get-url", "origin"]).await?;
        let origin = repository_url(remote.trim())
            .context("Repository origin is not a supported secret-free remote")?;
        let caps = self.capabilities().await?;
        let pending = self.pending_repository_connection()?;
        let broker_ready = caps["auth"]["nativeOwner"] == true
            && caps["features"]["repositoryConnections"] == true
            && caps["repositoryAccess"]["connect"]["available"] == true
            && caps["repositoryAccess"]["connect"]["origin"]
                .as_str()
                .is_some();
        let authorized = caps["repositories"].as_array().and_then(|repos| {
            repos.iter().find(|r| {
                r["url"]
                    .as_str()
                    .and_then(repository_url)
                    .is_some_and(|url| {
                        url == origin
                            || url.starts_with("github.com/")
                                && origin.starts_with("github.com/")
                                && url.eq_ignore_ascii_case(&origin)
                    })
            })
        });
        if let Some(repository) = authorized {
            if repository["visibility"] != "private"
                || broker_ready
                    && caps["features"]["privateRepositories"] == true
                    && repository["permissions"]
                        .as_array()
                        .is_some_and(|p| p.iter().any(|p| p == "read"))
            {
                return Ok(
                    json!({"provider":"github","available":true,"status":"authorized","reason":null,"connectUrl":null,"repositoryId":repository["id"],"permissions":repository["permissions"],"pendingConnection":pending}),
                );
            }
        }
        // Offered for public registration only when the service doesn't already list it as private.
        let public_url = authorized
            .is_none()
            .then(|| format!("https://{origin}"))
            .filter(|url| ensure_public_url(url).is_ok());
        Ok(
            json!({"provider":"github","available":broker_ready,"status":if broker_ready{"authorizationRequired"}else{"unavailable"},"reason":if broker_ready{"Suneiro Cloud needs access to this repository on GitHub."}else{"Private repositories can't be connected on this service yet."},"connectUrl":null,"repositoryUrl":public_url,"pendingConnection":pending}),
        )
    }
    pub async fn connect_repository(&self, repo_id: &str) -> Result<String> {
        self.store.repo(repo_id)?;
        let result = self
            .begin_repository_connection(vec!["read".into()], None)
            .await?;
        result["consentUrl"]
            .as_str()
            .map(str::to_owned)
            .context("Approved broker consent URL was not returned")
    }
}

pub(super) fn ensure_public_url(value: &str) -> Result<()> {
    let url = reqwest::Url::parse(value)
        .context("A canonical HTTPS GitHub repository URL is required")?;
    anyhow::ensure!(
        url.scheme() == "https"
            && url.host_str() == Some("github.com")
            && url.username().is_empty()
            && url.password().is_none()
            && url.port().is_none()
            && url.query().is_none()
            && url.fragment().is_none(),
        "Public repository registration accepts only secret-free HTTPS github.com URLs"
    );
    let parts: Vec<_> = url.path().trim_matches('/').split('/').collect();
    anyhow::ensure!(
        parts.len() == 2
            && parts.iter().all(|part| !part.is_empty()
                && !matches!(*part, "." | "..")
                && part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))),
        "Public repository URL must identify exactly one GitHub owner/repository"
    );
    Ok(())
}
