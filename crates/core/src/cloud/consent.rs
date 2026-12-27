//! Native, explicit repository consent. One-time browser tickets never enter a ledger.
use super::{auth, http, Cloud};
use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use reqwest::{Method, Url};
use serde_json::{json, Value};

/// Longest browser ticket the service requests (30 minutes, enough to install the GitHub App
/// first) plus one minute of clock slack. Unrelated to the grant lifetime.
const MAX_TICKET_WINDOW_MS: i64 = 1_800_000 + 60_000;

impl Cloud {
    pub async fn begin_repository_connection(
        &self,
        permissions: Vec<String>,
        ttl_seconds: Option<u64>,
    ) -> Result<Value> {
        let permissions = permissions_set(&permissions)?;
        ensure!(ttl_seconds.is_none_or(|ttl|(60..=2_592_000).contains(&ttl)),"Repository grant lifetime must be 60 seconds through 30 days; browser ticket lifetime is separate");
        let fingerprint = self.auth.fingerprint()?;
        let caps = self.read("/v1/capabilities", Some(&fingerprint)).await?;
        ensure!(
            caps["auth"]["nativeOwner"]==true,
            "Private repository consent requires verified native-owner authorization from the cloud service"
        );
        ensure!(
            caps["features"]["repositoryConnections"] == true
                && caps["repositoryAccess"]["connect"]["available"] == true
                && authorized(&caps, "repositories:write"),
            "Approved private-repository connection is not available from this service"
        );
        if permissions.len() == 2 {
            ensure!(caps["features"]["gitPublish"]==true && authorized(&caps,"git:publish"),"Publishing consent is unavailable; read-only connection does not authorize publishing");
        }
        let origin = caps["repositoryAccess"]["connect"]["origin"]
            .as_str()
            .context("Cloud service omitted the trusted repository broker origin")?;
        trusted_origin(origin)?;
        let operation = uuid::Uuid::new_v4().to_string();
        let key = consent_key(&fingerprint);
        let before = self.store.setting(&key)?;
        self.store.set_setting(&key,&json!({"operationId":operation,"status":"unconfirmed","permissions":permissions,"requestedGrantTtlSeconds":ttl_seconds,"createdAt":crate::store::now()}).to_string())?;
        let mut body = json!({"permissions":permissions});
        if let Some(ttl) = ttl_seconds {
            body["ttlSeconds"] = json!(ttl);
        }
        // Do not use mutate(): its response ledger would capture the browser ticket.
        let response=http::request(&self.client,&self.auth,Method::POST,"/v1/repositories/connect",Some(&body),Some(&operation),Some(&fingerprint)).await;
        if let Err(error) = &response {
            let refused = matches!(
                http::code(error).as_deref(),
                Some(
                    "repository_identity_required"
                        | "repository_broker_unavailable"
                        | "repository_connect_rate_limited"
                )
            );
            if refused || http::account_changes_limited(error) {
                // Refused before anything began: the consent from before is still the one to check.
                self.store
                    .set_setting(&key, before.as_deref().unwrap_or("null"))?;
                return response;
            }
        }
        let response=response.context("Repository consent acknowledgement is unconfirmed. No consent request was replayed; refresh status or explicitly start a new browser consent.")?;
        let consent_id = response["consentId"]
            .as_str()
            .context("Repository consent omitted its ID")?;
        uuid::Uuid::parse_str(consent_id).context("Invalid repository consent ID")?;
        let consent_url = response["consentUrl"]
            .as_str()
            .context("Repository consent omitted its browser URL")?;
        let ticket_expires = response["expiresAt"]
            .as_i64()
            .context("Repository consent omitted browser ticket expiration")?;
        validate_consent(
            consent_url,
            consent_id,
            origin,
            ticket_expires,
            crate::store::now(),
        )?;
        ensure!(
            self.auth.fingerprint()? == fingerprint,
            "Cloud account changed while creating repository consent"
        );
        let metadata = json!({"consentId":consent_id,"status":"pending","permissions":permissions,"ticketExpiresAt":ticket_expires,"requestedGrantTtlSeconds":ttl_seconds});
        self.store.set_setting(&key, &metadata.to_string())?;
        Ok(
            json!({"consentId":consent_id,"consentUrl":consent_url,"expiresAt":ticket_expires,"ticketExpiresAt":ticket_expires,"permissions":permissions,"requestedGrantTtlSeconds":ttl_seconds}),
        )
    }
    pub async fn repository_connection(&self, consent_id: &str) -> Result<Value> {
        uuid::Uuid::parse_str(consent_id).context("Invalid repository consent ID")?;
        let fingerprint = self.auth.fingerprint()?;
        let caps = self.read("/v1/capabilities", Some(&fingerprint)).await?;
        ensure!(caps["auth"]["nativeOwner"]==true && caps["features"]["repositoryConnections"]==true && authorized(&caps,"repositories:write"),"Repository consent status requires verified native-owner authorization and an operational broker");
        let response = self
            .read(
                &format!("/v1/repositories/connect/{}", http::segment(consent_id)),
                Some(&fingerprint),
            )
            .await?;
        ensure!(
            self.auth.fingerprint()? == fingerprint,
            "Cloud account changed while reading repository consent"
        );
        let status = response["status"]
            .as_str()
            .filter(|s| matches!(*s, "pending" | "active" | "revoked"))
            .context("Invalid repository consent status")?;
        let mut output = json!({"status":status});
        if let Some(reason) = response["reason"].as_str() {
            output["reason"] = json!(reason);
        }
        if let Some(selection) = response.get("selection").filter(|s| !s.is_null()) {
            ensure!(
                status == "active",
                "Inactive repository consent cannot return an active selection"
            );
            output["selection"] =
                json!({"repository":selected_repository(&selection["repository"])?});
        }
        let key = consent_key(&fingerprint);
        if let Some(record) = self.store.setting(&key)? {
            if let Ok(mut record) = serde_json::from_str::<Value>(&record) {
                if record["consentId"] == consent_id {
                    record["status"] = json!(status);
                    self.store.set_setting(&key, &record.to_string())?;
                }
            }
        }
        Ok(output)
    }
    pub(super) fn pending_repository_connection(&self) -> Result<Value> {
        let fingerprint = self.auth.fingerprint()?;
        Ok(self
            .store
            .setting(&consent_key(&fingerprint))?
            .and_then(|value| serde_json::from_str(&value).ok())
            .unwrap_or(Value::Null))
    }
}
fn authorized(caps: &Value, scope: &str) -> bool {
    caps["auth"]["capabilities"]
        .as_array()
        .is_some_and(|scopes| scopes.iter().any(|value| value == scope))
}
fn consent_key(fingerprint: &str) -> String {
    format!("cloud_repository_consent:{fingerprint}")
}
fn permissions_set(input: &[String]) -> Result<Vec<&'static str>> {
    ensure!(
        (input.len() == 1 && input[0] == "read")
            || (input.len() == 2
                && input.iter().any(|s| s == "read")
                && input.iter().any(|s| s == "publish")),
        "Repository permissions must be explicit read or read plus publish"
    );
    Ok(if input.len() == 1 {
        vec!["read"]
    } else {
        vec!["read", "publish"]
    })
}
fn trusted_origin(value: &str) -> Result<Url> {
    let url = auth::validate_url(value)?;
    ensure!(
        url.path() == "/",
        "Repository broker metadata must supply an origin, not an arbitrary URL prefix"
    );
    Ok(url)
}
fn validate_consent(value: &str, id: &str, origin: &str, expires: i64, now: i64) -> Result<()> {
    let expected = trusted_origin(origin)?;
    let url = Url::parse(value).context("Invalid repository consent URL")?;
    ensure!(
        url.origin() == expected.origin()
            && url.username().is_empty()
            && url.password().is_none()
            && url.fragment().is_none()
            && url.path() == format!("/repository-broker/consent/{id}"),
        "Repository consent URL does not match the trusted broker origin and path"
    );
    let query: Vec<_> = url.query_pairs().collect();
    ensure!(
        query.len() == 1
            && query[0].0 == "ticket"
            && query[0].1.len() == 43
            && query[0]
                .1
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            && URL_SAFE_NO_PAD
                .decode(query[0].1.as_bytes())
                .is_ok_and(|bytes| bytes.len() == 32),
        "Repository consent URL has an invalid one-time browser ticket"
    );
    ensure!(
        expires > now && expires <= now.saturating_add(MAX_TICKET_WINDOW_MS),
        "Repository browser ticket is expired or exceeds the short consent window"
    );
    Ok(())
}
fn selected_repository(value: &Value) -> Result<Value> {
    let id = value["id"]
        .as_str()
        .context("Repository selection omitted its ID")?;
    ensure!(
        !id.is_empty() && id.len() <= 100 && !id.chars().any(char::is_control),
        "Repository selection omitted its verified opaque identity"
    );
    let url = value["url"]
        .as_str()
        .context("Repository selection omitted its canonical URL")?;
    super::repositories::ensure_public_url(url)?;
    ensure!(
        value["visibility"].is_null()
            || matches!(value["visibility"].as_str(), Some("public" | "private")),
        "Repository selection returned invalid visibility"
    );
    let empty = Vec::new();
    let permissions = value["permissions"].as_array().unwrap_or(&empty);
    let permissions: Vec<String> = permissions
        .iter()
        .map(|p| {
            p.as_str()
                .map(str::to_owned)
                .context("Invalid repository selection permission")
        })
        .collect::<Result<_>>()?;
    let permissions = if permissions.is_empty() {
        Vec::new()
    } else {
        permissions_set(&permissions)?
    };
    let label = value["label"]
        .as_str()
        .filter(|s| s.len() <= 300)
        .unwrap_or(id);
    Ok(
        json!({"id":id,"url":url,"label":label,"visibility":value["visibility"],"permissions":permissions}),
    )
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn tickets_are_bound_to_origin_path_and_short_window_not_grant_ttl() {
        let id = uuid::Uuid::new_v4().to_string();
        let token = URL_SAFE_NO_PAD.encode([7u8; 32]);
        let url = format!("https://broker.example/repository-broker/consent/{id}?ticket={token}");
        assert!(validate_consent(&url, &id, "https://broker.example", 301000, 1000).is_ok());
        // A 30-minute ticket passes with up to a minute of clock slack, and nothing longer.
        for (expires, accepted) in [(1_801_000, true), (1_861_000, true), (1_861_001, false)] {
            assert_eq!(
                validate_consent(&url, &id, "https://broker.example", expires, 1000).is_ok(),
                accepted
            );
        }
        for value in [
            url.replace("broker.example", "evil.example"),
            url.replace("https:", "http:"),
            url.replace("/consent/", "/other/"),
            format!("{url}&ticket={token}"),
            format!("{url}#fragment"),
            url.replace("https://", "https://user@"),
            url.replace(&token, "invalid"),
        ] {
            assert!(validate_consent(&value, &id, "https://broker.example", 301000, 1000).is_err());
        }
        assert!(validate_consent(&url, &id, "https://broker.example", 1000, 1000).is_err());
        assert!(validate_consent(&url, &id, "https://broker.example", 86401000, 1000).is_err());
        assert!(permissions_set(&["publish".into()]).is_err());
    }
}
