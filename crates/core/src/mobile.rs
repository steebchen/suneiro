//! Opt-in, in-process mobile access. Secrets and device grants live only in memory.
//! The registry never owns a Store or Core; a desktop boot is the security boundary.
mod rpc;
mod transport;

use std::{collections::{HashMap, HashSet, VecDeque}, path::{Component, Path, PathBuf}, sync::{Arc, OnceLock, Weak}, time::{SystemTime, UNIX_EPOCH}};
use aes_gcm::{aead::{Aead, Payload}, Aes256Gcm, KeyInit, Nonce};
use anyhow::{bail, ensure, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use parking_lot::Mutex;
use rand::{rngs::OsRng, RngCore};
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;
use crate::{Core, Event, Store};

const RING_SIZE: usize = 512;
const LIVE_BYTES: usize = 4 * 1024 * 1024;
const MAX_REQUEST_IDS: usize = 65_536;
const MAX_DEVICES: usize = 8;
const MAX_BODY: usize = 1024 * 1024;
const MAX_RESPONSE: usize = 8 * 1024 * 1024;
const PAIR_SECONDS: u64 = 300;

type Registry = Mutex<HashMap<usize, Weak<Bridge>>>;
static REGISTRY: OnceLock<Registry> = OnceLock::new();
fn registry() -> &'static Registry { REGISTRY.get_or_init(Default::default) }
fn store_id(store: &Arc<Store>) -> usize { Arc::as_ptr(store) as usize }
fn unix_seconds() -> u64 { SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs() }
fn random_key() -> [u8; 32] { let mut key = [0; 32]; OsRng.fill_bytes(&mut key); key }

struct Bridge {
    core: Weak<Core>,
    auth: Mutex<Auth>,
    live: Mutex<Live>,
    pair_file: PathBuf,
    // Serialize mutations across devices. A request is claimed BEFORE waiting here.
    mutations: tokio::sync::Mutex<()>,
}
struct Device { key: [u8; 32], seen: HashSet<Uuid> }
struct Auth { pair_key: Option<[u8; 32]>, expires: u64, devices: HashMap<String, Device> }
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope { device: String, #[serde(rename = "box")] boxed: String }
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request { id: String, method: String, #[serde(default)] params: Value }
struct Accepted { key: [u8; 32], device: String, request: Request, paired: Option<Value> }

fn seal(key: &[u8; 32], device: &str, plaintext: &[u8]) -> Result<String> {
    encrypt(key, device, plaintext, "response")
}
fn encrypt(key: &[u8; 32], device: &str, plaintext: &[u8], direction: &str) -> Result<String> {
    let mut nonce = [0; 12]; OsRng.fill_bytes(&mut nonce);
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| anyhow::anyhow!("authentication failed"))?;
    let aad = format!("suneiro-mobile-v1:{device}:{direction}");
    let encrypted = cipher.encrypt(Nonce::from_slice(&nonce), Payload { msg: plaintext, aad: aad.as_bytes() })
        .map_err(|_| anyhow::anyhow!("authentication failed"))?;
    let mut combined = nonce.to_vec(); combined.extend(encrypted);
    Ok(STANDARD.encode(combined))
}
fn open(key: &[u8; 32], device: &str, boxed: &str) -> Result<Vec<u8>> {
    ensure!(boxed.len() <= MAX_BODY, "authentication failed");
    let bytes = STANDARD.decode(boxed)?;
    ensure!(bytes.len() >= 28, "authentication failed");
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| anyhow::anyhow!("authentication failed"))?;
    let aad = format!("suneiro-mobile-v1:{device}:request");
    cipher.decrypt(Nonce::from_slice(&bytes[..12]), Payload { msg: &bytes[12..], aad: aad.as_bytes() })
        .map_err(|_| anyhow::anyhow!("authentication failed"))
}
impl Auth {
    fn accept(&mut self, envelope: Envelope, now: u64) -> Result<Accepted> {
        let pairing = envelope.device == "pair";
        let key = if pairing {
            ensure!(now < self.expires, "authentication failed");
            self.pair_key.ok_or_else(|| anyhow::anyhow!("authentication failed"))?
        } else {
            Uuid::parse_str(&envelope.device)?;
            self.devices.get(&envelope.device).ok_or_else(|| anyhow::anyhow!("authentication failed"))?.key
        };
        let plaintext = open(&key, &envelope.device, &envelope.boxed)?;
        let request: Request = serde_json::from_slice(&plaintext)?;
        let id = Uuid::parse_str(&request.id)?;
        ensure!(request.params.is_object() || request.params.is_null(), "invalid request");
        let paired = if pairing {
            ensure!(request.method == "pair" && self.devices.len() < MAX_DEVICES, "authentication failed");
            let device = Uuid::new_v4().to_string();
            let device_key = random_key();
            self.devices.insert(device.clone(), Device { key: device_key, seen: HashSet::new() });
            self.pair_key = None;
            Some(json!({ "device": device, "key": STANDARD.encode(device_key) }))
        } else {
            let device = self.devices.get_mut(&envelope.device).unwrap();
            // Read polling is side-effect-free and may replay. Mutation IDs never
            // expire/evict: uncertain mutations cannot execute again, including after
            // reconnection. Unknown methods do not consume the mutation budget.
            if matches!(request.method.as_str(), "send" | "steer" | "cancel" | "answerQuestion" | "answerPermission") {
                ensure!(device.seen.len() < MAX_REQUEST_IDS && device.seen.insert(id), "request already used or device budget exhausted");
            }
            None
        };
        Ok(Accepted { key, device: envelope.device, request, paired })
    }
}

#[derive(Default)]
struct Live {
    cursor: u64,
    floor: u64,
    bytes: usize,
    events: VecDeque<(u64, usize, Value)>,
    states: HashMap<String, String>,
    pending: HashMap<(String, String, String), Value>,
    pending_bytes: usize,
}
fn allowed_event(kind: &str) -> bool {
    matches!(kind, "sessionUpdate" | "userMessage" | "checkpoint" | "checkpointRestored" | "modelSwitched" | "turnEnd" | "sessionState" |
        "sessionConfig" | "sessionCapabilities" | "sessionTitle" | "sessionMode" | "usage" | "permissionRequest" |
        "permissionResolved" | "question" | "questionResolved" | "workspaceStatus" | "workspaceTitle" | "workspaceBranch" |
        "workspacePr" | "scriptOutput" | "delegationChanged" | "workspaceAdded" | "sessionAdded" | "sessionChanged" |
        "sessionHierarchyChanged" | "sessionRemoved" | "cloudConnection" | "verificationChanged")
}
impl Live {
    fn observe(&mut self, value: Value) {
        let kind = value["type"].as_str().unwrap_or("");
        if !allowed_event(kind) { return; }
        let sid = value["sessionId"].as_str().unwrap_or("");
        if kind == "sessionState" {
            if let Some(state) = value["state"].as_str() { self.states.insert(sid.into(), state.into()); }
        }
        if kind == "sessionRemoved" {
            self.states.remove(sid);
            self.pending.retain(|(session, _, _), _| session != sid);
            self.pending_bytes = self.pending.values().map(|v| v.to_string().len()).sum();
        }
        let request_id = value["requestId"].as_str().unwrap_or("");
        if matches!(kind, "question" | "permissionRequest") {
            let key = (sid.into(), request_id.into(), kind.into());
            // A separate pending set survives ring eviction. Oversized pending data fails
            // closed at answer time rather than silently answering an unseen prompt.
            let size = value.to_string().len();
            let old_size = self.pending.get(&key).map(|v| v.to_string().len()).unwrap_or(0);
            if (old_size > 0 || self.pending.len() < RING_SIZE) && self.pending_bytes + size - old_size <= LIVE_BYTES {
                self.pending_bytes = self.pending_bytes + size - old_size;
                self.pending.insert(key, value.clone());
            }
        } else if matches!(kind, "questionResolved" | "permissionResolved") {
            let pending_kind = if kind == "questionResolved" { "question" } else { "permissionRequest" };
            if let Some(old) = self.pending.remove(&(sid.into(), request_id.into(), pending_kind.into())) {
                self.pending_bytes = self.pending_bytes.saturating_sub(old.to_string().len());
            }
        }
        self.cursor += 1;
        let size = value.to_string().len();
        if size > LIVE_BYTES {
            self.events.clear(); self.bytes = 0; self.floor = self.cursor; return;
        }
        self.bytes += size;
        self.events.push_back((self.cursor, size, value));
        while self.events.len() > RING_SIZE || self.bytes > LIVE_BYTES {
            if let Some((cursor, size, _)) = self.events.pop_front() { self.floor = cursor; self.bytes -= size; }
        }
    }
    fn since(&self, cursor: Option<u64>) -> (Vec<Value>, bool) {
        let reset = cursor.is_none_or(|c| c < self.floor || c > self.cursor);
        let start = if reset { 0 } else { cursor.unwrap() };
        let events: Vec<Value> = self.events.iter().filter(|(seq, _, _)| *seq > start).map(|(_, _, value)| value.clone()).collect();
        // Unresolved prompts are authoritative in snapshot.pending, independently
        // bounded and retained after the original event leaves this ring.
        (events, reset)
    }
}

/// Capture from BOTH Emitter paths before forwarding to the desktop UI.
/// No bridge enabled means no allocation and no Store/Core ownership.
pub fn observe(store: &Arc<Store>, event: &Event) {
    let bridge = registry().lock().get(&store_id(store)).and_then(Weak::upgrade);
    let Some(bridge) = bridge else { return };
    let value = match event {
        Event::CloudEvent { session_id, event, .. } => {
            if event["sessionId"].as_str() != Some(session_id) { return; }
            event.clone()
        }
        _ => match serde_json::to_value(event) { Ok(value) => value, Err(_) => return },
    };
    bridge.live.lock().observe(value);
}

/// Only normal relative components are accepted, including on cloud paths.
fn relative_path(path: &str) -> Result<&Path> {
    let path_ref = Path::new(path);
    ensure!(!path.is_empty() && !path.contains('\\') && !path.contains('\0') && !path.contains(':') &&
        path.split('/').all(|p| !p.is_empty() && p != "." && p != "..") &&
        path_ref.components().all(|part| matches!(part, Component::Normal(_))), "invalid relative path");
    Ok(path_ref)
}
fn contained_path(root: &Path, relative: &Path) -> Result<()> {
    let root = root.canonicalize()?;
    let target = root.join(relative);
    // Deleted files are valid diffs; canonicalize the closest existing ancestor.
    // symlink_metadata distinguishes a dangling symlink from a missing file.
    let mut ancestor = target.as_path();
    loop {
        match std::fs::symlink_metadata(ancestor) {
            Ok(_) => { ensure!(ancestor.canonicalize()?.starts_with(&root), "path escapes workspace"); return Ok(()); }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                ancestor = ancestor.parent().ok_or_else(|| anyhow::anyhow!("invalid path"))?;
            }
            Err(e) => return Err(e.into()),
        }
    }
}

