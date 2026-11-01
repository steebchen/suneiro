// Deterministic resource-recovery contracts; no provider inference or VM calls.
struct RecoverySimulation {
    task: String,
    generation: String,
    conversation: String,
    old_attempt: String,
    new_attempt: String,
    deadline: i64,
    last_seq: u64,
    enabled: bool,
    writable: bool,
    available: bool,
    question: bool,
    phase: String,
    key: Option<String>,
    drop_ack: bool,
    reject: Option<u16>,
    status_error: Option<u16>,
    wrong_conversation: bool,
    wrong_source: bool,
    extended_deadline: bool,
    wrong_epoch: bool,
    private_receipt_field: bool,
    durable_before_post: bool,
    store: Option<Arc<Store>>,
    events: Vec<Value>,
}
impl RecoverySimulation {
    fn backup(&self) -> Value {
        json!({"version":1,"generation":self.generation,"capturedSeq":1,"publishedSeq":2,"revision":"b".repeat(40),"contentHash":"c".repeat(64),"createdAt":"2026-10-31T00:00:00.000Z"})
    }
    fn receipt(&self) -> Value {
        let mut value = json!({"status":self.phase,"conversationId":if self.wrong_conversation{"replacement-conversation"}else{&self.conversation}});
        if matches!(self.phase.as_str(), "reserved" | "restored") {
            value["attemptId"] = json!(self.new_attempt);
            value["epoch"] = json!(if self.wrong_epoch { 1 } else { 2 });
        }
        if self.private_receipt_field {
            value["bootId"] = json!("must-not-escape-private-boot");
        }
        value
    }
    fn snapshot(&self) -> Value {
        let phase = if self.phase == "restored" {
            "idle"
        } else {
            "interrupted"
        };
        let mut task = fixture_task(&self.task, phase, self.last_seq);
        task["conversationId"] = json!(if self.wrong_conversation {
            "replacement-conversation"
        } else {
            &self.conversation
        });
        task["epoch"] = json!(if matches!(self.phase.as_str(), "reserved" | "restored") {
            2
        } else {
            1
        });
        task["attemptId"] = json!(if matches!(self.phase.as_str(), "reserved" | "restored") {
            &self.new_attempt
        } else {
            &self.old_attempt
        });
        task["executionExpiresAt"] =
            json!(self.deadline + if self.extended_deadline { 600000 } else { 0 });
        task["availabilityReason"] = if phase == "interrupted" {
            json!("host_lost")
        } else {
            Value::Null
        };
        task["turns"] = json!([{"id":"completed-turn","commandId":"completed-command","outcome":"completed","createdAt":"2026-10-31T00:00:00Z"}]);
        if self.wrong_source {
            task["source"]["revision"] = json!("d".repeat(40));
        }
        if self.question {
            task["pendingRequests"] = json!([{"id":"question","kind":"question","version":1,"message":"Do not answer implicitly","schema":{"type":"object"},"acpRequest":{}}]);
        }
        snapshot(task)
    }
    fn event(&self, seq: u64, kind: &str, payload: Value) -> Value {
        json!({"schemaVersion":1,"id":format!("recovery-{seq}"),"taskId":self.task,"seq":seq,"turnId":null,"ts":"2026-10-31T00:00:00.000Z","type":kind,"payload":payload})
    }
    fn restore(&mut self) {
        self.phase = "restored".into();
        let seq = self.last_seq + 1;
        self.events.push(self.event(seq,"recovery_restored",json!({"generation":self.generation,"attemptId":self.new_attempt,"epoch":2,"conversationId":self.conversation})));
        self.last_seq = seq;
        let seq = self.last_seq + 1;
        self.events
            .push(self.event(seq, "status", json!({"status":"idle"})));
        self.last_seq = seq;
    }
}
async fn recovery_server() -> (Server, Arc<Mutex<RecoverySimulation>>) {
    let mut simulation = RecoverySimulation {
        task: uuid::Uuid::new_v4().to_string(),
        generation: uuid::Uuid::new_v4().to_string(),
        conversation: "same-saved-conversation".into(),
        old_attempt: uuid::Uuid::new_v4().to_string(),
        new_attempt: uuid::Uuid::new_v4().to_string(),
        deadline: crate::store::now() + 600000,
        last_seq: 3,
        enabled: true,
        writable: true,
        available: true,
        question: false,
        phase: "stopping".into(),
        key: None,
        drop_ack: false,
        reject: None,
        status_error: None,
        wrong_conversation: false,
        wrong_source: false,
        extended_deadline: false,
        wrong_epoch: false,
        private_receipt_field: false,
        durable_before_post: false,
        store: None,
        events: Vec::new(),
    };
    simulation.events=vec![simulation.event(1,"turn_completed",json!({"stopReason":"end_turn"})),simulation.event(2,"recovery_backup",simulation.backup()),simulation.event(3,"status",json!({"status":"interrupted","reason":"host_lost","executionExpiresAt":simulation.deadline}))];
    let state = Arc::new(Mutex::new(simulation));
    let shared = state.clone();
    let fixture=server(move|r|{
        let mut state=shared.lock();
        if r.path=="/v1/capabilities" {let mut caps=capabilities();caps["features"]["recovery"]=json!(state.enabled);if r.headers.get("authorization").is_some_and(|value|value=="Bearer different-recovery-account"){caps["auth"]["keyId"]=json!("different-key-id");}caps["auth"]["capabilities"]=if state.writable{json!(["tasks:read","tasks:write","tasks:create"])}else{json!(["tasks:read"])};return Reply::ok(caps);}
        if r.path=="/v1/tasks?limit=100" {return Reply::ok(json!({"tasks":[]}));}
        if r.path==format!("/v1/tasks/{}",state.task) {return Reply::ok(state.snapshot());}
        if r.path==format!("/v1/tasks/{}/recovery",state.task) {return Reply::ok(json!({"lastSeq":state.last_seq,"backups":[state.backup()],"available":state.available,"reason":if state.available{Value::Null}else{json!("No protected boundary is currently recoverable")}}));}
        if r.path==format!("/v1/tasks/{}/recovery/resume",state.task) {
            if r.method=="POST" {
                if let Some(status)=state.reject{return Reply::error(status);}
                let key=r.headers.get("idempotency-key").unwrap().clone();
                assert!(key.len()>=8 && key.len()<=200);assert_eq!(r.body.as_object().unwrap().len(),4);assert_eq!(r.body["generation"],state.generation);assert_eq!(r.body["expectedRevision"],"b".repeat(40));assert_eq!(r.body["expectedContentHash"],"c".repeat(64));
                let store=state.store.as_ref().unwrap();let (saved,phase):(String,String)=store.conn.lock().query_row("SELECT request,state FROM cloud_commands WHERE id=?1 AND kind='recovery'",[&key],|row|Ok((row.get(0)?,row.get(1)?))).unwrap();let saved:Value=serde_json::from_str(&saved).unwrap();assert_eq!(saved["request"],r.body);assert_eq!(phase,"pending");assert_ne!(saved["operationId"],key);state.durable_before_post=true;
                if let Some(original)=&state.key{assert_eq!(&key,original,"client must not admit another recovery after an uncertain acknowledgement");}else{state.key=Some(key);state.last_seq+=1;let seq=state.last_seq;let event=state.event(seq,"status",json!({"status":"interrupted","reason":"recovery_pending"}));state.events.push(event);}
                return Reply{status:202,body:state.receipt(),drop:state.drop_ack};
            }
            if let Some(status)=state.status_error{return Reply::error(status);}
            if state.key.as_ref()!=r.headers.get("idempotency-key"){return Reply::error(404);}
            return Reply::ok(state.receipt());
        }
        if let Some(after)=r.path.strip_prefix(&format!("/v1/tasks/{}/events?after=",state.task)) {let after=after.parse::<u64>().unwrap();return Reply::ok(json!({"events":state.events.iter().filter(|event|event["seq"].as_u64().unwrap()>after).collect::<Vec<_>>(),"lastSeq":state.last_seq,"hasMore":false}));}
        if r.method=="POST" && r.path==format!("/v1/tasks/{}/messages",state.task) {if state.phase!="restored" {return Reply{status:409,body:json!({"error":{"code":"resume_unavailable","message":"Task execution is unavailable"}}),drop:false};}let seq=state.last_seq+1;let event=state.event(seq,"user_message",json!({"text":r.body["prompt"]}));state.events.push(event);state.last_seq=seq;return Reply::ok(json!({"task":state.snapshot()["task"],"commandId":uuid::Uuid::new_v4().to_string()}));}
        Reply::error(404)
    }).await;
    (fixture, state)
}
fn recovery_confirmation(preview: &CloudRecoveryPreview) -> CloudRecoveryConfirmation {
    let backup = &preview.backups[0];
    CloudRecoveryConfirmation {
        preview_id: preview.preview_id.clone(),
        task_id: preview.task_id.clone(),
        conversation_id: preview.conversation_id.clone(),
        source_revision: preview.source_revision.clone(),
        execution_expires_at: preview.execution_expires_at,
        request: CloudRecoveryRequest {
            generation: backup.generation.clone(),
            expected_last_seq: preview.last_seq,
            expected_revision: backup.revision.clone(),
            expected_content_hash: backup.content_hash.clone(),
        },
    }
}

