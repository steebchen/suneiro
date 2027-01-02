//! A task that has started goes on with another model (`features.taskModels`). The cloud keeps the choice and uses it from
//! the next turn on, with the same machine and the whole conversation.
use super::{can_plan, draft::draft_agent, Cloud, Link, RemoteEvent};
use crate::{Event, Session};
use anyhow::{ensure, Result};
use reqwest::Method;
use serde_json::{json, Value};

/// What the task's next turn runs on: the user's choice while it waits, else what it has.
pub(super) fn chosen(task: &Value) -> &Value {
    let next = &task["nextAgent"];
    if next.is_object() { next } else { &task["agent"] }
}

/// Who can pay for an agent's models, as the cloud lists it, and who pays for a task's.
fn payers(agent: &Value) -> Vec<&str> {
    let modes = match agent["credentialModes"].as_array() {
        Some(modes) => modes.iter().filter_map(Value::as_str).collect(),
        None => agent["credentialMode"].as_str().into_iter().collect::<Vec<_>>(),
    };
    modes.into_iter().filter(|mode| is_payer(mode)).collect()
}
fn is_payer(mode: &str) -> bool {
    matches!(mode, "ploy_ai" | "api_key")
}
pub(super) fn payer(agent: &Value) -> Option<&str> {
    agent["credentialSource"].as_str().filter(|mode| is_payer(mode))
}

/// What changes with the next turn, for the app to say before the message goes out. As `switchingOf` in
/// apps/desktop/src/lib/cloudModel.ts.
pub(super) fn switching(task: &Value) -> Option<Value> {
    let (now, next) = (&task["agent"], &task["nextAgent"]);
    let (from, to) = (now["family"].as_str()?, next["family"].as_str()?);
    let images = task["attachments"].as_array().is_some_and(|images| !images.is_empty());
    Some(json!({
        "from": from,
        "planOff": now["plan"] == true && next["plan"] != true && !can_plan(to),
        "payer": payer(next).filter(|other| payer(now) != Some(other)),
        "images": from != to && images,
    }))
}

impl Cloud {
    /// With the chat's lock held.
    pub(super) async fn switch_task_model(
        &self,
        link: &Link,
        session_id: &str,
        family: &str,
        model: &str,
        effort: Option<&str>,
    ) -> Result<Session> {
        let caps = self.read("/v1/capabilities", Some(&link.fingerprint)).await?;
        ensure!(
            caps["features"]["taskModels"] == true,
            "Suneiro Cloud can't change the model of a task yet"
        );
        let agent = draft_agent(&caps, family)?;
        ensure!(
            agent["models"]
                .as_array()
                .is_some_and(|models| models.iter().any(|m| m.as_str() == Some(model))),
            "Selected model is not advertised for this cloud agent; no fallback was substituted"
        );
        let (present, next) = (&link.projection["task"]["agent"], &link.projection["task"]["nextAgent"]);
        let same = present["family"] == family;
        let mut choice = json!({"model":model,"family":family});
        // Always named, so that it never changes unseen: as before where that is possible, else the other agent's usual one.
        let (offered, before) = (payers(agent), payer(present));
        let stays = before.filter(|payer| same || offered.contains(payer));
        if let Some(payer) = stays.or(offered.first().copied()).or(before) {
            choice["credentialSource"] = json!(payer);
        }
        // Back to what the task has, with the effort it has: then nothing waits any more.
        let back = same && present["model"] == model;
        if let Some(effort) = effort.or(present["effort"].as_str().filter(|_| back)) {
            choice["effort"] = json!(effort);
        }
        // Plan that was switched for a waiting choice is still wanted with another one. Left out, the cloud takes the task's.
        if next["family"].as_str().is_some_and(can_plan) && can_plan(family) {
            choice["plan"] = json!(next["plan"] == true);
        }
        self.choose(link, session_id, choice).await?;
        self.store.session(session_id)
    }

    /// Plan for the next turn, as part of the choice that waits for it: the settings of the agent that runs can't change
    /// during a turn. `false`: none waits.
    pub(super) async fn plan_with_choice(&self, link: &Link, session_id: &str, plan: bool) -> Result<bool> {
        let next = &link.projection["task"]["nextAgent"];
        if !next.is_object() {
            return Ok(false);
        }
        let mut choice = json!({"plan":plan});
        for field in ["model", "family", "credentialSource", "effort"] {
            if next[field].is_string() {
                choice[field] = next[field].clone();
            }
        }
        self.choose(link, session_id, choice).await?;
        Ok(true)
    }

