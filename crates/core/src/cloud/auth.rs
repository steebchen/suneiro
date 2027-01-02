//! Suneiro Cloud accounts: the login that the browser sign-in brings (`browser_sign_in.rs`),
//! refreshed and revoked at the deployment's own Ploy Auth (`/_ploy/auth`). Secrets never
//! enter the database or frontend.
use super::{
    browser_sign_in::{CLIENT_ID, TOKEN_PATH},
    CloudAccount, CloudConfig,
};
use anyhow::{bail, Context, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use parking_lot::Mutex;
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};
use std::time::{SystemTime, UNIX_EPOCH};

pub trait TokenVault: Send + Sync {
    fn load(&self, key: &str) -> Result<Option<String>>;
    fn save(&self, key: &str, secret: &str) -> Result<()>;
    fn remove(&self, key: &str) -> Result<()>;
}

pub struct NativeVault;
impl NativeVault {
    fn entry(key: &str) -> Result<keyring::Entry> {
        Ok(keyring::Entry::new(&crate::storage::keychain_service("cloud"), key)?)
    }
}
impl TokenVault for NativeVault {
    fn load(&self, key: &str) -> Result<Option<String>> {
        match Self::entry(key)?.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => bail!("OS credential store unavailable; unlock it before connecting cloud"),
        }
    }
    fn save(&self, key: &str, secret: &str) -> Result<()> {
        Self::entry(key)?
            .set_password(secret)
            .map_err(|_| anyhow::anyhow!("Could not save cloud credentials in OS credential store"))
    }
    fn remove(&self, key: &str) -> Result<()> {
        match Self::entry(key)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => bail!("Could not remove cloud credentials from OS credential store"),
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct Credential {
    access: String,
    refresh: Option<String>,
    expires: u64,
    subject: String,
    #[serde(default)]
    email: Option<String>,
}

pub struct Auth {
    client: Client,
    config: Mutex<CloudConfig>,
    credential: Mutex<Option<Credential>>,
    vault: Arc<dyn TokenVault>,
    gate: tokio::sync::Mutex<()>,
    generation: AtomicU64,
    error: Mutex<Option<String>>,
}

pub fn validate_url(value: &str) -> Result<Url> {
    let url = Url::parse(value).context("Invalid cloud URL")?;
    let loopback = url.host_str().is_some_and(|h| {
        h.trim_matches(['[', ']'])
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
    });
    if !(url.scheme() == "https" || url.scheme() == "http" && loopback)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.host_str().is_none()
    {
        bail!("Cloud URLs require HTTPS (HTTP is allowed only for loopback development), without credentials, query or fragment");
    }
    Ok(url)
}

pub fn digest(value: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(value.as_bytes()))
}
pub(super) fn namespace(config: &CloudConfig) -> String {
    key(config)
}
fn key(config: &CloudConfig) -> String {
    digest(&format!("ploy-auth\n{}", config.endpoint))
}
fn seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
/// The deployment's Ploy Auth URL for `path`, e.g. `/token`.
pub fn auth_url(config: &CloudConfig, path: &str) -> Result<String> {
    validate_url(&config.endpoint)?;
    Ok(format!(
        "{}/_ploy/auth{path}",
        config.endpoint.trim_end_matches('/')
    ))
}
/// Expiry of a Ploy Auth access token. It is a JWT; only `exp` is read, the
/// server checks the signature and the session on every request.
fn token_expiry(token: &str) -> Option<u64> {
    let mut parts = token.split('.');
    let (_, payload, _) = (parts.next()?, parts.next()?, parts.next()?);
    if parts.next().is_some() {
        return None;
    }
    let claims: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).ok()?).ok()?;
    claims["exp"].as_u64().filter(|exp| *exp > seconds())
}
/// The exchange has no certain result, so it is never sent again.
const UNFINISHED: &str = "Sign-in didn't finish. Click Sign in to try again.";