#[tokio::test]
async fn explicit_recovery_is_durable_phase_aware_and_never_replays_or_replaces_identity(
) -> Result<()> {
    let (fixture, server) = recovery_server().await;
    let (_dir, store, cloud, vault, events) = setup(&fixture.endpoint);
    cloud.connect_key("recovery-user-token").await?;
    let task = server.lock().task.clone();
    let (workspace, session) = attach(&store, &cloud, Some(&task));
    server.lock().store = Some(store.clone());
    cloud.connect(&session.id).await?;
    store.add_usage(&crate::store::UsageRecord {
        session_id: session.id.clone(),
        workspace_id: workspace.id.clone(),
        repo_id: workspace.repo_id.clone(),
        agent: "opencode".into(),
        model: "fixture/model".into(),
        ts: 1,
        input_tokens: 10,
        cached_tokens: 0,
        output_tokens: 2,
        cost_usd: Some(0.01),
    })?;
    let usage = serde_json::to_value(store.usage_since(0)?)?;
    let preview = cloud.recovery_preview(&workspace.id).await?;
    assert!(preview.available);
    assert_eq!(preview.source_revision, "a".repeat(40));
    assert_eq!(preview.backups[0].revision, "b".repeat(40));
    let request = recovery_confirmation(&preview);
    events.lock().clear();
    let stopping = cloud
        .request_recovery(&workspace.id, request.clone())
        .await?;
    assert_eq!(stopping.status, CloudRecoveryStatus::Stopping);
    assert!(stopping.requires_explicit_send);
    assert_eq!(stopping.conversation_id, server.lock().conversation);
    assert_eq!(stopping.execution_expires_at, Some(server.lock().deadline));
    assert!(server.lock().durable_before_post);
    let public_operation = stopping.operation_id.clone().unwrap();
    let native_key = server.lock().key.clone().unwrap();
    assert_ne!(public_operation, native_key);
    assert!(!serde_json::to_string(&stopping)?.contains(&native_key));
    let again = cloud.request_recovery(&workspace.id, request).await?;
    assert_eq!(again.operation_id, stopping.operation_id);
    assert_eq!(
        fixture
            .requests
            .lock()
            .iter()
            .filter(|r| r.method == "POST")
            .count(),
        1
    );
    assert!(cloud
        .prompt(&session.id, "must remain unsent".into(), vec![])
        .await
        .is_err());
    assert!(cloud
        .set_config(&session.id, "model", json!("fixture/model"))
        .await
        .is_err());
    assert!(cloud
        .steer(&session.id, "no automatic continuation".into(), vec![])
        .await
        .is_err());
    server.lock().phase = "reserved".into();
    let reserved = cloud.recovery_status(&workspace.id).await?;
    assert_eq!(reserved.status, CloudRecoveryStatus::Reserved);
    assert_eq!(reserved.epoch, Some(2));
    assert!(reserved.requires_explicit_send);
    store.cache_cloud_workspace_result(&workspace.id,&json!({"operation":"review","revision":"a".repeat(40),"contentHash":"c".repeat(64),"files":[],"diff":""}))?;
    server.lock().restore();
    let restored = cloud.recovery_status(&workspace.id).await?;
    assert_eq!(restored.status, CloudRecoveryStatus::Restored);
    assert_eq!(restored.operation_id, stopping.operation_id);
    assert!(restored.requires_explicit_send);
    assert!(store
        .cloud_workspace_result(&workspace.id, "review")?
        .is_none());
    cloud.connect(&session.id).await?;
    assert_eq!(
        cloud
            .recovery_status(&workspace.id)
            .await?
            .expected_last_seq,
        Some(preview.last_seq),
        "receipt confirmation provenance must survive its restored event"
    );
    assert_eq!(
        store.cloud_link(&workspace.id)?.task_id.as_deref(),
        Some(task.as_str())
    );
    assert_eq!(store.cloud_link(&workspace.id)?.revision, "a".repeat(40));
    assert_eq!(store.session(&session.id)?.id, session.id);
    assert_eq!(serde_json::to_value(store.usage_since(0)?)?, usage);
    assert_eq!(
        fixture
            .requests
            .lock()
            .iter()
            .filter(|r| r.method == "POST")
            .count(),
        1
    );
    assert!(!events.lock().iter().any(|e| matches!(
        e["type"].as_str(),
        Some("sessionAdded" | "workspaceAdded" | "userMessage" | "turnEnd")
    )));
    store.cache_cloud_workspace_result(&workspace.id,&json!({"operation":"review","revision":"b".repeat(40),"contentHash":"c".repeat(64),"files":[],"diff":""}))?;
    cloud.recovery_status(&workspace.id).await?;
    assert!(
        store
            .cloud_workspace_result(&workspace.id, "review")?
            .is_some(),
        "duplicate restored polling must not invalidate new-epoch views again"
    );
    cloud
        .prompt(
            &session.id,
            "User explicitly sends after recovery".into(),
            vec![],
        )
        .await?;
    assert!(
        !cloud
            .recovery_status(&workspace.id)
            .await?
            .requires_explicit_send
    );
    assert_eq!(
        fixture
            .requests
            .lock()
            .iter()
            .filter(|r| r.method == "POST" && r.path.ends_with("/messages"))
            .count(),
        1
    );
    let settings: String =
        store
            .conn
            .lock()
            .query_row("SELECT group_concat(value) FROM settings", [], |r| r.get(0))?;
    let records: String = store.conn.lock().query_row(
        "SELECT group_concat(request||COALESCE(response,'')) FROM cloud_commands",
        [],
        |r| r.get(0),
    )?;
    assert!(!settings.contains("recovery-user-token") && !records.contains("recovery-user-token"));
    assert!(!serde_json::to_string(&*events.lock())?.contains(&native_key));
    assert!(vault
        .values
        .lock()
        .values()
        .any(|value| value.contains("recovery-user-token")));
    cloud.detach();
    Ok(())
}

