use std::sync::Arc;

use serde_json::json;
use suneiro_core::{AgentDef, Core, Event, Repo, Workspace};

fn fixture() -> (tempfile::TempDir, Arc<Core>, Workspace) {
    let dir = tempfile::tempdir().unwrap();
    let core = Core::new(dir.path(), Arc::new(|_| {})).unwrap();
    let mut settings = core.settings();
    settings.workspaces_root = dir.path().join("workspaces").to_string_lossy().into_owned();
    core.save_settings(&settings).unwrap();
    core.store.add_repo(&Repo {
        id: "repo".into(),
        name: "fixture".into(),
        path: dir.path().to_string_lossy().into_owned(),
        default_branch: "main".into(),
    }).unwrap();
    let ws = Workspace {
        id: "cloud-workspace".into(),
        repo_id: "repo".into(),
        name: "cloud-task".into(),
        branch: "cloud/task".into(),
        base_branch: "main".into(),
        path: "phantom://cloud-workspace".into(),
        status: "ready".into(),
        created_at: 0,
        title: String::new(),
        archived_at: None,
        delete_at: None,
        unread: false,
    };
    core.store.add_workspace(&ws).unwrap();
    (dir, core, ws)
}

#[tokio::test]
async fn cloud_session_creation_never_warms_or_spawns_a_local_agent() {
    let (dir, core, ws) = fixture();
    let marker = dir.path().join("unexpected-local-process");
    core.agents.register(AgentDef {
        id: "trap".into(),
        name: "Must never run".into(),
        command: "sh".into(),
        args: vec!["-c".into(), format!("touch '{}'", marker.display())],
    });
    let session = core.create_session(&ws.id, "trap", None, None).unwrap();
    assert!(!core.agents.is_running(&session.id));
    assert!(core.agents.prompt(&session.id, "must stay remote".into()).unwrap_err().to_string().contains("cloud backend"));
    assert!(core.agents.preset(&session.id, false, None, None).unwrap_err().to_string().contains("cloud backend"));
    assert!(core.create_session(&ws.id, "trap", None, None).unwrap_err().to_string().contains("one primary chat"));
    core.agents.warm_up(&session.id);
    tokio::task::yield_now().await;
    assert!(!marker.exists());
    assert_eq!(core.activity().agents, 0);
    core.shutdown();
}

#[tokio::test]
async fn cloud_identifiers_are_never_passed_to_local_git_or_a_pty() {
    let (_dir, core, ws) = fixture();
    let errors = [
        core.push(&ws.id).await.unwrap_err(),
        core.commit_all(&ws.id, "not local").await.unwrap_err(),
        core.commit_and_push(&ws.id).await.unwrap_err(),
        core.sync_status(&ws.id).await.unwrap_err(),
        core.merge_base_branch(&ws.id).await.unwrap_err(),
        core.abort_merge(&ws.id).await.unwrap_err(),
        core.revert_file(&ws.id, "file").await.unwrap_err(),
        core.pr_status(&ws.id).await.unwrap_err(),
        core.pr_details(&ws.id).await.unwrap_err(),
        core.create_pr(&ws.id, "title", "body").await.unwrap_err(),
        core.merge_pr(&ws.id).await.unwrap_err(),
        core.draft_pr(&ws.id).await.unwrap_err(),
    ];
    for error in errors {
        assert!(error.to_string().contains("no local process was started"), "{error:#}");
    }
    let error = core.open_terminal(&ws.id, "never-local", 80, 24, None, |_| {}, || {}).unwrap_err();
    assert!(error.to_string().contains("no local process was started"));
    core.shutdown();
}

