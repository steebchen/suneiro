//! The machine a cloud task runs on: the account's default, and a pick for one task before it starts. Which machines there are is only the
//! cloud's to say, so nothing here has a list of its own. `cloudMachine.ts` reads the same list for the app.
use super::{http, Cloud};
use crate::Event;
use anyhow::{ensure, Context, Result};
use reqwest::Method;
use serde_json::{json, Value};

const PICK: &str = "cloud_size:";

fn check_size(size: &str) -> Result<()> {
    ensure!(
        (1..=64).contains(&size.len())
            && size
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'),
        "Invalid machine size; nothing was sent"
    );
    Ok(())
}
/// The machines to choose from; none where there is nothing to choose. `machineSizes` in `cloudMachine.ts`.
fn offered(capabilities: &Value) -> Vec<&str> {
    let whole = |value: &Value| {
        value
            .as_f64()
            .is_some_and(|n| n > 0.0 && n.fract() == 0.0 && n <= 9_007_199_254_740_991.0)
    };
    let mut ids = vec![];
    for option in capabilities["machineSizes"]["options"]
        .as_array()
        .into_iter()
        .flatten()
    {
        let id = option["id"].as_str().unwrap_or("");
        if !id.trim().is_empty()
            && whole(&option["cpus"])
            && whole(&option["memoryGb"])
            && !ids.contains(&id)
        {
            ids.push(id);
        }
    }
    if ids.len() < 2 {
        ids.clear();
    }
    ids
}

impl Cloud {
    /// The machine that new tasks get from now on. The answer has `machineSizes` as the capabilities do.
    pub async fn set_machine_size(&self, size: &str) -> Result<Value> {
        check_size(size)?;
        let fingerprint = self.auth.fingerprint()?;
        let answer = http::request(
            &self.client,
            &self.auth,
            Method::PATCH,
            "/v1/settings",
            Some(&json!({"machineSize":size})),
            Some(&uuid::Uuid::new_v4().to_string()),
            Some(&fingerprint),
        )
        .await?;
        ensure!(
            answer["machineSizes"].is_object(),
            "The machine size is not confirmed; read it again before retrying"
        );
        Ok(answer)
    }
    /// For this chat's task only, before it starts; `None`: the account's default. The cloud isn't asked.
    pub async fn pick_machine(&self, session_id: &str, size: Option<&str>) -> Result<()> {
        if let Some(size) = size {
            check_size(size)?;
        }
        let lock = self.lock(session_id);
        let _guard = lock.lock().await;
        let link = self.session_link(session_id)?;
        ensure!(
            self.is_draft(session_id, &link.fingerprint)? && !self.is_running(session_id),
            "A cloud task keeps the machine it started with"
        );
        let key = format!("{PICK}{session_id}");
        match size {
            Some(size) => self.store.set_setting(&key, size)?,
            None => {
                self.store
                    .conn
                    .lock()
                    .execute("DELETE FROM settings WHERE key=?1", [&key])?;
            }
        }
        self.emitter.emit_remote(Event::CloudMachine {
            session_id: session_id.into(),
            size: size.map(str::to_owned),
        });
        Ok(())
    }
    /// Tells the app what was picked for a chat that hasn't started.
    pub(super) fn emit_machine(&self, session_id: &str) -> Result<()> {
        if let Some(size) = self.store.setting(&format!("{PICK}{session_id}"))? {
            self.emitter.emit_remote(Event::CloudMachine {
                session_id: session_id.into(),
                size: Some(size),
            });
        }
        Ok(())
    }
    /// The machine that goes into the request for a new task. Without a pick, or in a cloud without a choice of machines, none: that cloud
    /// refuses the field. One that is gone starts nothing: the app takes the pick back and says so (`isMachineRefusal`).
    pub(super) fn picked_machine(&self, session_id: &str, caps: &Value) -> Result<Option<String>> {
        let Some(size) = self.store.setting(&format!("{PICK}{session_id}"))? else {
            return Ok(None);
        };
        let offered = offered(caps);
        if offered.is_empty() {
            return Ok(None);
        }
        offered
            .contains(&size.as_str())
            .then_some(Some(size))
            .context("This machine is no longer offered in Suneiro Cloud (machine_size_unavailable); nothing was sent")
    }
}
