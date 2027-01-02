//! Metadata-only changes to an unstarted cloud chat. Never creates/replays a task. One that runs changes its model in `model.rs`.
use super::Cloud;
use crate::{Event, Session};
use anyhow::{bail, ensure, Context, Result};
use rusqlite::named_params;
use serde_json::{json, Value};
use std::collections::HashSet;

const ELIGIBLE: &str = r#"
sessions.id=:session AND sessions.acp_session_id IS NULL
AND EXISTS(SELECT 1 FROM cloud_links l JOIN workspaces w ON w.id=l.workspace_id
 WHERE l.session_id=sessions.id AND l.workspace_id=sessions.workspace_id
 AND l.task_id IS NULL AND l.fingerprint=:fingerprint AND w.status!='archived')
AND NOT EXISTS(SELECT 1 FROM cloud_events e WHERE e.workspace_id=sessions.workspace_id)
AND NOT EXISTS(SELECT 1 FROM cloud_commands c WHERE c.workspace_id=sessions.workspace_id
 AND c.kind IN ('create','message') AND c.state NOT IN ('rejected','given_up'))
AND NOT EXISTS(SELECT 1 FROM settings WHERE key='review_session:'||sessions.id)
"#;
impl Cloud {
    pub async fn configure_draft(
        &self,
        session_id: &str,
        agent_id: &str,
        model: Option<String>,
        effort: Option<String>,
    ) -> Result<Session> {
        ensure!(
            matches!(agent_id, "claude" | "codex" | "opencode"),
            "Unknown built-in cloud agent"
        );
        let lock = self.lock(session_id);
        if self.session_link(session_id)?.task_id.is_some() {
            let _guard = lock.lock().await;
            let link = self.session_link(session_id)?;
            self.ensure_recovery_writes_allowed(&link)?;
            let model = model.context("Choose a model for this task")?;
            return self
                .switch_task_model(&link, session_id, agent_id, &model, effort.as_deref())
                .await;
        }
        let _guard = lock
            .try_lock()
            .context("Cloud chat is busy; draft selection was not queued")?;
        let link = self.session_link(session_id)?;
        let ids = HashSet::from([session_id.to_owned()]);
        ensure!(
            self.admissions.running(&ids) == 0 && !self.is_running(session_id),
            "A cloud turn has already been admitted; its agent cannot be replaced"
        );
        ensure!(self.is_draft(session_id,&link.fingerprint)?,"Only an empty, unstarted cloud draft can change agent family; no saved or uncertain task was replaced");
        let previous = self.store.session(session_id)?;
        let caps = self
            .read("/v1/capabilities", Some(&link.fingerprint))
            .await?;
        ensure!(
            self.auth.fingerprint()? == link.fingerprint,
            "Cloud account changed while selecting a draft model"
        );
        let agent = draft_agent(&caps, agent_id)?;
        let selected = model
            .or_else(|| {
                if previous.agent_id == agent_id {
                    previous.model.clone()
                } else {
                    None
                }
            })
            .context("Choose an explicitly advertised model for the selected cloud agent")?;
        ensure!(
            !selected.is_empty()
                && selected.len() <= 200
                && agent["models"].as_array().is_some_and(|models| models
                    .iter()
                    .any(|m| m.as_str() == Some(selected.as_str()))),
            "Selected model is not advertised for this cloud agent; no fallback was substituted"
        );
        // Phantom does not yet advertise a verified per-model draft effort catalog.
        // Runtime-advertised controls become available after actual ACP negotiation.
        if effort.is_some() {
            bail!("Reasoning effort is not advertised for unstarted cloud drafts; choose it only after the session advertises that control");
        }
        let selected_effort: Option<String> = None;
        ensure!(
            self.admissions.running(&ids) == 0 && !self.is_running(session_id),
            "A cloud turn was admitted while selecting the draft model"
        );
        let changed=self.store.conn.lock().execute(&format!("UPDATE sessions SET agent_id=:agent,model=:model,effort=:effort WHERE {ELIGIBLE}"),named_params!{":session":session_id,":fingerprint":link.fingerprint,":agent":agent_id,":model":selected,":effort":selected_effort})?;
        ensure!(changed==1,"Cloud chat is no longer an empty draft; its saved conversation and pending prompt were preserved");
        let session = self.store.session(session_id)?;
        self.emitter.emit_remote(Event::SessionChanged {
            session: session.clone(),
        });
        self.emit_draft_configuration(&session, agent, &caps["features"]);
        Ok(session)
    }
    pub(super) fn is_draft(&self, session_id: &str, fingerprint: &str) -> Result<bool> {
        Ok(self.store.conn.lock().query_row(
            &format!("SELECT EXISTS(SELECT 1 FROM sessions WHERE {ELIGIBLE})"),
            named_params! {":session":session_id,":fingerprint":fingerprint},
            |r| r.get(0),
        )?)
    }
    pub(super) fn emit_draft_configuration(
        &self,
        session: &Session,
        agent: &Value,
        features: &Value,
    ) {
        let options: Vec<_> = agent["models"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|model| {
                model
                    .as_str()
                    .map(|value| json!({"value":value,"name":value}))
            })
            .collect();
        self.emitter.emit_remote(Event::SessionConfig{session_id:session.id.clone(),config_options:json!([{"id":"model","name":"Model","category":"model","type":"select","currentValue":session.model,"options":options}])});
        self.emitter.emit_remote(Event::SessionCapabilities {
            session_id: session.id.clone(),
            capabilities: crate::capabilities::SessionCapabilities {
                images: features["imageUploads"] == true && agent["images"] == true,
                ..Default::default()
            },
        });
    }
}
/// Whether a cloud task of this agent can plan, as `canPlan` in lib/web/agentMode.ts. Codex can't yet: with Plan its task fails at the start.
pub(crate) fn can_plan(agent_id: &str) -> bool {
    agent_id != "codex"
}
impl Cloud {
    /// Whether the task that starts from this draft plans. The draft's own choice stays stored, for an agent that can.
    pub(super) fn draft_plan(&self, session_id: &str, agent_id: &str) -> Result<bool> {
        Ok(can_plan(agent_id)
            && self
                .store
                .setting(&format!("cloud_plan:{session_id}"))?
                .as_deref()
                == Some("true"))
    }
}
pub(super) fn draft_agent<'a>(caps: &'a Value, agent_id: &str) -> Result<&'a Value> {
    caps["agents"]
        .as_array()
        .and_then(|agents| {
            agents
                .iter()
                .find(|agent| agent["family"] == agent_id && agent["available"] == true)
        })
        .context("Selected cloud agent is not advertised or available")
}
