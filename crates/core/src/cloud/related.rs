//! A related cloud chat always owns a separate checkout pinned to committed source.
use super::{
    cache::{Link, RelatedBinding},
    Cloud,
};
use crate::{Event, Session, Workspace};
use anyhow::{ensure, Context, Result};
use serde_json::json;
use std::sync::Arc;
impl Cloud {
    pub async fn create_related_workspace(
        self: &Arc<Self>,
        parent_session_id: &str,
        relation: &str,
        agent_id: Option<&str>,
        model: Option<&str>,
        effort: Option<&str>,
        max_depth: u8,
    ) -> Result<Workspace> {
        ensure!(
            matches!(relation, "child" | "sibling"),
            "Related cloud relation must be child or sibling"
        );
        let source_link = self.session_link(parent_session_id)?;
        let source = self.store.session(parent_session_id)?;
        let source_workspace = self.store.workspace(&source.workspace_id)?;
        ensure!(
            source_workspace.status != "archived",
            "Restore the source cloud workspace before creating a related task"
        );
        let caps = self
            .require_feature(&source_link, "relatedTasks", Some("tasks:create"))
            .await?;
        let parent = if relation == "child" {
            Some(source.id.clone())
        } else {
            source.parent_session_id.clone()
        };
        let session_id = uuid::Uuid::new_v4().to_string();
        crate::store::validate_parent(
            &self.store.conn.lock(),
            &session_id,
            &source.workspace_id,
            parent.as_deref(),
            max_depth,
        )?;
        let family = agent_id.unwrap_or(&source.agent_id);
        let agent = caps["agents"]
            .as_array()
            .and_then(|agents| {
                agents
                    .iter()
                    .find(|a| a["family"] == family && a["available"] == true)
            })
            .context("Related task agent is not advertised or available in cloud")?;
        let selected_model = model
            .map(str::to_owned)
            .or_else(|| {
                if family == source.agent_id {
                    source.model.clone()
                } else {
                    None
                }
            })
            .or_else(|| agent["models"][0].as_str().map(str::to_owned))
            .context("Related task requires an advertised cloud model")?;
        ensure!(
            agent["models"]
                .as_array()
                .is_some_and(|models| models.iter().any(|m| m == &selected_model)),
            "Selected related-task model is not advertised for this cloud agent"
        );
        let selected_effort = effort.map(str::to_owned).or_else(|| {
            if family == source.agent_id {
                source.effort.clone()
            } else {
                None
            }
        });
        ensure!(
            selected_effort
                .as_ref()
                .is_none_or(|e| !e.is_empty() && e.len() <= 80),
            "Invalid cloud reasoning effort"
        );
        let (revision, snapshot_id, parent_task_id) = if let Some(task) =
            source_link.task_id.as_deref()
        {
            ensure!(caps["features"]["sourceSnapshots"]==true,"Committed parent HEAD transfer is not available; a stale origin SHA was not substituted");
            let baseline = self
                .workspace_operation(&source.workspace_id, json!({"operation":"list"}))
                .await?;
            let frozen=self.workspace_operation(&source.workspace_id,json!({"operation":"source_snapshot","expectedRevision":baseline["revision"],"expectedContentHash":baseline["contentHash"],"confirm":true})).await?;
            let snapshot = &frozen["sourceSnapshot"];
            ensure!(
                snapshot["version"] == 1
                    && snapshot["parentTaskId"] == task
                    && snapshot["repositoryId"] == source_link.repository_id
                    && snapshot["tenantId"] == caps["auth"]["tenantId"],
                "Cloud source snapshot is not bound to the authorized parent and repository"
            );
            let revision = snapshot["revision"]
                .as_str()
                .filter(|s| super::valid_sha(s))
                .context("Cloud source snapshot omitted committed HEAD")?;
            ensure!(
                snapshot["revision"] == baseline["revision"]
                    && snapshot["revision"] == frozen["revision"],
                "Cloud parent HEAD changed while freezing related source"
            );
            ensure!(
                snapshot["sha256"]
                    .as_str()
                    .is_some_and(|h| h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit()))
                    && snapshot["size"]
                        .as_u64()
                        .is_some_and(|n| n > 0 && n <= 8 * 1024 * 1024)
                    && snapshot["expiresAt"]
                        .as_i64()
                        .is_some_and(|n| n > crate::store::now()),
                "Cloud source snapshot is expired, oversized or unverified"
            );
            let id = snapshot["id"]
                .as_str()
                .context("Cloud source snapshot omitted ID")?;
            uuid::Uuid::parse_str(id)?;
            (
                revision.to_owned(),
                Some(id.to_owned()),
                source_link.task_id.clone(),
            )
        } else {
            let (parent, snapshot) = self.store.cloud_source_ids(&source.workspace_id)?;
            (source_link.revision.clone(), snapshot, parent)
        };
        let id = uuid::Uuid::new_v4().to_string();
        let workspace = Workspace {
            id: id.clone(),
            repo_id: source_workspace.repo_id,
            name: format!("Cloud · Related {}", &id[..8]),
            branch: source_workspace.branch,
            base_branch: source_workspace.base_branch,
            path: format!("phantom://{id}"),
            status: "ready".into(),
            created_at: crate::store::now(),
            title: String::new(),
            archived_at: None,
            delete_at: None,
            unread: false,
        };
        let session = Session {
            id: session_id,
            workspace_id: id.clone(),
            agent_id: family.into(),
            acp_session_id: None,
            title: String::new(),
            created_at: crate::store::now(),
            model: Some(selected_model),
            effort: selected_effort,
            parent_session_id: parent,
        };
        let link = Link {
            workspace_id: id,
            session_id: Some(session.id.clone()),
            task_id: None,
            fingerprint: source_link.fingerprint,
            repository_id: source_link.repository_id,
            remote_url: source_link.remote_url,
            revision,
            cursor: 0,
            projection: json!({}),
        };
        let binding = RelatedBinding {
            source_session_id: parent_session_id,
            relation,
            max_depth,
            parent_task_id: parent_task_id.as_deref(),
            source_snapshot_id: snapshot_id.as_deref(),
        };
        self.store
            .cloud_create_related(&workspace, &link, &session, &binding)?;
        let plan = self
            .store
            .setting(&format!("cloud_plan:{parent_session_id}"))?
            .unwrap_or_else(|| "false".into());
        self.store
            .set_setting(&format!("cloud_plan:{}", session.id), &plan)?;
        self.emitter.emit_remote(Event::WorkspaceAdded {
            workspace: workspace.clone(),
        });
        self.emitter.emit_remote(Event::SessionAdded { session });
        Ok(workspace)
    }
}
