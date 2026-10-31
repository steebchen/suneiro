//! Native public-client OAuth. Secrets never enter the database or frontend.
use super::{CloudAccount, CloudConfig};
use anyhow::{bail, Context, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use parking_lot::Mutex;
use rand::{rngs::OsRng, RngCore};
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub trait TokenVault: Send + Sync {
    fn load(&self, key: &str) -> Result<Option<String>>;
    fn save(&self, key: &str, secret: &str) -> Result<()>;
    fn remove(&self, key: &str) -> Result<()>;
}

pub struct NativeVault;
impl TokenVault for NativeVault {
    fn load(&self, key: &str) -> Result<Option<String>> {
        match keyring::Entry::new("com.suneiro.desktop.cloud", key)?.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => bail!("OS credential store unavailable; unlock it before connecting cloud"),
        }
    }
    fn save(&self, key: &str, secret: &str) -> Result<()> {
        keyring::Entry::new("com.suneiro.desktop.cloud", key)?
            .set_password(secret)
            .map_err(|_| anyhow::anyhow!("Could not save cloud credentials in OS credential store"))
    }
    fn remove(&self, key: &str) -> Result<()> {
        match keyring::Entry::new("com.suneiro.desktop.cloud", key)?.delete_credential() {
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
}

pub struct Auth {
    client: Client,
    config: Mutex<CloudConfig>,
    credential: Mutex<Option<Credential>>,
    vault: Arc<dyn TokenVault>,
    gate: tokio::sync::Mutex<()>,
    generation: AtomicU64,
    scopes: Mutex<String>,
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

pub fn validate_client_id(value: &str) -> Result<()> {
    if value.is_empty()
        || value.len() > 128
        || !value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        bail!("Invalid native OAuth client ID");
    }
    Ok(())
}
pub fn digest(value: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(value.as_bytes()))
}
pub(super) fn namespace(config: &CloudConfig) -> String {
    key(config)
}
fn key(config: &CloudConfig) -> String {
    digest(&format!(
        "{}\n{}\n{}",
        config.endpoint, config.issuer, config.client_id
    ))
}
fn seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
fn random() -> String {
    let mut b = [0u8; 32];
    OsRng.fill_bytes(&mut b);
    URL_SAFE_NO_PAD.encode(b)
}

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
                Some(
                    "Cloud credentials unavailable; reconnect using the OS credential store".into(),
                ),
            ),
        };
        Self {
            client,
            config: Mutex::new(config),
            credential: Mutex::new(credential),
            vault,
            gate: tokio::sync::Mutex::new(()),
            generation: AtomicU64::new(0),
            scopes: Mutex::new("openid profile email phantom".into()),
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
            subject: credential.as_ref().map(|c| c.subject.clone()),
            error: self.error.lock().clone(),
        }
    }
    pub(super) fn set_scopes(&self, advertised: &[String]) -> Result<()> {
        if !advertised.iter().any(|scope| scope == "phantom") {
            bail!("Native client registration lacks phantom scope");
        }
        let requested: Vec<_> = ["openid", "profile", "email", "phantom"]
            .into_iter()
            .filter(|scope| advertised.iter().any(|allowed| allowed == scope))
            .collect();
        *self.scopes.lock() = requested.join(" ");
        Ok(())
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
        self.generation.fetch_add(1, Ordering::SeqCst);
        *self.config.lock() = config;
        *self.credential.lock() = None;
        *self.error.lock() = None;
        *self.scopes.lock() = "openid profile email phantom".into();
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
        let refresh = credential.refresh.context("Cloud sign-in expired")?;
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
        let result=async {
            let response=self.client.post(format!("{}/oauth/native/token",config.issuer)).form(&[("grant_type","refresh_token"),("client_id",&config.client_id),("refresh_token",&refresh)]).send().await.map_err(|_|anyhow::anyhow!("Cloud refresh acknowledgement uncertain; sign in again, nothing was retried"))?;
            let next=self.read_token(response,&config).await?;
            if next.subject!=credential.subject {bail!("Cloud refresh changed account identity; reconnect explicitly");}
            self.commit(next.clone(),generation,&config)?;Ok(next.access)
        }.await;
        if result.is_err() && generation == self.generation.load(Ordering::SeqCst) {
            *self.error.lock()=Some("Cloud refresh was not confirmed; sign in again. A rotating refresh token is never retried.".into());
        }
        result
    }
    async fn read_token(
        &self,
        response: reqwest::Response,
        config: &CloudConfig,
    ) -> Result<Credential> {
        if !response.status().is_success() {
            bail!(
                "Native OAuth token exchange rejected (HTTP {}); sign in again",
                response.status().as_u16()
            );
        }
        let data: Value = super::http::read_json(response).await?;
        let access = data["access_token"]
            .as_str()
            .filter(|s| !s.is_empty())
            .context("OAuth response omitted access token")?
            .to_owned();
        let refresh = data["refresh_token"]
            .as_str()
            .filter(|s| !s.is_empty())
            .context("OAuth response omitted rotating refresh token")?
            .to_owned();
        if !data["scope"]
            .as_str()
            .unwrap_or("")
            .split_whitespace()
            .any(|s| s == "phantom")
        {
            bail!("OAuth grant lacks phantom scope");
        }
        let expires = data["expires_in"]
            .as_u64()
            .filter(|n| *n > 0 && *n <= 600)
            .context("Invalid OAuth access token lifetime")?;
        let response = self
            .client
            .get(format!("{}/oauth/native/userinfo", config.issuer))
            .bearer_auth(&access)
            .send()
            .await
            .context("Cloud identity verification failed")?;
        if !response.status().is_success() {
            bail!("Native OAuth identity rejected");
        }
        let identity: Value = super::http::read_json(response).await?;
        if identity["aud"].as_str() != Some(config.client_id.as_str())
            || identity["client_id"].as_str() != Some(config.client_id.as_str())
            || !identity["scope"]
                .as_str()
                .unwrap_or("")
                .split_whitespace()
                .any(|s| s == "phantom")
        {
            bail!("Native OAuth identity audience/client/scope mismatch");
        }
        let subject = identity["sub"]
            .as_str()
            .filter(|s| !s.is_empty())
            .context("OAuth identity omitted subject")?
            .to_owned();
        Ok(Credential {
            access,
            refresh: Some(refresh),
            expires: seconds().saturating_add(expires),
            subject,
        })
    }
    pub async fn connect_key(&self, token: &str) -> Result<()> {
        let _guard = self.gate.lock().await;
        if token.trim().is_empty() || token.contains(['\r', '\n']) {
            bail!("A tenant-scoped Phantom key is required");
        }
        let config = self.config();
        validate_url(&config.endpoint)?;
        let generation = self.generation.load(Ordering::SeqCst);
        let response = self
            .client
            .get(format!("{}/v1/capabilities", config.endpoint))
            .bearer_auth(token)
            .send()
            .await
            .context("Cloud key verification failed")?;
        if !response.status().is_success() {
            bail!(
                "Phantom rejected this tenant key (HTTP {})",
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
            },
            generation,
            &config,
        )
    }
    pub fn sign_out(&self) -> Result<()> {
        let credential = {
            let mut current = self.credential.lock();
            self.generation.fetch_add(1, Ordering::SeqCst);
            let removed = current.take();
            self.vault.remove(&key(&self.config()))?;
            removed
        };
        *self.error.lock() = None;
        if let (Some(credential), Ok(runtime)) = (credential, tokio::runtime::Handle::try_current())
        {
            if let Some(refresh) = credential.refresh {
                let client = self.client.clone();
                let config = self.config();
                runtime.spawn(async move {
                    let _ = client
                        .post(format!("{}/oauth/native/revoke", config.issuer))
                        .form(&[("client_id", config.client_id), ("token", refresh)])
                        .send()
                        .await;
                });
            }
        }
        Ok(())
    }
    pub async fn sign_in(
        self: &Arc<Self>,
        done: impl Fn(Result<()>) + Send + 'static,
    ) -> Result<String> {
        let config = self.config();
        validate_url(&config.endpoint)?;
        validate_url(&config.issuer)?;
        validate_client_id(&config.client_id)?;
        let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await?;
        let redirect = format!(
            "http://127.0.0.1:{}/callback",
            listener.local_addr()?.port()
        );
        let state = random();
        let verifier = random();
        let mut authorize = Url::parse(&format!("{}/oauth/native/authorize", config.issuer))?;
        authorize.query_pairs_mut().extend_pairs([
            ("response_type", "code"),
            ("client_id", &config.client_id),
            ("redirect_uri", &redirect),
            ("state", &state),
            ("code_challenge", &digest(&verifier)),
            ("code_challenge_method", "S256"),
            ("scope", &self.scopes.lock().clone()),
        ]);
        let generation = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        let auth = self.clone();
        tokio::spawn(async move {
            let result = tokio::time::timeout(Duration::from_secs(180), async {
                loop {
                    if generation != auth.generation.load(Ordering::SeqCst) { bail!("Cloud sign-in cancelled"); }
                    let (mut stream, peer) = listener.accept().await?;
                    if !peer.ip().is_loopback() { continue; }
                    let mut bytes = Vec::new();
                    let read = tokio::time::timeout(Duration::from_secs(5), async {
                        while bytes.len() < 8192 && !bytes.ends_with(b"\r\n\r\n") {
                            let mut one = [0u8; 1]; if stream.read(&mut one).await? == 0 { break; } bytes.push(one[0]);
                        }
                        Ok::<_, std::io::Error>(())
                    }).await;
                    let code = if matches!(read, Ok(Ok(()))) { callback(&bytes, &state, &redirect) } else { None };
                    let reply = if code.is_some() { "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nSign-in received. Return to Suneiro." } else { "HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\nInvalid sign-in callback." };
                    let _ = tokio::time::timeout(Duration::from_secs(2), stream.write_all(reply.as_bytes())).await;
                    let Some(code) = code else { continue; };
                    let _guard = auth.gate.lock().await;
                    if generation != auth.generation.load(Ordering::SeqCst) { bail!("Cloud sign-in cancelled"); }
                    let response = auth.client.post(format!("{}/oauth/native/token", config.issuer)).form(&[
                        ("grant_type", "authorization_code"), ("client_id", &config.client_id), ("redirect_uri", &redirect), ("code", &code), ("code_verifier", &verifier),
                    ]).send().await.context("Native OAuth exchange failed")?;
                    let credential = auth.read_token(response, &config).await?;
                    auth.commit(credential, generation, &config)?;
                    return Ok(());
                }
            }).await.unwrap_or_else(|_| Err(anyhow::anyhow!("Cloud sign-in timed out; try again")));
            if result.is_err() && generation == auth.generation.load(Ordering::SeqCst) {
                *auth.error.lock() = Some("Cloud sign-in failed or expired; try again".into());
            }
            done(result);
        });
        Ok(authorize.to_string())
    }
}