    /// Accepted during a turn, too, which isn't touched.
    async fn choose(&self, link: &Link, session_id: &str, choice: Value) -> Result<()> {
        let snapshot = self
            .mutate(link, "model", "model", Method::PUT, choice)
            .await?;
        ensure!(
            snapshot["task"]["id"].as_str() == link.task_id.as_deref(),
            "Cloud snapshot task mismatch"
        );
        if self.store.cloud_snapshot(&link.workspace_id, &snapshot)? {
            self.emit_snapshot(session_id, &snapshot, &link.projection, true)?;
        }
        Ok(())
    }

    /// The chat shows what the next message runs on, also when another device chose it.
    pub(super) fn take_model(&self, session: &Session, task: &Value) -> Result<()> {
        let agent = chosen(task);
        let Some(model) = agent["model"].as_str() else { return Ok(()) };
        let family = agent["family"]
            .as_str()
            .filter(|family| matches!(*family, "claude" | "codex" | "opencode"))
            .unwrap_or(&session.agent_id);
        let same = family == session.agent_id && session.model.as_deref() == Some(model);
        // A change of the effort alone is known here before the task has it.
        let effort = agent["effort"].as_str().or(session.effort.as_deref().filter(|_| same));
        if same && effort == session.effort.as_deref() {
            return Ok(());
        }
        self.store.conn.lock().execute(
            "UPDATE sessions SET agent_id=?2,model=?3,effort=?4 WHERE id=?1",
            (&session.id, family, model, effort),
        )?;
        self.emitter.emit_remote(Event::SessionChanged {
            session: self.store.session(&session.id)?,
        });
        Ok(())
    }

    /// Whether the next message can have images. An agent that has not started for this task yet counts as its list says.
    pub(super) fn takes_images(&self, task: &Value) -> bool {
        let family = &chosen(task)["family"];
        if family == &task["agent"]["family"] {
            return task["runtimeCapabilities"]["images"] == true;
        }
        let agents = self.agents.lock();
        let found = agents.as_array().and_then(|agents| agents.iter().find(|a| &a["family"] == family));
        found.is_some_and(|agent| agent["images"] == true)
    }
}

/// The line in the chat where the other model begins. Root's own event of this name has no family.
pub(super) fn switched(session: &str, event: &RemoteEvent, ts: i64) -> Option<Value> {
    let model = |agent: &Value| {
        let model = agent["model"].as_str().unwrap_or("");
        Some(json!({"agent":agent["family"].as_str()?,"model":model,"name":model}))
    };
    let (from, to) = (model(&event.payload["from"])?, model(&event.payload["to"])?);
    let mut line = json!({"type":"modelSwitched","sessionId":session,"from":from,"to":to,"ts":ts});
    if event.payload["from"]["plan"] == true && event.payload["to"]["plan"] == false {
        line["planOff"] = json!(true);
    }
    Some(line)
}

/// What the event says of the task's model.
pub(super) fn project(task: &mut Value, event: &RemoteEvent) {
    let p = &event.payload;
    match event.kind.as_str() {
        "model_selected" if p["pending"] == true && p["agent"].is_object() => task["nextAgent"] = p["agent"].clone(),
        "model_selected" => {
            task.as_object_mut().map(|task| task.remove("nextAgent"));
        }
        "model_changed" if p["to"]["family"].is_string() => {
            let other = p["to"]["family"] != task["agent"]["family"];
            task["agent"] = p["to"].clone();
            let Some(task) = task.as_object_mut() else { return };
            task.remove("nextAgent");
            // Those of the agent before.
            if other {
                task.insert("configOptions".into(), json!([]));
                task.remove("runtimeCapabilities");
            }
        }
        _ => {}
    }
}

/// What ran in each turn: after a change what it says, and before the first one of these events what that one had.
pub(super) struct Ran(Value);
impl Ran {
    pub(super) fn before(events: &[RemoteEvent], task: &Value) -> Self {
        let first = events.iter().find(|e| e.kind == "model_changed");
        Self(first.map_or(&task["agent"], |e| &e.payload["from"]).clone())
    }
    pub(super) fn follow(&mut self, event: &RemoteEvent) {
        if event.kind == "model_changed" {
            self.0 = event.payload["to"].clone();
        }
    }
    pub(super) fn family(&self) -> Option<&str> {
        self.0["family"].as_str()
    }
    pub(super) fn model(&self) -> Option<&str> {
        self.0["model"].as_str()
    }
}
