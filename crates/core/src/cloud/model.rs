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
        let mut choice = json!({"model":model,"family":family});
        if let Some(effort) = effort {
            choice["effort"] = json!(effort);
        }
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
        self.store.session(session_id)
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
    Some(json!({"type":"modelSwitched","sessionId":session,"from":from,"to":to,"ts":ts}))
}

/// What the event says of the task's model.
pub(super) fn project(task: &mut Value, event: &RemoteEvent) {
    let p = &event.payload;
    // Plan stays with an agent that has it.
    let with = |agent: &Value| {
        let mut agent = agent.clone();
        let plans = task["agent"]["plan"] == true && agent["family"].as_str().is_some_and(can_plan);
        agent["plan"] = json!(plans);
        agent
    };
    match event.kind.as_str() {
        "model_selected" if p["pending"] == true && p["agent"].is_object() => task["nextAgent"] = with(&p["agent"]),
        "model_selected" => {
            task.as_object_mut().map(|task| task.remove("nextAgent"));
        }
        "model_changed" if p["to"]["family"].is_string() => {
            let other = p["to"]["family"] != task["agent"]["family"];
            task["agent"] = with(&p["to"]);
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
