//! The changes of a task that Suneiro Cloud saved last, for a workspace that can't be shown as it is now.
use super::*;

/// The whole task's diff against its start commit. `SavedChanges` in `lib/api.ts`; the web's `savedChanges` makes the same.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedChanges {
    pub diff: String,
    /// When the files were read, in milliseconds.
    pub saved_at: i64,
    /// It belongs to the last turn.
    pub after_last_turn: bool,
    /// Its turn was not over yet.
    pub during_turn: bool,
    /// The task's start commit, if that is a full hash.
    pub base: Option<String>,
}

/// The largest diff the cloud saves.
const MAX_BYTES: usize = 1024 * 1024;

/// The turn's command in the name of a whole task's diff. The runner's own `<commandId>.diff` has no new files and isn't one.
/// `savedDiffOf` in `phantomEvents.ts`.
/// `repository`: of an added repository; without it, the task's first one.
pub(super) fn saved_diff_of<'a>(artifact: &'a Value, repository: Option<&str>) -> Option<&'a str> {
    if artifact["kind"] != "diff" || artifact["repositoryId"].as_str() != repository {
        return None;
    }
    let name = artifact["name"].as_str()?;
    let command = match repository {
        None => name.strip_suffix(".changes.diff")?,
        Some(_) => name.strip_suffix(".diff")?.split_once(".changes.")?.0,
    };
    (command.len() == 36 && uuid::Uuid::parse_str(command).is_ok()).then_some(command)
}

/// The cloud's times are UTC. Another form is no time, so nobody reads a wrong one.
fn time(value: &Value) -> Option<i64> {
    let text = value.as_str().filter(|s| s.ends_with('Z'))?;
    crate::conductor::parse_ts(text)
}

/// The newest of them. Of two with the same time it is the later one in the list, as on the web.
fn newest<'a>(task: &'a Value, repository: Option<&str>) -> Result<Option<(&'a Value, i64)>> {
    let mut newest: Option<(&Value, i64)> = None;
    for artifact in task["artifacts"].as_array().into_iter().flatten() {
        let known = artifact["id"]
            .as_str()
            .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok());
        if !known || saved_diff_of(artifact, repository).is_none() {
            continue;
        }
        let at = time(&artifact["createdAt"]).context("The saved changes have no time")?;
        if newest.is_none_or(|(_, before)| at >= before) {
            newest = Some((artifact, at));
        }
    }
    Ok(newest)
}

impl Cloud {
    /// The last saved changes, or none. Only reads: it sends no command, starts no machine and leaves the stored review as it is.
    pub async fn saved_changes(
        &self,
        workspace_id: &str,
        repository_id: Option<&str>,
    ) -> Result<Option<SavedChanges>> {
        let link = self.owned_workspace(workspace_id)?;
        let added = repository_id.filter(|id| *id != link.repository_id);
        let Some(task_id) = link.task_id.as_deref() else {
            return Ok(None);
        };
        let caps = self
            .read("/v1/capabilities", Some(&link.fingerprint))
            .await?;
        if caps["features"]["savedChanges"] != true {
            return Ok(None);
        }
        let mut again = true;
        loop {
            let answer = self
                .read(
                    &format!("/v1/tasks/{}", http::segment(task_id)),
                    Some(&link.fingerprint),
                )
                .await?;
            let task = &answer["task"];
            ensure!(
                task["id"] == task_id,
                "Cloud answered about a different task"
            );
            let source = match added {
                None => &task["source"],
                Some(id) => task["additionalSources"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .find(|source| source["repositoryId"] == id)
                    .context("This repository is not in the task")?,
            };
            let Some((artifact, saved_at)) = newest(task, added)? else {
                return Ok(None);
            };
            let path = format!(
                "/v1/tasks/{}/artifacts/{}",
                http::segment(task_id),
                http::segment(artifact["id"].as_str().unwrap_or_default())
            );
            let response = match http::response(
                &self.client,
                &self.auth,
                Method::GET,
                &path,
                None,
                None,
                Some(&link.fingerprint),
            )
            .await
            {
                // A newer save has replaced it since the task was read.
                Err(error) if again && http::has_status(&error, 404) => {
                    again = false;
                    continue;
                }
                response => response?,
            };
            let bytes = http::read_limited(response, MAX_BYTES).await?;
            ensure!(
                artifact["sha256"].as_str() == Some(super::images::sha256(&bytes).as_str()),
                "The saved changes failed verification"
            );
            let command = saved_diff_of(artifact, added);
            let turns = task["turns"].as_array().map(Vec::as_slice).unwrap_or(&[]);
            let turn = turns.iter().find(|t| t["commandId"].as_str() == command);
            return Ok(Some(SavedChanges {
                diff: String::from_utf8_lossy(&bytes).into_owned(),
                saved_at,
                after_last_turn: turns
                    .last()
                    .is_some_and(|t| t["commandId"].as_str() == command),
                // A turn that still runs has no `completedAt`.
                during_turn: turn
                    .is_some_and(|t| time(&t["completedAt"]).is_none_or(|end| saved_at < end)),
                base: source["revision"]
                    .as_str()
                    .filter(|r| valid_sha(r))
                    .map(str::to_owned),
            }));
        }
    }
}