#[tokio::test]
async fn restricted_legacy_cloud_sessions_cannot_elevate_or_start() {
    let (_dir, core, ws) = fixture();
    let session = core.create_session(&ws.id, "claude", None, None).unwrap();
    core.store.set_setting(&format!("review_session:{}", session.id), "{}").unwrap();
    let error = core.send_prompt(&session.id, "no elevation".into(), vec![], None).await.unwrap_err();
    assert!(error.to_string().contains("restricted sessions"));
    assert!(core.set_plan_mode(&session.id, false).await.unwrap_err().to_string().contains("restricted sessions"));
    assert!(core.set_config(&session.id, "mode", json!("bypassPermissions")).await.unwrap_err().to_string().contains("restricted sessions"));
    assert!(core.respond_permission(&session.id, "permission", Some("allow".into())).await.unwrap_err().to_string().contains("restricted sessions"));
    assert!(core.configure_cloud_session(&session.id, "codex", Some("verified-cheap-fixture".into()), None).await.unwrap_err().to_string().contains("restricted sessions"));
    assert!(core.cloud_workspace_operation(&ws.id, json!({"operation":"commit","message":"do not elevate","confirm":true})).await.unwrap_err().to_string().contains("restricted sessions"));
    assert!(core.cloud_recovery_preview(&ws.id).await.unwrap_err().to_string().contains("restricted sessions"));
    assert!(core.cloud_recovery_status(&ws.id).await.unwrap_err().to_string().contains("restricted sessions"));
    assert!(core.cloud_request_recovery(&ws.id,suneiro_core::cloud::CloudRecoveryConfirmation{preview_id:uuid::Uuid::new_v4().to_string(),task_id:"task".into(),conversation_id:"conversation".into(),source_revision:"a".repeat(40),execution_expires_at:Some(2_000_000_000_000),request:suneiro_core::cloud::CloudRecoveryRequest{generation:uuid::Uuid::new_v4().to_string(),expected_last_seq:1,expected_revision:"a".repeat(40),expected_content_hash:"b".repeat(64)}}).await.unwrap_err().to_string().contains("restricted sessions"));
    core.shutdown();
}

#[tokio::test]
async fn cloud_delegation_cannot_silently_create_a_local_checkout() {
    use suneiro_core::delegation::{Isolation, Relation, TaskBase, TaskRequest};
    let (_dir, core, ws) = fixture();
    let session = core.create_session(&ws.id, "claude", None, None).unwrap();
    for (index, isolation) in [Isolation::Isolated, Isolation::SameWorkspace].into_iter().enumerate() {
        let error = core.delegate(&session.id, TaskRequest {
            request_key: format!("cloud-source-{index}"), relation: Relation::Child,
            isolation, base: TaskBase::RepoDefault, agent_id: "claude".into(),
            model: None, effort: None, brief: "Keep this task in cloud".into(),
            acceptance_criteria: "Never create a local checkout".into(), selected_context: String::new(),
        }).await.unwrap_err();
        assert!(error.to_string().contains("cloud delegation"), "{error:#}");
        assert_eq!(core.store.workspaces().unwrap().len(), 1);
        assert!(core.delegation.reports(&session.id).unwrap().is_empty());
    }
    core.shutdown();
}

#[test]
fn observing_a_remote_turn_preserves_shared_admission_limits() {
    let (_dir, core, ws) = fixture();
    let admissions = suneiro_core::supervision::Admissions::default();
    let mut controls = core.store.repo_controls(&ws.repo_id).unwrap();
    controls.max_concurrent = 1;
    controls.paused = true;
    core.store.save_repo_controls(&ws.repo_id, &controls).unwrap();
    let permit = admissions.observe_running("remote-running", &ws.repo_id).unwrap();
    assert!(admissions.observe_running("remote-running", &ws.repo_id).is_none());
    controls.paused = false;
    core.store.save_repo_controls(&ws.repo_id, &controls).unwrap();
    assert!(admissions.admit(&core.store, "another-turn", &ws.repo_id).unwrap_err().to_string().contains("concurrency"));
    drop(permit);
    let admitted = admissions.admit(&core.store, "another-turn", &ws.repo_id).unwrap();
    drop(admitted);
}

#[test]
fn cloud_envelopes_preserve_remote_sequence_without_local_transcript_duplication() {
    let event = Event::CloudEvent {
        session_id: "session".into(),
        seq: 42,
        event: json!({"type":"sessionUpdate","sessionId":"session","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"hello"}}}),
    };
    assert!(event.persist_key().is_none());
    let value = serde_json::to_value(event).unwrap();
    assert_eq!(value["type"], "cloudEvent");
    assert_eq!(value["sessionId"], "session");
    assert_eq!(value["seq"], 42);
    assert_eq!(value["event"]["update"]["content"]["text"], "hello");
}

#[tokio::test]
async fn saved_changes_are_only_read_for_a_cloud_workspace() {
    let (_dir, core, ws) = fixture();
    let local = Workspace { id: "local-workspace".into(), path: "/nonexistent/local".into(), ..ws };
    core.store.add_workspace(&local).unwrap();
    let error = core.cloud_saved_changes(&local.id, None).await.unwrap_err();
    assert!(error.to_string().contains("not a cloud task"));
    core.shutdown();
}
