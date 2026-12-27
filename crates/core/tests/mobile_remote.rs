//! Real TCP/crypto contract test against the same Arc<Core> as desktop callers.
use std::{sync::{Arc, atomic::{AtomicU64, Ordering}}, time::Duration};
use aes_gcm::{aead::{Aead, Payload}, Aes256Gcm, KeyInit, Nonce};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use suneiro_core::{mobile, AgentDef, Core, Event, Repo, Session, Workspace};
use uuid::Uuid;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

fn boxed(key: &[u8], device: &str, request: &Value) -> Value {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    let mut nonce = [0;12]; nonce[4..].copy_from_slice(&NEXT.fetch_add(1,Ordering::SeqCst).to_be_bytes());
    let aad = format!("suneiro-mobile-v1:{device}:request");
    let mut combined = nonce.to_vec();
    combined.extend(Aes256Gcm::new_from_slice(key).unwrap().encrypt(Nonce::from_slice(&nonce),Payload {
        msg:&serde_json::to_vec(request).unwrap(),aad:aad.as_bytes()
    }).unwrap());
    json!({"device":device,"box":STANDARD.encode(combined)})
}
fn unbox(key: &[u8], device: &str, response: &Value) -> Value {
    let combined = STANDARD.decode(response["box"].as_str().unwrap()).unwrap();
    let aad = format!("suneiro-mobile-v1:{device}:response");
    serde_json::from_slice(&Aes256Gcm::new_from_slice(key).unwrap().decrypt(Nonce::from_slice(&combined[..12]),Payload {
        msg:&combined[12..],aad:aad.as_bytes()
    }).unwrap()).unwrap()
}
async fn rpc(client: &reqwest::Client, endpoint: &str, key: &[u8], device: &str, method: &str, params: Value) -> Value {
    let id = Uuid::new_v4().to_string();
    let response = client.post(format!("{endpoint}/rpc")).json(&boxed(key,device,&json!({"id":id,"method":method,"params":params}))).send().await.unwrap();
    assert_eq!(response.status(),200);
    let response = unbox(key,device,&response.json::<Value>().await.unwrap());
    assert_eq!(response["id"],id);
    response
}

