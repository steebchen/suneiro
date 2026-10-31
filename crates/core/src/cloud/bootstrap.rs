//! Public deployment discovery. This request never attaches a desktop credential.
use super::{auth, Cloud, CloudConfig};
use anyhow::{ensure, Context, Result};
use serde_json::Value;
use std::sync::atomic::Ordering;
impl Cloud {
    pub async fn bootstrap(&self) -> Result<CloudConfig> {
        let original = self.config();
        let epoch = self.reader_epoch.load(Ordering::SeqCst);
        auth::validate_url(&original.endpoint)?;
        let response = self
            .client
            .get(format!(
                "{}/.well-known/phantom",
                original.endpoint.trim_end_matches('/')
            ))
            .send()
            .await
            .map_err(|_| {
                anyhow::anyhow!("Cloud deployment discovery failed; native sign-in was not started")
            })?;
        ensure!(
            response.status().is_success(),
            "Cloud deployment has not advertised registered native login (HTTP {})",
            response.status().as_u16()
        );
        let bytes = super::http::read_limited(response, 64 * 1024).await?;
        let value: Value = serde_json::from_slice(&bytes)
            .context("Cloud deployment metadata is not valid JSON")?;
        let (discovered, scopes) = discovery(&value, &original)?;
        ensure!(
            self.config() == original && self.reader_epoch.load(Ordering::SeqCst) == epoch,
            "Cloud configuration changed during deployment discovery"
        );
        ensure!(discovered==original || !self.account().connected,"Cloud native registration changed; explicitly sign out before adopting another registration");
        if discovered != original {
            let namespace = auth::namespace(&discovered);
            {
                let mut conn = self.store.conn.lock();
                let tx = conn.transaction()?;
                tx.execute("INSERT INTO settings(key,value) VALUES('cloud_config',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",[serde_json::to_string(&discovered)?])?;
                tx.execute("INSERT INTO settings(key,value) VALUES('cloud_config_discovered',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",[namespace])?;
                tx.commit()?;
            }
            self.detach();
            self.auth.change_config(discovered.clone());
            self.emit_account();
        }
        self.auth.set_scopes(&scopes)?;
        Ok(discovered)
    }
}
fn discovery(value: &Value, original: &CloudConfig) -> Result<(CloudConfig, Vec<String>)> {
    ensure!(
        value["schemaVersion"] == 1 && value["authentication"]["mode"] == "bearer",
        "Unsupported cloud deployment authentication"
    );
    let native = &value["authentication"]["native"];
    let issuer = native["issuer"]
        .as_str()
        .context("This cloud deployment has no registered native identity issuer")?
        .trim_end_matches('/');
    let issuer_url = auth::validate_url(issuer)?;
    let client = native["clientId"]
        .as_str()
        .context("Cloud deployment omitted its registered native client ID")?;
    auth::validate_client_id(client)?;
    ensure!(
        native["audience"].as_str() == Some(client) && native["callbackPath"] == "/callback",
        "Cloud native audience or loopback callback does not match its registration"
    );
    if !original.issuer.is_empty() {
        ensure!(auth::validate_url(&original.issuer)?==issuer_url,"Cloud deployment advertised a different identity issuer; review configuration explicitly");
    }
    ensure!(
        original.client_id.is_empty()
            || original.client_id == "suneiro-desktop"
            || original.client_id == client,
        "Cloud deployment advertised a different native application registration"
    );
    let scopes: Vec<String> = native["scopes"]
        .as_array()
        .context("Cloud native registration omitted scopes")?
        .iter()
        .map(|s| {
            s.as_str()
                .map(str::to_owned)
                .context("Invalid native registration scope")
        })
        .collect::<Result<_>>()?;
    ensure!(
        scopes.len() <= 32
            && scopes
                .iter()
                .all(|s| !s.is_empty() && s.len() <= 100 && !s.chars().any(char::is_whitespace))
            && scopes.iter().any(|s| s == "phantom"),
        "Cloud native registration lacks a safe phantom scope"
    );
    Ok((
        CloudConfig {
            endpoint: original.endpoint.clone(),
            issuer: if original.issuer.is_empty() {
                issuer.into()
            } else {
                original.issuer.clone()
            },
            client_id: client.into(),
        },
        scopes,
    ))
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn discovery_rejects_cross_issuer_audience_callback_and_missing_scope() {
        let original = CloudConfig {
            endpoint: "https://phantom.example".into(),
            issuer: "https://identity.example".into(),
            client_id: "org_registered".into(),
        };
        let valid = json!({"schemaVersion":1,"authentication":{"mode":"bearer","native":{"issuer":"https://identity.example","clientId":"org_registered","audience":"org_registered","callbackPath":"/callback","scopes":["phantom"]}}});
        assert!(discovery(&valid, &original).is_ok());
        for (field, bad) in [
            ("issuer", json!("https://other.example")),
            ("clientId", json!("other_registered")),
            ("audience", json!("platform-cli")),
            ("callbackPath", json!("/other")),
            ("scopes", json!(["platform:admin"])),
        ] {
            let mut changed = valid.clone();
            changed["authentication"]["native"][field] = bad;
            assert!(discovery(&changed, &original).is_err(), "{field}");
        }
    }
}