#[tokio::test]
async fn recovery_unknown_ack_and_restart_only_observe_the_original_native_key() -> Result<()> {
    let (fixture, server) = recovery_server().await;
    server.lock().drop_ack = true;
    let (dir, store, cloud, vault, events) = setup(&fixture.endpoint);
    cloud.connect_key("recovery-user-token").await?;
    let task = server.lock().task.clone();
    let (workspace, session) = attach(&store, &cloud, Some(&task));
    server.lock().store = Some(store.clone());
    cloud.connect(&session.id).await?;
    let preview = cloud.recovery_preview(&workspace.id).await?;
    let request = recovery_confirmation(&preview);
    let state = cloud.request_recovery(&workspace.id, request).await?;
    assert_eq!(state.status, CloudRecoveryStatus::Unconfirmed);
    assert!(state.requires_explicit_send);
    let operation = state.operation_id.clone();
    cloud.detach();
    server.lock().store = None;
    drop(cloud);
    drop(store);
    let store = Arc::new(Store::open(&dir.path().join("cloud.sqlite"))?);
    server.lock().store = Some(store.clone());
    let out = events.clone();
    let cloud = Cloud::with_vault(
        store.clone(),
        Emitter {
            store: store.clone(),
            sink: Arc::new(move |event| out.lock().push(serde_json::to_value(event).unwrap())),
        },
        Admissions::default(),
        vault,
    )?;
    server.lock().status_error = Some(503);
    assert!(cloud.connect(&session.id).await.is_ok());
    let unconfirmed = cloud.recovery_status(&workspace.id).await?;
    assert_eq!(unconfirmed.operation_id, operation);
    assert_eq!(unconfirmed.status, CloudRecoveryStatus::Unconfirmed);
    assert!(unconfirmed.requires_explicit_send);
    assert_eq!(
        fixture
            .requests
            .lock()
            .iter()
            .filter(|r| r.method == "POST")
            .count(),
        1
    );
    server.lock().status_error = None;
    server.lock().phase = "reserved".into();
    let reserved = cloud.recovery_status(&workspace.id).await?;
    assert_eq!(reserved.status, CloudRecoveryStatus::Reserved);
    server.lock().restore();
    let restored = cloud.recovery_status(&workspace.id).await?;
    assert_eq!(restored.status, CloudRecoveryStatus::Restored);
    assert!(restored.requires_explicit_send);
    assert_eq!(restored.operation_id, operation);
    assert_eq!(
        fixture
            .requests
            .lock()
            .iter()
            .filter(|r| r.method == "POST")
            .count(),
        1
    );
    cloud.detach();
    Ok(())
}

