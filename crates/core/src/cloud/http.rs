//! Bounded HTTP transport. Mutations are never retried, including on 401.
use super::auth::Auth;
use anyhow::{bail, Context, Result};
use reqwest::{Client, Method, Response, Url};
use serde_json::Value;
use std::time::Duration;

pub const MAX_BODY: usize = 16 * 1024 * 1024;

pub fn client() -> Result<Client> {
    Ok(Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(30))
        .user_agent("Suneiro/Phantom-v1")
        .build()?)
}

pub async fn read_json(response: Response) -> Result<Value> {
    let bytes = read_bytes(response).await?;
    if bytes.is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_slice(&bytes).context("Invalid JSON from cloud service")
}

pub async fn read_bytes(response: Response) -> Result<Vec<u8>> {
    read_limited(response, MAX_BODY).await
}
pub async fn read_limited(mut response: Response, limit: usize) -> Result<Vec<u8>> {
    if response.content_length().is_some_and(|n| n > limit as u64) {
        bail!("Cloud response exceeds safe size limit");
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .context("Cloud response interrupted")?
    {
        if bytes.len().saturating_add(chunk.len()) > limit {
            bail!("Cloud response exceeds safe size limit");
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

pub async fn request(
    client: &Client,
    auth: &Auth,
    method: Method,
    path: &str,
    body: Option<&Value>,
    idempotency: Option<&str>,
    fingerprint: Option<&str>,
) -> Result<Value> {
    read_json(response(client, auth, method, path, body, idempotency, fingerprint).await?).await
}
pub async fn response(
    client: &Client,
    auth: &Auth,
    method: Method,
    path: &str,
    body: Option<&Value>,
    idempotency: Option<&str>,
    fingerprint: Option<&str>,
) -> Result<Response> {
    let config = auth.config();
    super::auth::validate_url(&config.endpoint)?;
    let token = auth.token().await?;
    let actual = auth.fingerprint()?;
    if config != auth.config() || fingerprint.is_some_and(|expected| expected != actual) {
        bail!(
            "Cloud task belongs to a different endpoint or account; reconnect its original account"
        );
    }
    let mut url = Url::parse(&config.endpoint)?;
    let prefix = url.path().trim_end_matches('/').to_owned();
    let (path, query) = path
        .split_once('?')
        .map_or((path, None), |(p, q)| (p, Some(q)));
    url.set_path(&format!("{prefix}{path}"));
    url.set_query(query);
    let mutation = method != Method::GET;
    if mutation && idempotency.is_none() {
        bail!("Cloud mutations require a durable idempotency key");
    }
    let mut request = client
        .request(method, url)
        .bearer_auth(token)
        .header("Accept", "*/*");
    if let Some(key) = idempotency {
        request = request.header("Idempotency-Key", key);
    }
    if let Some(body) = body {
        request = request.json(body);
    }
    let response = request.send().await.map_err(|_| anyhow::anyhow!(if mutation { "Cloud request acknowledgement uncertain; reconnect to reconcile server state. The command was not retried." } else { "Cloud request failed; reconnect to retry reading server state" }))?;
    let status = response.status();
    if !status.is_success() {
        // Do not surface untrusted server text, tokens or echoed request bodies.
        let data = read_json(response).await.unwrap_or(Value::Null);
        let code = data
            .pointer("/error/code")
            .and_then(Value::as_str)
            .filter(|code| {
                matches!(
                    *code,
                    "unauthorized"
                        | "forbidden"
                        | "not_found"
                        | "conflict"
                        | "validation_error"
                        | "invalid_request"
                        | "invalid_idempotency_key"
                        | "idempotency_conflict"
                        | "quota_exceeded"
                        | "rate_limited"
                        | "agent_unavailable"
                        | "provider_unavailable"
                        | "capability_unavailable"
                        | "unsupported_agent"
                        | "resume_unavailable"
                        | "revision_unavailable"
                        | "repository_forbidden"
                        | "workspace_busy"
                        | "stop_unconfirmed"
                        | "retention_expired"
                        | "invalid_answer"
                        | "stale_request"
                        | "internal_error"
                        | "service_unavailable"
                        | "execution_allocation_ending"
                        | "execution_allocation_expired"
                )
            })
            .unwrap_or("http_error");
        if let Some(message) = super::cache::allocation_message(Some(code)) {
            bail!(
                "Phantom {code} (HTTP {}); {message} Command was not retried.",
                status.as_u16()
            );
        }
        bail!(
            "Phantom {code} (HTTP {}); command was not retried",
            status.as_u16()
        );
    }
    Ok(response)
}

pub fn segment(value: &str) -> String {
    value
        .bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect()
}