/// Start an explicitly enabled listener on the EXISTING desktop Core.
/// Unset SUNEIRO_MOBILE_BIND is a no-op. No database, agent or second Core is opened.
pub fn spawn(core: &Arc<Core>) -> Result<()> {
    let Some(bind) = std::env::var_os("SUNEIRO_MOBILE_BIND") else { return Ok(()) };
    let bind: std::net::SocketAddr = bind.to_str().ok_or_else(|| anyhow::anyhow!("invalid mobile bind"))?.parse()?;
    let pair_file = PathBuf::from(std::env::var_os("SUNEIRO_MOBILE_PAIR_FILE").ok_or_else(|| anyhow::anyhow!("mobile pair file required"))?);
    ensure!(pair_file.is_absolute(), "mobile pair file must be absolute");
    // Hold the registration lock through setup so simultaneous spawn calls cannot
    // publish two pair grants/listeners for one Store.
    let mut registry = registry().lock();
    ensure!(!registry.get(&store_id(&core.store)).is_some_and(|v| v.strong_count() > 0), "mobile bridge already started");
    let runtime = tokio::runtime::Handle::try_current()?;
    let listener = std::net::TcpListener::bind(bind)?;
    listener.set_nonblocking(true)?;
    let address = listener.local_addr()?;
    let listener = tokio::net::TcpListener::from_std(listener)?;
    let expires = unix_seconds() + PAIR_SECONDS;
    let key = random_key();
    let endpoint = transport::endpoint(address)?;
    let payload = json!({"version":1,"endpoint":endpoint,"key":STANDARD.encode(key),"expiresAt":expires,
        "name":std::env::var("HOSTNAME").unwrap_or_else(|_| "Suneiro Desktop".into())});
    transport::write_pair_file(&pair_file, &payload)?;
    let bridge = Arc::new(Bridge { core: Arc::downgrade(core), auth: Mutex::new(Auth { pair_key: Some(key), expires, devices: HashMap::new() }),
        live: Mutex::new(Live::default()), pair_file, mutations: tokio::sync::Mutex::new(()) });
    registry.retain(|_, bridge| bridge.strong_count() > 0);
    registry.insert(store_id(&core.store), Arc::downgrade(&bridge));
    runtime.spawn(transport::serve(listener, bridge));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn request(key: &[u8; 32], device: &str, id: &str, method: &str) -> Envelope {
        Envelope { device: device.into(), boxed: encrypt(key, device, &serde_json::to_vec(&json!({"id":id,"method":method,"params":{}})).unwrap(), "request").unwrap() }
    }
    #[test]
    fn authentication_aad_tamper_expiry_one_use_and_replay() {
        let key = [7;32]; let id = Uuid::nil().to_string();
        let mut auth = Auth { pair_key:Some(key), expires:1000, devices:HashMap::new() };
        assert!(auth.accept(request(&key,"pair",&id,"pair"),1000).is_err());
        assert!(auth.pair_key.is_some());
        assert!(auth.accept(request(&[8;32],"pair",&id,"pair"),999).is_err());
        assert!(open(&key,"other",&encrypt(&key,"pair",b"hello","request").unwrap()).is_err());
        assert!(open(&key,"pair",&seal(&key,"pair",b"hello").unwrap()).is_err()); // reflection
        let mut tampered = STANDARD.decode(encrypt(&key,"pair",b"hello","request").unwrap()).unwrap(); tampered[12] ^= 1;
        assert!(open(&key,"pair",&STANDARD.encode(tampered)).is_err());
        assert!(auth.accept(request(&key,"pair","not-a-uuid","pair"),999).is_err());
        let pair = auth.accept(request(&key,"pair",&id,"pair"),999).unwrap().paired.unwrap();
        assert!(auth.accept(request(&key,"pair",&id,"pair"),999).is_err());
        let device = pair["device"].as_str().unwrap();
        let device_key: [u8;32] = STANDARD.decode(pair["key"].as_str().unwrap()).unwrap().try_into().unwrap();
        assert!(auth.accept(request(&device_key,device,&id,"snapshot"),999).is_ok());
        assert!(auth.accept(request(&device_key,device,&id,"snapshot"),999).is_ok()); // safe polling replay
        assert!(auth.accept(request(&device_key,device,&id,"send"),999).is_ok());
        // UUID formatting differences and changing mutation method cannot bypass deduplication.
        assert!(auth.accept(request(&device_key,device,&Uuid::nil().simple().to_string(),"cancel"),999).is_err());
    }
    #[test]
    fn ring_pending_and_cloud_normalization() {
        let mut live = Live::default();
        let pending = json!({"type":"question","sessionId":"s","requestId":"q","schema":{}});
        live.observe(pending.clone());
        for _ in 0..513 { live.observe(json!({"type":"sessionState","sessionId":"s","state":"running"})); }
        assert_eq!(live.events.len(),512);
        let (events,reset) = live.since(Some(1)); assert!(reset); assert_eq!(events.len(),512);
        assert!(live.pending.values().any(|value| value == &pending));
        assert!(!live.since(Some(live.cursor)).1);
        live.observe(json!({"type":"questionResolved","sessionId":"s","requestId":"q"}));
        assert!(live.pending.is_empty());
        let cursor = live.cursor; live.observe(json!({"type":"cloudAccount","key":"secret"})); assert_eq!(live.cursor,cursor);
    }
    #[test]
    fn device_limit_and_non_evicting_mutation_budget() {
        let key = [3;32];
        let mut auth = Auth { pair_key:Some(key),expires:1000,devices:HashMap::new() };
        for _ in 0..MAX_DEVICES {
            auth.devices.insert(Uuid::new_v4().to_string(),Device { key,seen:HashSet::new() });
        }
        assert!(auth.accept(request(&key,"pair",&Uuid::nil().to_string(),"pair"),1).is_err());
        assert!(auth.pair_key.is_some());
        let device = auth.devices.keys().next().unwrap().clone();
        auth.devices.get_mut(&device).unwrap().seen = (0..MAX_REQUEST_IDS).map(|n| Uuid::from_u128(n as u128)).collect();
        assert!(auth.accept(request(&key,&device,&Uuid::from_u128(MAX_REQUEST_IDS as u128).to_string(),"send"),1).is_err());
        assert!(auth.accept(request(&key,&device,&Uuid::nil().to_string(),"cancel"),1).is_err());
        assert!(auth.accept(request(&key,&device,&Uuid::nil().to_string(),"snapshot"),1).is_ok());
    }
    #[test]
    fn paths_reject_traversal_symlinks_and_allow_deleted_files() {
        for path in ["", ".", "..", "../x", "a/../b", "a/./b", "/etc/passwd", "a//b", "a/", "C:/x", "a\\b", "x\0y"] {
            assert!(relative_path(path).is_err(), "{path:?}");
        }
        let root = tempfile::tempdir().unwrap(); let outside = tempfile::tempdir().unwrap();
        assert!(contained_path(root.path(), relative_path("deleted/file").unwrap()).is_ok());
        #[cfg(unix)] {
            std::os::unix::fs::symlink(outside.path(),root.path().join("escape")).unwrap();
            assert!(contained_path(root.path(),relative_path("escape/secret").unwrap()).is_err());
            std::os::unix::fs::symlink(outside.path().join("missing"),root.path().join("dangling")).unwrap();
            assert!(contained_path(root.path(),relative_path("dangling").unwrap()).is_err());
        }
    }
}
