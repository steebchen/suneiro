//! A task whose machine has stopped, or stops, while the cloud keeps its files: at its time limit, with all its model
//! requests used, after a Stop or a failure. Only the task's own `pauseState` says so, never its status, a code, a clock or
//! an event. The words are the app's (`pauseText` in `lib/taskFailure.ts`), as on the web: *Paused at the time limit, and
//! Continue* in `docs/WEB.md`. A message that goes on is a paid turn, so only the user sends one, and only while the task
//! is still paused.
use super::{cache::Link, http::Refusal, Cloud};
use crate::Event;
use anyhow::{Context, Result};
use serde_json::{json, Value};

/// Reasons of a `status` event that the task has news of its pause: nothing failed (`PAUSE_NEWS` in `taskFailure.ts`).
const NEWS: [&str; 5] = [
    "paused_at_limit",
    "paused_machine_lost",
    "task_requests_used_up",
    TASK_ENDED,
    "files_gone",
];
/// Any end before the limit. What the task said of it stays true beside the pause.
pub(super) const TASK_ENDED: &str = "task_ended";
/// The cloud took the message that was to go on, and then the machine didn't start.
pub(super) const CONTINUE_FAILED: &str = "continue_failed";
/// As above, for a model that was chosen for the task and could not be started.
pub(super) const MODEL_SWITCH_FAILED: &str = "model_switch_failed";
/// Without the cloud's own words. Same text as in `taskFailure.ts`.
pub(super) const NOT_CONTINUED: &str = "This task could not be continued, and the agent didn't get your message. If its files can still be kept, you can try again once the task has stopped. That can take up to its full time limit.";

/// `pausing`: the machine is stopping. `paused`: a message goes on with the files. `files_gone`: the task is over.
pub(super) fn state(task: &Value) -> Option<&str> {
    task["pauseState"].as_str().filter(|state| {
        task["status"] != "expired" && matches!(*state, "pausing" | "paused" | "files_gone")
    })
}
/// Whether its files are kept, now or perhaps in a moment.
pub(super) fn is_paused(task: &Value) -> bool {
    state(task).is_some_and(|state| state != "files_gone")
}
pub(super) fn is_news(reason: &Value) -> bool {
    reason.as_str().is_some_and(|reason| NEWS.contains(&reason))
}
/// A normalized event that says the task has ended. Whether it is only paused, the task itself says.
pub(super) fn is_end(event: &Value) -> bool {
    event["type"] == "sessionState" && event["state"] == "error"
}
/// The same without the end: a paused task never looks failed.
pub(super) fn without_end(event: &mut Value) {
    if is_end(event) {
        event["state"] = json!("idle");
        event["error"] = Value::Null;
        event["phase"] = Value::Null;
    }
}

impl Cloud {
    /// Tells the UI that the task is paused, and once that it isn't any more.
    pub(super) fn emit_pause(&self, session: &str, workspace_id: &str, task: &Value) -> Result<()> {
        let state = state(task);
        {
            let mut told = self.paused.lock();
            let before = match state {
                Some(_) => told.insert(session.into()),
                None => told.remove(session),
            };
            if state.is_none() && !before {
                return Ok(());
            }
        }
        let ended_before = state.is_some() && task["pauseReason"] == TASK_ENDED;
        self.emitter.emit_remote(Event::CloudPause {
            session_id: session.into(),
            task_id: task["id"].as_str().unwrap_or("").into(),
            pause: state.map(str::to_owned),
            reason: task["pauseReason"].as_str().map(str::to_owned),
            kept_until: task["keptUntil"]
                .as_i64()
                .filter(|_| state == Some("paused")),
            cause: if ended_before {
                self.store.cloud_failed_turn(workspace_id)?
            } else {
                None
            },
        });
        Ok(())
    }
    /// The task goes on only if it is still paused, as the cloud says right before. If another device was first, this
    /// message would be a second paid turn that nobody asked for.
    pub(super) async fn still_paused(&self, link: &Link) -> Result<()> {
        let task = link.task_id.as_deref().context("Cloud task not started")?;
        let snapshot = self.task_snapshot(link, task).await?;
        let task = &snapshot["task"];
        if self.is_gone(link, task)? {
            return Err(Refusal::own(
                "chat_deleted",
                "This task was deleted, so nothing was sent",
            ));
        }
        if task["status"] == "archived" {
            return Err(Refusal::own(
                "task_unavailable",
                "This task is archived, so nothing was sent",
            ));
        }
        let code = match state(task) {
            Some("paused") => return Ok(()),
            Some("pausing") => "pause_pending",
            Some(_) => "files_gone",
            None => "turn_active",
        };
        Err(Refusal::own(
            code,
            "The task isn't paused any more, so nothing was sent",
        ))
    }
}