impl Auth {
    #[cfg(test)]
    pub fn new(client: Client, config: CloudConfig, vault: Arc<dyn TokenVault>) -> Self {
        Self::with_saved_credentials(client, config, vault, true)
    }
    pub(super) fn with_saved_credentials(
        client: Client,
        config: CloudConfig,
        vault: Arc<dyn TokenVault>,
        load_credentials: bool,
    ) -> Self {
        let loaded = if !load_credentials || config.endpoint.is_empty() {
            Ok(None)
        } else {
            vault.load(&key(&config)).and_then(|v| {
                v.map(|s| {
                    serde_json::from_str::<Credential>(&s)
                        .context("Invalid stored cloud credential")
                })
                .transpose()
            })
        };
        let (credential, error) = match loaded {
            Ok(c) => (c, None),
            Err(_) => (
                None,
                Some("Cloud credentials unavailable; sign in again".into()),
            ),
        };
        Self {
            client,
            config: Mutex::new(config),
            credential: Mutex::new(credential),
            vault,
            gate: tokio::sync::Mutex::new(()),
            generation: AtomicU64::new(0),
            error: Mutex::new(error),
        }
    }
    pub fn config(&self) -> CloudConfig {
        self.config.lock().clone()
    }
    pub fn account(&self) -> CloudAccount {
        let config = self.config();
        let credential = self.credential.lock();
        CloudAccount {
            configured: !config.endpoint.is_empty(),
            connected: credential.is_some(),
            endpoint: config.endpoint,
            subject: credential
                .as_ref()
                .map(|c| c.email.clone().unwrap_or_else(|| c.subject.clone())),
            error: self.error.lock().clone(),
            notice: None,
        }
    }
    /// The signed-in account's fingerprint and the endpoint it belongs to.
    pub(super) fn identity(&self) -> Option<(String, String)> {
        let config = self.config();
        let subject = self.credential.lock().as_ref()?.subject.clone();
        let fingerprint = digest(&format!("{}\n{}", key(&config), subject));
        Some((fingerprint, config.endpoint))
    }
    pub fn fingerprint(&self) -> Result<String> {
        let subject = self
            .credential
            .lock()
            .as_ref()
            .map(|c| c.subject.clone())
            .context("Connect a cloud account first")?;
        Ok(digest(&format!("{}\n{}", key(&self.config()), subject)))
    }
    pub fn change_config(&self, config: CloudConfig) {
        let mut current = self.credential.lock();
        self.generation.fetch_add(1, Ordering::SeqCst);
        *self.config.lock() = config;
        *current = None;
        *self.error.lock() = None;
    }
    /// Whatever was signing in or refreshing until now can't store a login any more.
    pub(super) fn next_generation(&self) -> u64 {
        let _current = self.credential.lock();
        self.generation.fetch_add(1, Ordering::SeqCst) + 1
    }
    /// The account that is signed in, by its fingerprint, with the generation. Waits for a login that is being renewed or exchanged, when
    /// there is none for a moment. Neither is enough alone: the generation already changes when a sign-in begins, not when its account comes.
    pub(super) async fn owner(&self) -> Option<(String, u64)> {
        let _guard = self.gate.lock().await;
        let credential = self.credential.lock();
        let subject = &credential.as_ref()?.subject;
        let fingerprint = digest(&format!("{}\n{}", key(&self.config()), subject));
        Some((fingerprint, self.generation.load(Ordering::SeqCst)))
    }
    pub(super) fn is_current(&self, generation: u64) -> bool {
        self.generation.load(Ordering::SeqCst) == generation
    }
    fn commit(&self, credential: Credential, generation: u64, config: &CloudConfig) -> Result<()> {
        // Serialize commits against sign-out/config changes as well as refresh callers.
        let mut current = self.credential.lock();
        if self.generation.load(Ordering::SeqCst) != generation {
            bail!("Cloud sign-in was cancelled or configuration changed");
        }
        self.vault
            .save(&key(config), &serde_json::to_string(&credential)?)?;
        *current = Some(credential);
        *self.error.lock() = None;
        Ok(())
    }
    pub async fn token(&self) -> Result<String> {
        let _guard = self.gate.lock().await;
        let config = self.config();
        let generation = self.generation.load(Ordering::SeqCst);
        let credential = self
            .credential
            .lock()
            .clone()
            .context("Connect a cloud account first")?;
        if credential.refresh.is_none() || credential.expires > seconds() + 60 {
            return Ok(credential.access);
        }
        let refresh = credential
            .refresh
            .clone()
            .context("Cloud sign-in expired")?;
        {
            let mut current = self.credential.lock();
            if generation != self.generation.load(Ordering::SeqCst) || current.is_none() {
                bail!("Cloud sign-in changed before refresh");
            }
            // Rotation is a one-shot operation. Consume durably BEFORE dispatch:
            // a lost response or process crash must never replay the old refresh token.
            self.vault.remove(&key(&config))?;
            *current = None;
        }
        let result = async {
            let response = self
                .client
                .post(auth_url(&config, "/token")?)
                .json(&json!({"grant_type": "refresh_token", "refresh_token": refresh}))
                .send()
                .await
                .map_err(|_| anyhow::anyhow!("Cloud refresh acknowledgement uncertain; sign in again, nothing was retried"))?;
            if !response.status().is_success() {
                bail!("Cloud sign-in expired; sign in again");
            }
            let data = super::http::read_json(response).await?;
            let next = session(&data["session"], credential.subject.clone(), credential.email.clone())?;
            self.commit(next.clone(), generation, &config)?;
            Ok(next.access)
        }
        .await;
        if result.is_err() && generation == self.generation.load(Ordering::SeqCst) {
            *self.error.lock() = Some("Cloud sign-in expired; sign in again.".into());
        }
        result
    }
    pub async fn connect_key(&self, token: &str) -> Result<()> {
        let _guard = self.gate.lock().await;
        if token.trim().is_empty() || token.contains(['\r', '\n']) {
            bail!("A tenant-scoped Suneiro Cloud key is required");
        }
        let config = self.config();
        validate_url(&config.endpoint)?;
        let generation = self.next_generation();
        let response = self
            .client
            .get(format!("{}/v1/capabilities", config.endpoint))
            .bearer_auth(token)
            .send()
            .await
            .context("Cloud key verification failed")?;
        if !response.status().is_success() {
            bail!(
                "Suneiro Cloud rejected this key (HTTP {})",
                response.status().as_u16()
            );
        }
        let data: Value = super::http::read_json(response).await?;
        let tenant = data
            .pointer("/auth/tenantId")
            .and_then(Value::as_str)
            .context("Capabilities omitted tenant identity")?;
        let key_id = data
            .pointer("/auth/keyId")
            .and_then(Value::as_str)
            .context("Capabilities omitted key identity")?;
        self.commit(
            Credential {
                access: token.to_owned(),
                refresh: None,
                expires: u64::MAX,
                subject: format!("key:{tenant}:{key_id}"),
                email: None,
            },
            generation,
            &config,
        )
    }
    pub fn sign_out(&self) -> Result<()> {
        let (credential, config) = {
            let mut current = self.credential.lock();
            self.generation.fetch_add(1, Ordering::SeqCst);
            let config = self.config();
            let removed = current.take();
            self.vault.remove(&key(&config))?;
            (removed, config)
        };
        *self.error.lock() = None;
        if let Some(refresh) = credential.and_then(|credential| credential.refresh) {
            self.revoke(&config, refresh);
        }
        Ok(())
    }
    /// Ends a login at the deployment, without waiting for it.
    fn revoke(&self, config: &CloudConfig, refresh: String) {
        if let (Ok(runtime), Ok(url)) = (
            tokio::runtime::Handle::try_current(),
            auth_url(config, "/token/revoke"),
        ) {
            let client = self.client.clone();
            runtime.spawn(async move {
                let _ = client
                    .post(url)
                    .json(&json!({"token": refresh}))
                    .send()
                    .await;
            });
        }
    }
    /// Trades the browser's code for a login and keeps it. Asked once: a code works once.
    pub(super) async fn exchange(
        &self,
        code: &str,
        verifier: &str,
        redirect: &str,
        config: &CloudConfig,
        generation: u64,
    ) -> Result<()> {
        let _guard = self.gate.lock().await;
        if !self.is_current(generation) || self.config() != *config {
            bail!("Sign-in was cancelled.");
        }
        let response = self
            .client
            .post(format!(
                "{}{TOKEN_PATH}",
                config.endpoint.trim_end_matches('/')
            ))
            .json(&json!({
                "grant_type": "authorization_code",
                "client_id": CLIENT_ID,
                "redirect_uri": redirect,
                "code": code,
                "code_verifier": verifier,
            }))
            .send()
            .await
            .map_err(|_| anyhow::anyhow!(UNFINISHED))?;
        if response.status().as_u16() == 503 {
            bail!("Suneiro Cloud is temporarily unavailable. Try again in a moment.");
        }
        if !response.status().is_success() {
            bail!(UNFINISHED);
        }
        let data = super::http::read_json(response)
            .await
            .map_err(|_| anyhow::anyhow!(UNFINISHED))?;
        let kept = data["subject"]
            .as_str()
            .filter(|id| !id.is_empty() && id.len() <= 512)
            .context(UNFINISHED)
            .and_then(|subject| {
                let email = data["email"].as_str().map(str::to_owned);
                session(&data, subject.to_owned(), email).map_err(|_| anyhow::anyhow!(UNFINISHED))
            })
            .and_then(|credential| self.commit(credential, generation, config));
        if kept.is_err() {
            // Nobody uses this login: it must not stay open at the deployment.
            if let Some(refresh) = data["refreshToken"].as_str().filter(|s| !s.is_empty()) {
                self.revoke(config, refresh.to_owned());
            }
        }
        kept
    }
}

