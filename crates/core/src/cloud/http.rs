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
/// What the cloud said no with. Its words are never shown: `message` is the app's own.
#[derive(Debug)]
pub(super) struct Refusal {
    pub code: String,
    /// 0: the app's own no, before anything went out.
    pub status: u16,
    pub details: Value,
    pub message: String,
}
impl Refusal {
    pub fn own(code: &str, message: &str) -> anyhow::Error {
        Self {
            code: code.into(),
            status: 0,
            details: Value::Null,
            message: message.into(),
        }
        .into()
    }
    /// Its code and the plain values of its details. Anything that could be the server's own words is left out.
    fn of(data: &Value, status: u16, message: String) -> Self {
        let word = |s: &str, more: &[u8]| {
            !s.is_empty()
                && s.len() <= 64
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || more.contains(&b))
        };
        let details = data.pointer("/error/details").and_then(Value::as_object);
        Self {
            code: data
                .pointer("/error/code")
                .and_then(Value::as_str)
                .filter(|code| word(code, b""))
                .unwrap_or("http_error")
                .into(),
            status,
            details: details
                .into_iter()
                .flatten()
                .filter(|(key, value)| {
                    word(key, b"")
                        && match value {
                            Value::Number(_) | Value::Bool(_) => true,
                            Value::String(text) => word(text, b"-:."),
                            _ => false,
                        }
                })
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect::<serde_json::Map<_, _>>()
                .into(),
            message,
        }
    }
}
impl std::fmt::Display for Refusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for Refusal {}
/// The cloud's code, also one that has no words of its own here.
pub(super) fn refusal(error: &anyhow::Error) -> Option<&Refusal> {
    error.downcast_ref()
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
    "repository_refs_rate_limited",
    ACCOUNT_CHANGES_LIMITED,
];

/// Too many repositories added or connections changed in a clock hour.
const ACCOUNT_CHANGES_LIMITED: &str = "account_changes_rate_limited";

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
/// "(Suneiro Cloud plan_limit_reached, " (and the old form) and offers the plans that raise the limit, if any.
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
    match field("limit").and_then(Value::as_str) {
        // `resetsAt` is left out: after 00:00 UTC the last 24 hours still count (`daily_limit`).
        Some("dailyTurns") => turn_limit_message(allowed),
        Some("monthlySandboxMinutes") => {
            let of = match (used, allowed) {
                (Some(used), Some(allowed)) => format!(" ({used} of {allowed} minutes)"),
                (None, Some(allowed)) => format!(" ({allowed} minutes)"),
                _ => String::new(),
            };
            let reset = resets
                .map(|at| format!("; they reset at {at}"))
                .unwrap_or_default();
            format!("Sandbox minutes of your plan used up for this billing period{of}{reset}")
        }
        Some("dailyModelRequests") => {
            let all = allowed
                .filter(|n| *n > 1)
                .map_or_else(|| "all".to_owned(), |n| format!("all {n}"));
            let reset = resets
                .map(|at| format!(". You can go on from {at}"))
                .unwrap_or_default();
            format!("You've used {all} model requests of your plan for today{reset}")
        }
        Some("maxConcurrentTasks") => match allowed {
            Some(1) => "Your plan runs 1 cloud task at a time; wait for it to finish".to_owned(),
            Some(n) => format!("Your plan runs {n} cloud tasks at a time; wait for one to finish"),
            None => "Your plan's concurrent cloud task limit is reached; wait for a task to finish"
                .to_owned(),
        },
        _ => "A limit of your Suneiro Cloud plan is reached".to_owned(),
    }
}

/// Phantom gives every account the same turns per rolling 24 hours, whatever its
/// plan. The UI recognizes the start of this text (`isTurnLimit` in lib/plans.ts,
/// which has the same words for the web app).
fn turn_limit_message(allowed: Option<u64>) -> String {
    let turns = allowed
        .filter(|n| *n > 1)
        .map_or_else(|| "your".to_owned(), |n| n.to_string());
    format!("You've used all {turns} cloud turns of the last 24 hours. Each turn comes back 24 hours after you used it. No plan has more turns")
}

/// 429 `concurrency_limit` has two causes: too many running turns (no details), or
/// too many held sandboxes (`limit: "sandboxes"`), which finished tasks count towards.
fn concurrency_message(details: Option<&Value>) -> String {
    let field = |key: &str| details.and_then(|d| d.get(key));
    if field("limit").and_then(Value::as_str) != Some("sandboxes") {
        return "You already run as many cloud tasks as you can at once. Wait for one to finish, or stop one".to_owned();
    }
    let most = field("allowed")
        .and_then(Value::as_u64)
        .filter(|n| (1..=1000).contains(n))
        .map(|n| format!(" ({n})"))
        .unwrap_or_default();
    format!("You hold the most cloud tasks you can{most}, running and finished together. A finished task counts until its time is over, up to about two and a half hours after you created it. Continue in one of them, or try again later")
}