#[tokio::test]
async fn recovery_stale_scope_pending_questions_and_false_capability_never_provision() -> Result<()>
{
    let (fixture, server) = recovery_server().await;
    let (_dir, store, cloud, _, _) = setup(&fixture.endpoint);
    cloud.connect_key("recovery-user-token").await?;
    let task = server.lock().task.clone();
    let (workspace, session) = attach(&store, &cloud, Some(&task));
    server.lock().store = Some(store.clone());
    cloud.connect(&session.id).await?;
    server.lock().enabled = false;
    let disabled = cloud.recovery_preview(&workspace.id).await?;
    assert!(!disabled.available);
    let generation = server.lock().generation.clone();
    assert!(cloud
        .request_recovery(
            &workspace.id,
            CloudRecoveryConfirmation {
                preview_id: disabled.preview_id.clone(),
                task_id: disabled.task_id.clone(),
                conversation_id: disabled.conversation_id.clone(),
                source_revision: disabled.source_revision.clone(),
                execution_expires_at: disabled.execution_expires_at,
                request: CloudRecoveryRequest {
                    generation,
                    expected_last_seq: 3,
                    expected_revision: "b".repeat(40),
                    expected_content_hash: "c".repeat(64),
                },
            }
        )
        .await
        .is_err());
    server.lock().enabled = true;
    server.lock().writable = false;
    assert!(!cloud.recovery_preview(&workspace.id).await?.available);
    server.lock().writable = true;
    server.lock().question = true;
    assert!(!cloud.recovery_preview(&workspace.id).await?.available);
    server.lock().question = false;
    let preview = cloud.recovery_preview(&workspace.id).await?;
    let request = recovery_confirmation(&preview);
    let mut wrong = request.clone();
    wrong.request.expected_content_hash = "d".repeat(64);
    assert!(cloud.request_recovery(&workspace.id, wrong).await.is_err());
    server.lock().last_seq += 1;
    assert!(cloud
        .request_recovery(&workspace.id, request)
        .await
        .is_err());
    store.set_setting(&format!("review_session:{}", session.id), "restricted")?;
    assert!(cloud.recovery_preview(&workspace.id).await.is_err());
    store.conn.lock().execute(
        "DELETE FROM settings WHERE key=?1",
        [format!("review_session:{}", session.id)],
    )?;
    let mut other = cloud.config();
    other.client_id = "different-native-client".into();
    cloud.save_config(&other)?;
    assert!(cloud.recovery_preview(&workspace.id).await.is_err());
    assert!(!fixture.requests.lock().iter().any(|r| r.method == "POST"));
    assert!(store.cloud_link(&workspace.id)?.task_id.is_some());
    cloud.detach();
    Ok(())
}

