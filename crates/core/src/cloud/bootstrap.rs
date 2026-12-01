//! Public deployment discovery. This request never attaches a desktop credential.
use super::{auth, Cloud, CloudConfig};
use anyhow::{ensure, Context, Result};
use serde_json::Value;
impl Cloud {
    /// Checks that the configured deployment offers Suneiro accounts
    /// (Ploy Auth on its own origin) before the app asks for a password.
    pub async fn bootstrap(&self) -> Result<CloudConfig> {
        let config = self.config();
        auth::validate_url(&config.endpoint)?;
        let response = self
            .client
            .get(format!(
                "{}/.well-known/phantom",
                config.endpoint.trim_end_matches('/')
            ))
            .send()
            .await
            .map_err(|_| anyhow::anyhow!("Could not reach Suneiro Cloud"))?;
        ensure!(
            response.status().is_success(),
            "Suneiro Cloud is unavailable (HTTP {})",
            response.status().as_u16()
        );
        let bytes = super::http::read_limited(response, 64 * 1024).await?;
        let value: Value = serde_json::from_slice(&bytes)
            .context("Cloud deployment metadata is not valid JSON")?;
        discovery(&value)?;
        Ok(config)
    }
}
fn discovery(value: &Value) -> Result<()> {
    ensure!(
        value["schemaVersion"] == 1 && value["authentication"]["mode"] == "bearer",
        "Unsupported cloud deployment authentication"
    );
    ensure!(
        value["authentication"]["ployAuth"]["path"] == "/_ploy/auth",
        "This cloud deployment does not offer Suneiro accounts"
    );
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn discovery_requires_ploy_auth_on_the_deployment_origin() {
        let valid = json!({"schemaVersion":1,"authentication":{"mode":"bearer","ployAuth":{"path":"/_ploy/auth","signup":true}}});
        assert!(discovery(&valid).is_ok());
        for bad in [
            json!({"schemaVersion":1,"authentication":{"mode":"bearer"}}),
            json!({"schemaVersion":1,"authentication":{"mode":"bearer","ployAuth":{"path":"https://evil.example/_ploy/auth"}}}),
            json!({"schemaVersion":2,"authentication":{"mode":"bearer","ployAuth":{"path":"/_ploy/auth"}}}),
            json!({"schemaVersion":1,"authentication":{"mode":"cookie","ployAuth":{"path":"/_ploy/auth"}}}),
        ] {
            assert!(discovery(&bad).is_err(), "{bad}");
        }
    }
}
