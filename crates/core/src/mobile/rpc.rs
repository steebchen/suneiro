use super::*;

fn text<'a>(params: &'a Value, key: &str) -> Result<&'a str> {
    params[key].as_str().filter(|s| !s.is_empty()).ok_or_else(|| anyhow::anyhow!("missing parameter"))
}
fn active_session(core: &Core, id: &str) -> Result<crate::Session> {
    let session = core.store.session(id)?;
    ensure!(core.store.workspace(&session.workspace_id)?.status != "archived", "workspace archived");
    Ok(session)
}
fn active_workspace(core: &Core, id: &str) -> Result<crate::Workspace> {
    let workspace = core.store.workspace(id)?;
    ensure!(workspace.status != "archived", "workspace archived");
    Ok(workspace)
}

impl Bridge {
    pub(super) async fn dispatch(&self, request: &Request) -> Result<Value> {
        let core = self.core.upgrade().ok_or_else(|| anyhow::anyhow!("desktop stopped"))?;
        let params = &request.params;
        match request.method.as_str() {
            "snapshot" => {
                let cursor = if params.get("cursor").is_some() {
                    Some(params["cursor"].as_u64().ok_or_else(|| anyhow::anyhow!("invalid cursor"))?)
                } else { None };
                let repos = core.store.repos()?;
                let workspaces = core.store.workspaces()?;
                let mut sessions = Vec::new();
                for workspace in &workspaces { sessions.extend(core.store.sessions(&workspace.id)?); }
                let active: HashSet<&str> = sessions.iter().map(|s| s.id.as_str()).collect();
                let live = self.live.lock();
                let (events, reset) = live.since(cursor);
                let mut states = serde_json::Map::new();
                for session in &sessions {
                    let running = core.agents.is_running(&session.id) || core.cloud.is_running(&session.id);
                    let state = if running { "running" } else { live.states.get(&session.id).map(String::as_str).unwrap_or("idle") };
                    states.insert(session.id.clone(), json!(state));
                }
                let pending: Vec<&Value> = live.pending.values().filter(|v| v["sessionId"].as_str().is_some_and(|s| active.contains(s))).collect();
                Ok(json!({"repos":repos,"workspaces":workspaces,"sessions":sessions,"states":states,
                    "events":events,"pending":pending,"cursor":live.cursor,"reset":reset}))
            }
            "history" => {
                let id = text(params,"sessionId")?; active_session(&core,id)?;
                Ok(serde_json::to_value(core.session_events(id)?)?)
            }
            "changes" => {
                let id = text(params,"workspaceId")?; active_workspace(&core,id)?;
                Ok(serde_json::to_value(core.changed_files(id).await?)?)
            }
            "diff" => {
                let id = text(params,"workspaceId")?;
                let workspace = active_workspace(&core,id)?;
                let path = text(params,"path")?;
                let relative = relative_path(path)?;
                if !workspace.is_cloud() { contained_path(Path::new(&workspace.path),relative)?; }
                Ok(json!(core.file_diff(id,path).await?))
            }
            "send" | "steer" | "cancel" | "answerQuestion" | "answerPermission" => {
                let _guard = self.mutations.lock().await;
                let id = text(params,"sessionId")?;
                active_session(&core,id)?;
                match request.method.as_str() {
                    "send" => {
                        let busy = core.agents.is_running(id) || core.cloud.is_running(id) ||
                            self.live.lock().states.get(id).is_some_and(|s| matches!(s.as_str(),"running" | "connecting" | "starting"));
                        ensure!(!busy,"turn already running");
                        core.send_prompt(id,text(params,"text")?.into(),vec![], None).await?;
                    }
                    "steer" => { return Ok(json!(core.steer(id,text(params,"text")?.into(),vec![]).await?)); }
                    "cancel" => core.cancel_prompt(id).await?,
                    "answerQuestion" => {
                        let request_id = text(params,"requestId")?;
                        ensure!(self.live.lock().pending.contains_key(&(id.into(),request_id.into(),"question".into())),"question not pending");
                        let action = text(params,"action")?;
                        ensure!(matches!(action,"accept" | "decline" | "cancel"),"invalid answer action");
                        ensure!(params["content"].is_object(),"invalid answer content");
                        core.answer_question(id,request_id,json!({"action":action,"content":params["content"]})).await?;
                    }
                    "answerPermission" => {
                        let request_id = text(params,"requestId")?;
                        ensure!(self.live.lock().pending.contains_key(&(id.into(),request_id.into(),"permissionRequest".into())),"permission not pending");
                        core.respond_permission(id,request_id,Some(text(params,"optionId")?.into())).await?;
                    }
                    _ => unreachable!(),
                }
                Ok(Value::Null)
            }
            // No settings, credential, shell, file read, workspace creation or cloud
            // provisioning methods are exposed by this deliberately closed dispatcher.
            _ => bail!("method unavailable"),
        }
    }
}
