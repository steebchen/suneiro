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
/// Phantom admission refusals. The server raises them before it records or
/// starts anything, so they are definite rejections even when sent as 429:
/// the command can be released instead of being reconciled forever.
pub(super) const ADMISSION_REJECTIONS: &[&str] = &[
    "project_budget_exhausted",
    "daily_limit",
    "concurrency_limit",
    "admission_paused",
    "cloud_invite_required",
    "email_verification_required",
    "plan_required",
    "plan_limit_reached",
];

/// `2027-01-16T00:00:00.000Z` -> `2027-01-16 00:00 UTC`. Anything that is not
/// a plain UTC ISO-8601 timestamp is dropped rather than shown.
fn utc_label(value: &str) -> Option<String> {
    let b = value.as_bytes();
    if !(17..=30).contains(&b.len()) || !value.ends_with('Z') {
        return None;
    }
    let digits = |range: std::ops::Range<usize>| b[range].iter().all(u8::is_ascii_digit);
    let shape = digits(0..4)
        && b[4] == b'-'
        && digits(5..7)
        && b[7] == b'-'
        && digits(8..10)
        && b[10] == b'T'
        && digits(11..13)
        && b[13] == b':'
        && digits(14..16)
        && b[16..]
            .iter()
            .all(|c| c.is_ascii_digit() || matches!(c, b':' | b'.' | b'Z'));
    shape.then(|| format!("{} {} UTC", &value[..10], &value[11..16]))
}

/// User-facing text for Phantom's 402 `plan_limit_reached`: which limit, how
/// much was used and when it resets. Only validated numbers, a known limit
/// name and a strict UTC timestamp from `error.details` are used; server text
/// and the server's upgrade URL are never shown. The UI matches
/// "(Phantom plan_limit_reached, " to show the upgrade prompt.
pub(super) fn plan_limit_message(details: Option<&Value>) -> String {
    let field = |key: &str| details.and_then(|d| d.get(key));
    let number = |key: &str| {
        field(key)
            .and_then(Value::as_u64)
            .filter(|n| *n <= 1_000_000_000)
    };
    let (used, allowed) = (number("used"), number("allowed"));
    let resets = field("resetsAt")
        .and_then(Value::as_str)
        .and_then(utc_label);
    let of = |unit: &str| match (used, allowed) {
        (Some(used), Some(allowed)) => format!(" ({used} of {allowed} {unit})"),
        (None, Some(allowed)) => format!(" ({allowed} {unit})"),
        _ => String::new(),
    };
    let reset = |verb: &str| {
        resets
            .as_ref()
            .map(|at| format!("; {verb} at {at}"))
            .unwrap_or_default()
    };
    let reason = match field("limit").and_then(Value::as_str) {
        Some("dailyTurns") => format!(
            "Daily cloud turn limit of your plan reached{}{}",
            of("turns"),
            reset("it resets")
        ),
        Some("monthlySandboxMinutes") => format!(
            "Sandbox minutes of your plan used up for this billing period{}{}",
            of("minutes"),
            reset("they reset")
        ),
        Some("maxConcurrentTasks") => match allowed {
            Some(1) => "Your plan runs 1 cloud task at a time; wait for it to finish".to_owned(),
            Some(n) => format!("Your plan runs {n} cloud tasks at a time; wait for one to finish"),
            None => "Your plan's concurrent cloud task limit is reached; wait for a task to finish"
                .to_owned(),
        },
        _ => "A limit of your Suneiro Cloud plan is reached".to_owned(),
    };
    format!("{reason}. Upgrade your plan for higher limits")
}

