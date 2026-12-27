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

impl Cloud {
    pub async fn saved_changes(&self, _workspace_id: &str) -> Result<Option<SavedChanges>> {
        bail!("Not there yet")
    }
}