fn session(value: &Value, subject: String, email: Option<String>) -> Result<Credential> {
    let access = value["accessToken"]
        .as_str()
        .filter(|s| !s.is_empty())
        .context("Sign-in response omitted the access token")?
        .to_owned();
    let refresh = value["refreshToken"]
        .as_str()
        .filter(|s| !s.is_empty())
        .context("Sign-in response omitted the refresh token")?
        .to_owned();
    let expires = token_expiry(&access).context("Invalid access token lifetime")?;
    Ok(Credential {
        access,
        refresh: Some(refresh),
        expires,
        subject,
        email,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn url_policy() {
        for url in [
            "http://api.example.com",
            "https://user:pass@api.example.com",
            "https://api.example.com?q=s",
            "file:///tmp/a",
            "http://localhost:9000",
        ] {
            assert!(validate_url(url).is_err(), "{url}");
        }
        for url in [
            "https://api.example.com",
            "http://127.0.0.1:9000",
            "http://[::1]:9000",
        ] {
            assert!(validate_url(url).is_ok(), "{url}");
        }
    }
    #[test]
    fn token_expiry_reads_only_a_future_exp() {
        let token = |claims: Value| {
            format!(
                "eyJhbGciOiJIUzI1NiJ9.{}.sig",
                URL_SAFE_NO_PAD.encode(claims.to_string())
            )
        };
        let future = seconds() + 3600;
        assert_eq!(token_expiry(&token(json!({"exp": future}))), Some(future));
        assert_eq!(token_expiry(&token(json!({"exp": 1}))), None);
        assert_eq!(token_expiry(&token(json!({}))), None);
        assert_eq!(token_expiry("not-a-jwt"), None);
        assert_eq!(
            token_expiry(&format!("{}.extra", token(json!({"exp": future})))),
            None
        );
    }
}