fn admission_message(code: &str) -> Option<&'static str> {
    Some(match code {
        "project_budget_exhausted" => "Suneiro Cloud is full right now; try again in a few minutes",
        "daily_limit" => "You reached today's cloud task limit",
        "concurrency_limit" => "Another cloud task is still running; wait for it to finish",
        "admission_paused" => "New cloud tasks are paused",
        // Only deployments still in invite mode send this; sign-up is open behind the plan gate.
        "cloud_invite_required" => "Suneiro Cloud access is not open for this account yet",
        "email_verification_required" => {
            "Verify your email address (check your inbox for the Ploy link), then sign in again"
        }
        // The UI matches "(Phantom plan_required, " to show the plan paywall.
        "plan_required" => "Suneiro Cloud needs an active plan; choose one to run cloud tasks",
        _ => return None,
    })
}

/// A rejection the server made before accepting the command.
pub(super) fn definite_rejection(error: &anyhow::Error) -> bool {
    let text = error.to_string();
    ADMISSION_REJECTIONS
        .iter()
        .any(|code| text.contains(&format!("(Phantom {code}, HTTP ")))
        || (400..500)
            .filter(|n| !matches!(n, 408 | 425 | 429))
            .any(|n| text.contains(&format!("(HTTP {n})")))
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
                        | "plan_admission_unavailable"
                        | "execution_allocation_ending"
                        | "execution_allocation_expired"
                ) || ADMISSION_REJECTIONS.contains(code)
            })
            .unwrap_or("http_error");
        if code == "plan_limit_reached" {
            bail!(
                "{} (Phantom {code}, HTTP {}); the command was not accepted.",
                plan_limit_message(data.pointer("/error/details")),
                status.as_u16()
            );
        }
        if let Some(message) = admission_message(code) {
            bail!(
                "{message} (Phantom {code}, HTTP {}); the command was not accepted.",
                status.as_u16()
            );
        }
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn plan_limit_message_names_the_limit_usage_and_reset() {
        let message = |details| plan_limit_message(Some(&details));
        assert_eq!(
            message(json!({"limit":"dailyTurns","used":100,"allowed":100,"resetsAt":"2027-01-16T00:00:00.000Z","plan":"cloud-starter","upgradeUrl":"https://evil.example"})),
            "Daily cloud turn limit of your plan reached (100 of 100 turns); it resets at 2027-01-16 00:00 UTC. Upgrade your plan for higher limits"
        );
        assert_eq!(
            message(json!({"limit":"monthlySandboxMinutes","used":2405,"allowed":2400,"resetsAt":"2027-02-05T12:30:00.000Z"})),
            "Sandbox minutes of your plan used up for this billing period (2405 of 2400 minutes); they reset at 2027-02-05 12:30 UTC. Upgrade your plan for higher limits"
        );
        assert_eq!(
            message(json!({"limit":"maxConcurrentTasks","used":1,"allowed":1,"resetsAt":null})),
            "Your plan runs 1 cloud task at a time; wait for it to finish. Upgrade your plan for higher limits"
        );
        assert_eq!(
            message(json!({"limit":"maxConcurrentTasks","used":3,"allowed":3})),
            "Your plan runs 3 cloud tasks at a time; wait for one to finish. Upgrade your plan for higher limits"
        );
    }

    #[test]
    fn plan_limit_message_drops_untrusted_or_malformed_details() {
        let text = plan_limit_message(Some(&json!({
            "limit": "dailyTurns",
            "used": "<script>",
            "allowed": -1,
            "resetsAt": "tomorrow <b>bold</b>",
        })));
        assert_eq!(
            text,
            "Daily cloud turn limit of your plan reached. Upgrade your plan for higher limits"
        );
        assert_eq!(
            plan_limit_message(Some(&json!({"limit":"gold","message":"server text"}))),
            "A limit of your Suneiro Cloud plan is reached. Upgrade your plan for higher limits"
        );
        assert_eq!(
            plan_limit_message(None),
            "A limit of your Suneiro Cloud plan is reached. Upgrade your plan for higher limits"
        );
        assert_eq!(
            utc_label("2027-01-16T00:00:00Z").as_deref(),
            Some("2027-01-16 00:00 UTC")
        );
        assert_eq!(utc_label("2027-01-16T00:00:00+02:00"), None);
        assert_eq!(utc_label("2027-01-16 00:00:00Z"), None);
    }
}