#[tokio::test]
async fn recovery_uncertain_is_not_local_unknown_and_cannot_admit_another_attempt() -> Result<()> {
    let (fixture, server) = recovery_server().await;
    let (_dir, store, cloud, _, _) = setup(&fixture.endpoint);
    cloud.connect_key("recovery-user-token").await?;
    let task = server.lock().task.clone();
    let (workspace, session) = attach(&store, &cloud, Some(&task));
    server.lock().store = Some(store.clone());
    let preview = cloud.recovery_preview(&workspace.id).await?;
    let request = recovery_confirmation(&preview);
    cloud
        .request_recovery(&workspace.id, request.clone())
        .await?;
    server.lock().phase = "uncertain".into();
    let state = cloud.recovery_status(&workspace.id).await?;
    assert_eq!(state.status, CloudRecoveryStatus::Uncertain);
    assert!(state
        .reason
        .as_deref()
        .is_some_and(|reason| reason.contains("Operator")));
    assert!(state.requires_explicit_send);
    assert_eq!(
        cloud
            .request_recovery(&workspace.id, request)
            .await?
            .operation_id,
        state.operation_id
    );
    assert!(cloud
        .prompt(&session.id, "never replay".into(), vec![])
        .await
        .is_err());
    assert_eq!(
        fixture
            .requests
            .lock()
            .iter()
            .filter(|r| r.method == "POST")
            .count(),
        1
    );
    cloud.detach();
    Ok(())
}

#[tokio::test]
async fn recovery_identity_deadline_epoch_and_private_receipt_mismatches_never_become_ready(
) -> Result<()> {
    let (fixture, server) = recovery_server().await;
    let (_dir, store, cloud, _, _) = setup(&fixture.endpoint);
    cloud.connect_key("recovery-user-token").await?;
    let task = server.lock().task.clone();
    let (workspace, _) = attach(&store, &cloud, Some(&task));
    server.lock().store = Some(store.clone());
    let preview = cloud.recovery_preview(&workspace.id).await?;
    cloud
        .request_recovery(&workspace.id, recovery_confirmation(&preview))
        .await?;
    server.lock().phase = "restored".into();
    for problem in ["conversation", "source", "deadline", "epoch", "private"] {
        {
            let mut state = server.lock();
            state.wrong_conversation = problem == "conversation";
            state.wrong_source = problem == "source";
            state.extended_deadline = problem == "deadline";
            state.wrong_epoch = problem == "epoch";
            state.private_receipt_field = problem == "private";
        }
        let observed = cloud.recovery_status(&workspace.id).await?;
        assert_ne!(observed.status, CloudRecoveryStatus::Restored, "{problem}");
        assert!(observed.requires_explicit_send);
        assert_eq!(store.cloud_link(&workspace.id)?.revision, "a".repeat(40));
        assert!(!serde_json::to_string(&observed)?.contains("must-not-escape"));
    }
    {
        let mut state = server.lock();
        state.wrong_conversation = false;
        state.wrong_source = false;
        state.extended_deadline = false;
        state.wrong_epoch = false;
        state.private_receipt_field = false;
    }
    assert_eq!(
        cloud.recovery_status(&workspace.id).await?.status,
        CloudRecoveryStatus::Restored
    );
    assert_eq!(
        fixture
            .requests
            .lock()
            .iter()
            .filter(|r| r.method == "POST")
            .count(),
        1
    );
    cloud.detach();
    Ok(())
}