fn callback(bytes: &[u8], state: &str, redirect: &str) -> Option<String> {
    let text = std::str::from_utf8(bytes).ok()?;
    if !text.ends_with("\r\n\r\n") {
        return None;
    }
    let mut parts = text.lines().next()?.split_whitespace();
    if parts.next()? != "GET" {
        return None;
    }
    let target = parts.next()?;
    if !target.starts_with("/callback?") || parts.next()? != "HTTP/1.1" || parts.next().is_some() {
        return None;
    }
    let base = Url::parse(redirect).ok()?;
    let url = base.join(target).ok()?;
    if url.path() != "/callback" || url.fragment().is_some() {
        return None;
    }
    let pairs: Vec<_> = url.query_pairs().collect();
    let states: Vec<_> = pairs.iter().filter(|(k, _)| k == "state").collect();
    let codes: Vec<_> = pairs.iter().filter(|(k, _)| k == "code").collect();
    if states.len() != 1
        || codes.len() != 1
        || states[0].1.as_ref() != state
        || codes[0].1.is_empty()
        || pairs.iter().any(|(k, _)| k == "error")
    {
        return None;
    }
    Some(codes[0].1.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn url_policy_and_callback_binding() {
        for url in [
            "http://api.example.com",
            "https://u:p@api.example.com",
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
        let r = "http://127.0.0.1:12345/callback";
        for target in [
            "/other?state=secret&code=x",
            "/callback?state=wrong&code=x",
            "/callback?state=secret&state=secret&code=x",
            "/callback?state=secret&code=x&code=y",
            "http://evil/callback?state=secret&code=x",
        ] {
            assert!(callback(
                format!("GET {target} HTTP/1.1\r\n\r\n").as_bytes(),
                "secret",
                r
            )
            .is_none());
        }
        assert_eq!(
            callback(
                b"GET /callback?state=secret&code=x HTTP/1.1\r\n\r\n",
                "secret",
                r
            ),
            Some("x".into())
        );
    }
}