#[tokio::test]
async fn encrypted_bridge_uses_existing_core_and_rejects_replays_and_unsafe_methods() {
    std::env::remove_var("SUNEIRO_MOBILE_BIND");
    std::env::remove_var("SUNEIRO_MOBILE_ENDPOINT");
    std::env::set_var("SUNEIRO_NO_AI_TITLES","1");
    let dir = tempfile::tempdir().unwrap();
    let delivered = Arc::new(parking_lot::Mutex::new(Vec::new()));
    let sink = delivered.clone();
    let core = Core::new(dir.path(),Arc::new(move |event| sink.lock().push(event))).unwrap();
    let weak = Arc::downgrade(&core);
    let pair_file = dir.path().join("pair.json");
    std::env::set_var("SUNEIRO_MOBILE_BIND","127.0.0.1:0");
    std::env::set_var("SUNEIRO_MOBILE_PAIR_FILE",&pair_file);
    mobile::spawn(&core).unwrap();
    std::env::remove_var("SUNEIRO_MOBILE_BIND");
    std::env::remove_var("SUNEIRO_MOBILE_PAIR_FILE");
    #[cfg(unix)] {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&pair_file).unwrap().permissions().mode() & 0o777,0o600);
    }
    let pair: Value = serde_json::from_slice(&std::fs::read(&pair_file).unwrap()).unwrap();
    let endpoint = pair["endpoint"].as_str().unwrap();
    let qr_key = STANDARD.decode(pair["key"].as_str().unwrap()).unwrap();
    let client = reqwest::Client::builder().timeout(Duration::from_secs(3)).build().unwrap();
    let pair_request = boxed(&qr_key,"pair",&json!({"id":Uuid::new_v4().to_string(),"method":"pair","params":{}}));
    let paired = client.post(format!("{endpoint}/rpc")).json(&pair_request).send().await.unwrap();
    assert_eq!(paired.status(),200);
    let paired = unbox(&qr_key,"pair",&paired.json::<Value>().await.unwrap());
    assert!(!pair_file.exists());
    let device = paired["result"]["device"].as_str().unwrap();
    Uuid::parse_str(device).unwrap();
    let key = STANDARD.decode(paired["result"]["key"].as_str().unwrap()).unwrap();
    assert_eq!(key.len(),32);
    assert_ne!(key,qr_key);
    assert_eq!(client.post(format!("{endpoint}/rpc")).json(&pair_request).send().await.unwrap().status(),401);
    assert_eq!(client.post(format!("{endpoint}/rpc")).json(&json!({"device":device,"box":"invalid"})).send().await.unwrap().status(),401);
    // The server rejects an oversized Content-Length before reading the body.
    // Sending a whole oversized reqwest body races that early close (BrokenPipe),
    // so exercise the framing boundary with headers only, as a slow peer would.
    let mut oversized = tokio::net::TcpStream::connect(endpoint.strip_prefix("http://").unwrap()).await.unwrap();
    oversized.write_all(b"POST /rpc HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 1048577\r\nConnection: close\r\n\r\n").await.unwrap();
    let mut rejection = Vec::new();
    tokio::time::timeout(Duration::from_secs(3), oversized.read_to_end(&mut rejection)).await.unwrap().unwrap();
    assert!(rejection.starts_with(b"HTTP/1.1 413 "));

    core.store.add_repo(&Repo { id:"repo".into(),name:"same desktop".into(),path:dir.path().display().to_string(),default_branch:"main".into() }).unwrap();
    core.store.add_workspace(&Workspace { id:"workspace".into(),repo_id:"repo".into(),name:"active".into(),branch:"main".into(),base_branch:"main".into(),path:dir.path().display().to_string(),status:"ready".into(),created_at:0,title:String::new(),archived_at:None,delete_at:None,unread:false }).unwrap();
    // Synthetic desktop metadata must not warm up any real installed agent.
    let session = Session { id:"synthetic-session".into(),workspace_id:"workspace".into(),agent_id:"claude".into(),acp_session_id:None,title:String::new(),created_at:0,model:None,effort:None,parent_session_id:None };
    core.store.add_session(&session).unwrap();
    core.rename_workspace("workspace","From the real Core").unwrap();
    let question = Event::Question { session_id:session.id.clone(),request_id:"pending-q".into(),message:"Proceed?".into(),schema:json!({}),tool_call_id:None,auto_resolve_ms:None };
    mobile::observe(&core.store,&question);
    mobile::observe(&core.store,&Event::CloudEvent { session_id:session.id.clone(),seq:42,event:json!({"type":"sessionState","sessionId":session.id,"state":"running"}) });
    for _ in 0..513 { mobile::observe(&core.store,&Event::WorkspaceTitle { workspace_id:"workspace".into(),title:"ring".into() }); }
    let snapshot = rpc(&client,endpoint,&key,device,"snapshot",json!({"cursor":1})).await;
    assert_eq!(snapshot["result"]["repos"][0]["name"],"same desktop");
    assert_eq!(snapshot["result"]["workspaces"][0]["title"],"From the real Core");
    assert_eq!(snapshot["result"]["sessions"][0]["id"],session.id);
    assert_eq!(snapshot["result"]["states"][&session.id],"running");
    assert_eq!(snapshot["result"]["pending"][0]["requestId"],"pending-q");
    assert_eq!(snapshot["result"]["reset"],true);
    assert!(snapshot["result"]["events"].as_array().unwrap().len() <= 513);
    assert!(delivered.lock().iter().any(|event| matches!(event,Event::WorkspaceTitle { title,.. } if title == "From the real Core")));
    let busy = rpc(&client,endpoint,&key,device,"send",json!({"sessionId":session.id,"text":"must not launch an agent"})).await;
    assert!(busy["error"].is_string());
    assert!(!core.agents.is_running(&session.id));
    let history = rpc(&client,endpoint,&key,device,"history",json!({"sessionId":session.id})).await;
    assert_eq!(history["result"],json!(core.session_events(&session.id).unwrap()));
    for method in ["settings","save_settings","cloud_connect_key","create_cloud_workspace","read_file","run"] {
        assert!(rpc(&client,endpoint,&key,device,method,json!({})).await["error"].is_string());
    }
    for path in ["../secret","/etc/passwd","a/../secret","a/./secret"] {
        assert!(rpc(&client,endpoint,&key,device,"diff",json!({"workspaceId":"workspace","path":path})).await["error"].is_string());
    }
    let request = boxed(&key,device,&json!({"id":Uuid::new_v4().to_string(),"method":"cancel","params":{"sessionId":session.id}}));
    // Concurrent duplicate mutations: claim occurs before awaiting/dispatch; precisely
    // one request reaches the backend, even when the backend rejects the operation.
    let first = client.post(format!("{endpoint}/rpc")).json(&request).send();
    let second = client.post(format!("{endpoint}/rpc")).json(&request).send();
    let (first,second) = tokio::join!(first,second);
    let mut statuses = [first.unwrap().status().as_u16(),second.unwrap().status().as_u16()];
    statuses.sort(); assert_eq!(statuses,[200,401]);
    mobile::observe(&core.store,&Event::QuestionResolved { session_id:session.id.clone(),request_id:"pending-q".into() });
    let snapshot = rpc(&client,endpoint,&key,device,"snapshot",json!({})).await;
    assert!(snapshot["result"]["pending"].as_array().unwrap().is_empty());
    // Qualify actual send/steer/cancel through the encrypted bridge with the
    // repository's scripted ACP agent, never a provider or billable model call.
    core.agents.register(AgentDef { id:"mobile-fake".into(),name:"Mobile fake".into(),command:"node".into(),args:vec![concat!(env!("CARGO_MANIFEST_DIR"),"/tests/fake_agent.mjs").into()] });
    let fake = core.create_session("workspace","mobile-fake",None,None).unwrap();
    let wait_event = |predicate: fn(&Event,&str) -> bool| {
        let log = delivered.clone(); let sid = fake.id.clone();
        async move {
            tokio::time::timeout(Duration::from_secs(10),async {
                loop {
                    if log.lock().iter().any(|event| predicate(event,&sid)) { break; }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            }).await.expect("scripted ACP event missing");
        }
    };
    wait_event(|event,sid| matches!(event,Event::SessionConfig { session_id,.. } if session_id == sid)).await;
    let sent = rpc(&client,endpoint,&key,device,"send",json!({"sessionId":fake.id,"text":"slow mobile turn"})).await;
    assert!(sent.get("error").is_none(),"{sent}");
    wait_event(|event,sid| matches!(event,Event::SessionUpdate { session_id,update } if session_id == sid && update.to_string().contains("working on slow mobile turn"))).await;
    let steered = rpc(&client,endpoint,&key,device,"steer",json!({"sessionId":fake.id,"text":"mobile follow-up"})).await;
    assert_eq!(steered["result"],"injected","{steered}");
    wait_event(|event,sid| matches!(event,Event::SessionUpdate { session_id,update } if session_id == sid && update.to_string().contains("steered:mobile follow-up"))).await;
    let cancelled = rpc(&client,endpoint,&key,device,"cancel",json!({"sessionId":fake.id})).await;
    assert!(cancelled.get("error").is_none(),"{cancelled}");
    wait_event(|event,sid| matches!(event,Event::TurnEnd { session_id,stop_reason,.. } if session_id == sid && stop_reason == "cancelled")).await;
    let history = tokio::time::timeout(Duration::from_secs(5),async {
        loop {
            let history = rpc(&client,endpoint,&key,device,"history",json!({"sessionId":fake.id})).await;
            if history["result"].to_string().contains("steered:mobile follow-up") { break history; }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }).await.unwrap();
    assert_eq!(history["result"].as_array().unwrap().iter().filter(|event| event["type"] == "userMessage" && event["text"] == "slow mobile turn").count(),1);
    let snapshot = rpc(&client,endpoint,&key,device,"snapshot",json!({})).await;
    assert!(snapshot["result"]["events"].as_array().unwrap().iter().any(|event| event["type"] == "turnEnd" && event["sessionId"] == fake.id));
    core.shutdown();
    drop(core);
    assert!(weak.upgrade().is_none(),"bridge must not own a second or retained Core");
}