#[tokio::test]
async fn recovery_external_event_is_atomic_metadata_only_and_holds_once_until_explicit_send(
) -> Result<()> {
    let (fixture, server) = recovery_server().await;
    let (_dir, store, cloud, _, events) = setup(&fixture.endpoint);
    cloud.connect_key("recovery-user-token").await?;
    let task = server.lock().task.clone();
    let (workspace, session) = attach(&store, &cloud, Some(&task));
    server.lock().store = Some(store.clone());
    cloud.connect(&session.id).await?;
    store.cache_cloud_workspace_result(&workspace.id,&json!({"operation":"review","revision":"a".repeat(40),"contentHash":"c".repeat(64),"files":[],"diff":"old epoch"}))?;
    let link = store.cloud_link(&workspace.id)?;
    let invalid = RemoteEvent {
        schema_version: 1,
        id: "invalid-external".into(),
        task_id: task.clone(),
        seq: 4,
        turn_id: None,
        ts: "2026-10-31T00:00:00.000Z".into(),
        kind: "recovery_restored".into(),
        payload: json!({"generation":server.lock().generation.clone(),"attemptId":uuid::Uuid::new_v4().to_string(),"epoch":2,"conversationId":"wrong-saved-conversation"}),
    };
    assert!(store.cloud_cache_page(&link, &[invalid]).is_err());
    assert_eq!(store.cloud_link(&workspace.id)?.cursor, 3);
    assert!(store
        .cloud_workspace_result(&workspace.id, "review")?
        .is_some());
    events.lock().clear();
    server.lock().restore();
    cloud.connect(&session.id).await?;
    let state = cloud.recovery_status(&workspace.id).await?;
    assert_eq!(state.status, CloudRecoveryStatus::Restored);
    assert!(state.operation_id.is_some() && state.requires_explicit_send);
    assert!(state.expected_last_seq.is_none());
    assert_eq!(state.source_revision, "a".repeat(40));
    assert!(store
        .cloud_workspace_result(&workspace.id, "review")?
        .is_none());
    let operation = state.operation_id.clone();
    cloud.connect(&session.id).await?;
    assert_eq!(
        cloud.recovery_status(&workspace.id).await?.operation_id,
        operation
    );
    let history = cloud.events(&session.id)?;
    assert_eq!(
        history
            .iter()
            .filter(|event| event["type"] == "turnEnd")
            .count(),
        1
    );
    assert!(history
        .iter()
        .any(|event| event["type"] == "cloudRecoveryState"));
    assert!(!history.iter().any(|event| event["type"] == "userMessage"));
    assert!(!fixture
        .requests
        .lock()
        .iter()
        .any(|request| request.method == "POST"));
    assert!(Event::CloudRecoveryState {
        session_id: session.id.clone(),
        state
    }
    .persist_key()
    .is_none());
    cloud
        .prompt(
            &session.id,
            "Explicit send after another device recovered".into(),
            vec![],
        )
        .await?;
    assert!(
        !cloud
            .recovery_status(&workspace.id)
            .await?
            .requires_explicit_send
    );
    assert_eq!(
        cloud.recovery_status(&workspace.id).await?.operation_id,
        operation
    );
    cloud.detach();
    Ok(())
}

#[tokio::test]
async fn ordinary_connect_prompt_and_steer_never_call_public_recovery_resume() -> Result<()> {
    let (fixture, server) = recovery_server().await;
    let (_dir, store, cloud, _, _) = setup(&fixture.endpoint);
    cloud.connect_key("recovery-user-token").await?;
    let task = server.lock().task.clone();
    let (_, session) = attach(&store, &cloud, Some(&task));
    server.lock().store = Some(store.clone());
    cloud.connect(&session.id).await?;
    assert!(cloud
        .prompt(&session.id, "Resource is unavailable".into(), vec![])
        .await
        .is_err());
    assert!(cloud
        .steer(&session.id, "Do not recover implicitly".into(), vec![])
        .await
        .is_err());
    cloud.connect(&session.id).await?;
    assert!(server.lock().key.is_none());
    assert!(!fixture
        .requests
        .lock()
        .iter()
        .any(|request| request.path.ends_with("/recovery/resume")));
    assert!(!fixture
        .requests
        .lock()
        .iter()
        .any(|request| request.method == "POST" && request.path == "/v1/tasks"));
    cloud.detach();
    Ok(())
}