/// 429 `account_changes_rate_limited`, in the server's words (Phantom `http.ts`). The wait
/// is untrusted: only whole seconds up to a day are used. The UI finds this sentence in the
/// error (`accountChangesLimit` in apps/desktop/src/lib/plans.ts), so change both together.
fn account_changes_message(details: Option<&Value>) -> String {
    let minutes = details
        .and_then(|d| d.get("retryAfterSeconds"))
        .and_then(Value::as_u64)
        .filter(|seconds| *seconds <= 86_400)
        .map(|seconds| seconds.div_ceil(60).max(1));
    let when = match minutes {
        Some(1) => "in 1 minute".to_owned(),
        Some(n) => format!("in {n} minutes"),
        None => "later".to_owned(),
    };
    format!("You've added repositories or changed connections too often. Try again {when}")
}

/// Whether an error is this refusal of the cloud. The suffix said "Phantom" until 0.12.1, and
/// chats keep the errors they got, so both names count (`cloudMarker` in apps/desktop/src/lib/plans.ts).
fn has_marker(text: &str, code: &str) -> bool {
    ["Phantom", "Suneiro Cloud"]
        .iter()
        .any(|name| text.contains(&format!("({name} {code}, HTTP ")))
}

/// Whether the cloud answered with this code, for the codes without words of their own here. Both forms, as above.
pub(super) fn refused_with(error: &anyhow::Error, code: &str) -> bool {
    let text = error.to_string();
    text.contains(&format!("Phantom {code} (HTTP "))
        || text.contains(&format!("Suneiro Cloud refused this ({code}, HTTP "))
}

/// Whether the cloud answered with this status: "(HTTP 404)", or "(not_found, HTTP 404)" with a code.
pub(super) fn has_status(error: &anyhow::Error, status: u16) -> bool {
    error.to_string().contains(&format!("HTTP {status})"))
}

const UNREACHABLE: &str = "Cloud request failed; reconnect to retry reading server state";
/// Whether a read got no answer at all.
pub(super) fn unreachable(error: &anyhow::Error) -> bool {
    error.to_string() == UNREACHABLE
}

/// The server refused an account change over its limit, so nothing happened there.
pub(super) fn account_changes_limited(error: &anyhow::Error) -> bool {
    has_marker(&error.to_string(), ACCOUNT_CHANGES_LIMITED)
}

fn admission_message(code: &str, details: Option<&Value>) -> Option<String> {
    let text = match code {
        ACCOUNT_CHANGES_LIMITED => return Some(account_changes_message(details)),
        "daily_limit" => return Some(turn_limit_message(None)),
        "concurrency_limit" => return Some(concurrency_message(details)),
        // Also sent when the requests everybody shares are used up for the day, so no time is named.
        "project_budget_exhausted" => "Suneiro Cloud is full right now; try again later",
        "admission_paused" => "New cloud tasks are paused",
        // Only deployments still in invite mode send this; sign-up is open behind the plan gate.
        "cloud_invite_required" => "Suneiro Cloud access is not open for this account yet",
        "email_verification_required" => {
            "Verify your email address (check your inbox for the link), then sign in again"
        }
        // The UI matches "(Suneiro Cloud plan_required, " (and the old form) to show the plan paywall.
        "plan_required" => "Suneiro Cloud needs an active plan; choose one to run cloud tasks",
        "queue_unavailable" => "Messages can't wait in this task right now. Send it again once the agent is done",
        "queue_full" => "Too many messages are waiting already. Send or delete one first",
        // The cloud looks at the files again only then, so trying again is no way on. `COMMIT_OFF` in the app.
        "files_not_compared" => "Commit and push are off: after the pause it isn't certain that every file came back. Download the changes, or let the task pause and send a message.",
        // A change of a task's model. As `SENTENCES` in apps/desktop/src/lib/web/errorText.ts.
        "model_switch_unavailable" => "This task can't change its model. Start a new task to use another one",
        "connection_required" => "This model runs on your own API key, and none is connected for it. Connect one, or choose another model",
        "task_unavailable" => "This task is archived or deleted. Restore it first, if it is in the archive",
        "files_gone" => "The files of this task are gone, so it can't go on. Start a new task",
        "execution_not_enabled" => "Suneiro Cloud isn't open for your account yet",
        "provider_unavailable" => "This agent isn't available in Suneiro Cloud right now. Choose another model",
        "payer_change_unconfirmed" => "Another payer would pay for this model, so nothing was changed. Choose it again to see who",
        "plan_unavailable" => "This agent has no Plan in Suneiro Cloud",
        "repository_refs_rate_limited" => "Too many repository checks. Try again in a minute.",
        _ => return None,
    };
    Some(text.to_owned())
}

/// The cloud's code in an error of `response`: "(Suneiro Cloud <code>, HTTP <n>)", or "(<code>, HTTP <n>)".
pub(super) fn code(error: &anyhow::Error) -> Option<String> {
    let text = error.to_string();
    let end = text.rfind(", HTTP ")?;
    let start = text[..end]
        .rfind(|c: char| !c.is_ascii_lowercase() && !c.is_ascii_digit() && c != '_')?
        + 1;
    (start < end).then(|| text[start..end].to_owned())
}