#[tokio::test]
async fn recovery_definitive_rejection_is_matching_idle_and_keeps_explicit_send_hold() -> Result<()>
{
    let (fixture, server) = recovery_server().await;
    server.lock().reject = Some(409);
    let (_dir, store, cloud, _, _) = setup(&fixture.endpoint);
    cloud.connect_key("recovery-user-token").await?;
    let task = server.lock().task.clone();
    let (workspace, _) = attach(&store, &cloud, Some(&task));
    server.lock().store = Some(store.clone());
    let preview = cloud.recovery_preview(&workspace.id).await?;
    let state = cloud
        .request_recovery(&workspace.id, recovery_confirmation(&preview))
        .await?;
    assert_eq!(state.status, CloudRecoveryStatus::Idle);
    assert!(state.operation_id.is_some() && state.requires_explicit_send);
    assert_eq!(
        state.generation.as_deref(),
        Some(preview.backups[0].generation.as_str())
    );
    assert_eq!(state.expected_last_seq, Some(preview.last_seq));
    assert_eq!(
        cloud.recovery_status(&workspace.id).await?.operation_id,
        state.operation_id
    );
    assert_eq!(
        fixture
            .requests
            .lock()
            .iter()
            .filter(|r| r.method == "POST")
            .count(),
        1
    );
    cloud.detach();
    Ok(())
}

#[tokio::test]
async fn recovery_displayed_preview_cannot_be_rebound_by_another_preview() -> Result<()> {
    for problem in ["conversation", "deadline", "both"] {
        let (fixture, server) = recovery_server().await;
        let (_dir, store, cloud, _, _) = setup(&fixture.endpoint);
        cloud.connect_key("recovery-user-token").await?;
        let task = server.lock().task.clone();
        let (workspace, session) = attach(&store, &cloud, Some(&task));
        server.lock().store = Some(store.clone());
        let preview_a = cloud.recovery_preview(&workspace.id).await?;
        let request_a = recovery_confirmation(&preview_a);
        let before = store.cloud_link(&workspace.id)?;
        let history = serde_json::to_value(store.events(&session.id)?)?;
        {
            let mut state = server.lock();
            state.wrong_conversation = problem != "deadline";
            state.extended_deadline = problem != "conversation";
        }
        let preview_b = cloud.recovery_preview(&workspace.id).await?;
        assert_eq!(preview_a.backups, preview_b.backups);
        assert_eq!(preview_a.last_seq, preview_b.last_seq);
        let result = cloud.request_recovery(&workspace.id, request_a).await;
        assert!(
            result.is_err(),
            "stale displayed {problem} preview admitted: {result:?}"
        );
        assert!(!fixture
            .requests
            .lock()
            .iter()
            .any(|request| request.method == "POST"));
        let commands: u64 = store.conn.lock().query_row(
            "SELECT COUNT(*) FROM cloud_commands WHERE kind='recovery'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(commands, 0, "stale confirmation inserted a receipt");
        let after = store.cloud_link(&workspace.id)?;
        assert_eq!(after.task_id, before.task_id);
        assert_eq!(after.revision, before.revision);
        assert_eq!(after.cursor, before.cursor);
        assert_eq!(after.projection, before.projection);
        assert_eq!(serde_json::to_value(store.events(&session.id)?)?, history);
        cloud.detach();
    }
    Ok(())
}

#[tokio::test]
async fn recovery_native_confirmation_rejects_changed_displayed_proof_before_receipt() -> Result<()>
{
    let (fixture, server) = recovery_server().await;
    let (_dir, store, cloud, _, _) = setup(&fixture.endpoint);
    cloud.connect_key("recovery-user-token").await?;
    let task = server.lock().task.clone();
    let (workspace, session) = attach(&store, &cloud, Some(&task));
    server.lock().store = Some(store.clone());
    let preview = cloud.recovery_preview(&workspace.id).await?;
    let confirmation = recovery_confirmation(&preview);
    let before = store.cloud_link(&workspace.id)?;
    let history = serde_json::to_value(store.events(&session.id)?)?;
    for field in [
        "nonce",
        "task",
        "conversation",
        "source",
        "deadline",
        "missingNonce",
    ] {
        let mut changed = confirmation.clone();
        match field {
            "nonce" => changed.preview_id = uuid::Uuid::new_v4().to_string(),
            "task" => changed.task_id = uuid::Uuid::new_v4().to_string(),
            "conversation" => changed.conversation_id = "different-conversation".into(),
            "source" => changed.source_revision = "d".repeat(40),
            "deadline" => {
                changed.execution_expires_at = changed
                    .execution_expires_at
                    .map(|deadline| deadline + 60000)
            }
            "missingNonce" => changed.preview_id.clear(),
            _ => unreachable!(),
        }
        assert!(
            cloud
                .request_recovery(&workspace.id, changed)
                .await
                .is_err(),
            "accepted changed {field}"
        );
    }
    let mut legacy = serde_json::to_value(&confirmation)?;
    legacy.as_object_mut().unwrap().remove("previewId");
    assert!(serde_json::from_value::<CloudRecoveryConfirmation>(legacy).is_err());
    assert!(
        serde_json::from_value::<CloudRecoveryConfirmation>(serde_json::to_value(
            &confirmation.request
        )?)
        .is_err()
    );
    let mut private_field = serde_json::to_value(&confirmation)?;
    private_field["idempotencyKey"] = json!("must-not-be-accepted");
    assert!(serde_json::from_value::<CloudRecoveryConfirmation>(private_field).is_err());
    // Old cached previews remain readable, but never acquire a current proof implicitly.
    let raw: String = store.conn.lock().query_row(
        "SELECT recovery_cache FROM cloud_links WHERE workspace_id=?1",
        [&workspace.id],
        |row| row.get(0),
    )?;
    let mut cache: Value = serde_json::from_str(&raw)?;
    cache["preview"]
        .as_object_mut()
        .unwrap()
        .remove("previewId");
    cache.as_object_mut().unwrap().remove("previewBinding");
    store.conn.lock().execute(
        "UPDATE cloud_links SET recovery_cache=?2 WHERE workspace_id=?1",
        rusqlite::params![workspace.id, serde_json::to_string(&cache)?],
    )?;
    assert!(cloud
        .request_recovery(&workspace.id, confirmation)
        .await
        .is_err());
    assert!(!fixture
        .requests
        .lock()
        .iter()
        .any(|request| request.method == "POST"));
    let commands: u64 = store.conn.lock().query_row(
        "SELECT COUNT(*) FROM cloud_commands WHERE kind='recovery'",
        [],
        |row| row.get(0),
    )?;
    assert_eq!(commands, 0);
    let after = store.cloud_link(&workspace.id)?;
    assert_eq!(after.task_id, before.task_id);
    assert_eq!(after.revision, before.revision);
    assert_eq!(after.cursor, before.cursor);
    assert_eq!(after.projection, before.projection);
    assert_eq!(serde_json::to_value(store.events(&session.id)?)?, history);
    cloud.detach();
    Ok(())
}

#[tokio::test]
async fn recovery_live_identity_changes_cannot_rebind_a_captured_confirmation() -> Result<()> {
    for problem in [
        "conversation",
        "deadline",
        "source",
        "epoch",
        "attempt",
        "account",
        "endpoint",
    ] {
        let (fixture, server) = recovery_server().await;
        let (_dir, store, cloud, _, _) = setup(&fixture.endpoint);
        cloud.connect_key("recovery-user-token").await?;
        let task = server.lock().task.clone();
        let (workspace, session) = attach(&store, &cloud, Some(&task));
        server.lock().store = Some(store.clone());
        let preview = cloud.recovery_preview(&workspace.id).await?;
        let confirmation = recovery_confirmation(&preview);
        let before = store.cloud_link(&workspace.id)?;
        let history = serde_json::to_value(store.events(&session.id)?)?;
        {
            let mut state = server.lock();
            state.wrong_conversation = problem == "conversation";
            state.extended_deadline = problem == "deadline";
            state.wrong_source = problem == "source";
            if problem == "epoch" {
                state.phase = "reserved".into();
            }
            if problem == "attempt" {
                state.old_attempt = uuid::Uuid::new_v4().to_string();
            }
        }
        if problem == "account" {
            cloud.connect_key("different-recovery-account").await?;
        }
        if problem == "endpoint" {
            let mut config = cloud.config();
            config.endpoint = format!("{}/different-endpoint", fixture.endpoint);
            cloud.save_config(&config)?;
        }
        assert!(
            cloud
                .request_recovery(&workspace.id, confirmation)
                .await
                .is_err(),
            "accepted changed {problem}"
        );
        assert!(!fixture
            .requests
            .lock()
            .iter()
            .any(|request| request.method == "POST"));
        let commands: u64 = store.conn.lock().query_row(
            "SELECT COUNT(*) FROM cloud_commands WHERE kind='recovery'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(commands, 0, "inserted receipt after {problem} changed");
        let after = store.cloud_link(&workspace.id)?;
        assert_eq!(after.task_id, before.task_id);
        assert_eq!(after.revision, before.revision);
        assert_eq!(after.cursor, before.cursor);
        assert_eq!(after.projection, before.projection);
        assert_eq!(serde_json::to_value(store.events(&session.id)?)?, history);
        cloud.detach();
    }
    Ok(())
}