/// The server doesn't give this machine. It can have more than one reason, so only the form is checked (`isMachineRefusal` in the app).
fn is_machine_refusal(code: &str) -> bool {
    code.len() <= 64
        && code.strip_prefix("machine_size_").is_some_and(|why| {
            !why.is_empty()
                && why
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
        })
}

/// A rejection the server made before accepting the command.
pub(super) fn definite_rejection(error: &anyhow::Error) -> bool {
    let text = error.to_string();
    ADMISSION_REJECTIONS
        .iter()
        .any(|code| has_marker(&text, code))
        || (400..500)
            .filter(|n| !matches!(n, 408 | 425 | 429))
            .any(|n| has_status(error, n))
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
    // Its `editId` says which editor it is: the same one counts once, however often it is sent.
    let editing = path.starts_with("/v1/tasks/") && path.ends_with("/editing");
    if mutation && idempotency.is_none() && !editing {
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
    let response = request.send().await.map_err(|_| anyhow::anyhow!(if mutation { "Cloud request acknowledgement uncertain; reconnect to reconcile server state. The command was not retried." } else { UNREACHABLE }))?;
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
                        | "operation_uncertain"
                        | "quota_exceeded"
                        | "rate_limited"
                        | "agent_unavailable"
                        | "provider_unavailable"
                        | "capability_unavailable"
                        | "unsupported_agent"
                        | "unsupported_model"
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
                        | "workspace_unavailable"
                        | "repository_publish_forbidden"
                        | "repository_identity_required"
                        | "repository_broker_unavailable"
                        | "repository_connect_rate_limited"
                        | "execution_allocation_ending"
                        | "execution_allocation_expired"
                        | "artifact_expired"
                        | "files_not_compared"
                        | "queue_unavailable"
                        | "queue_full"
                        | "model_switch_unavailable"
                        | "connection_required"
                        | "task_unavailable"
                        | "files_gone"
                        | "execution_not_enabled"
                        | "payer_change_unconfirmed"
                        | "plan_unavailable"
                ) || ADMISSION_REJECTIONS.contains(code)
                    || is_machine_refusal(code)
            })
            .unwrap_or("http_error");
        let details = data.pointer("/error/details");
        let status = status.as_u16();
        let message = if code == "plan_limit_reached" {
            format!(
                "{} (Suneiro Cloud {code}, HTTP {status}); the command was not accepted.",
                plan_limit_message(details)
            )
        } else if let Some(message) = admission_message(code, details) {
            format!(
                "{message} (Suneiro Cloud {code}, HTTP {status}); the command was not accepted."
            )
        } else if let Some(message) = super::cache::allocation_message(Some(code)) {
            format!(
                "Suneiro Cloud refused this ({code}, HTTP {status}); {message} It was not retried."
            )
        } else {
            format!("Suneiro Cloud refused this ({code}, HTTP {status}); it was not retried.")
        };
        return Err(Refusal::of(&data, status, message).into());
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
            "You've used all 100 cloud turns of the last 24 hours. Each turn comes back 24 hours after you used it. No plan has more turns"
        );
        assert_eq!(
            message(json!({"limit":"monthlySandboxMinutes","used":2405,"allowed":2400,"resetsAt":"2027-02-05T12:30:00.000Z"})),
            "Sandbox minutes of your plan used up for this billing period (2405 of 2400 minutes); they reset at 2027-02-05 12:30 UTC"
        );
        assert_eq!(
            message(json!({"limit":"dailyModelRequests","used":2040,"allowed":2000,"resetsAt":"2027-01-16T00:00:00.000Z","plan":"cloud-starter"})),
            "You've used all 2000 model requests of your plan for today. You can go on from 2027-01-16 00:00 UTC"
        );
        assert_eq!(
            message(json!({"limit":"dailyModelRequests","allowed":"many","resetsAt":"tomorrow"})),
            "You've used all model requests of your plan for today"
        );
        assert_eq!(
            message(json!({"limit":"maxConcurrentTasks","used":1,"allowed":1,"resetsAt":null})),
            "Your plan runs 1 cloud task at a time; wait for it to finish"
        );
        assert_eq!(
            message(json!({"limit":"maxConcurrentTasks","used":3,"allowed":3})),
            "Your plan runs 3 cloud tasks at a time; wait for one to finish"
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
            "You've used all your cloud turns of the last 24 hours. Each turn comes back 24 hours after you used it. No plan has more turns"
        );
        assert_eq!(
            plan_limit_message(Some(&json!({"limit":"gold","message":"server text"}))),
            "A limit of your Suneiro Cloud plan is reached"
        );
        assert_eq!(
            plan_limit_message(None),
            "A limit of your Suneiro Cloud plan is reached"
        );
        assert_eq!(
            utc_label("2027-01-16T00:00:00Z").as_deref(),
            Some("2027-01-16 00:00 UTC")
        );
        assert_eq!(utc_label("2027-01-16T00:00:00+02:00"), None);
        assert_eq!(utc_label("2027-01-16 00:00:00Z"), None);
    }
}
