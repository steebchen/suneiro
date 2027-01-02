//! Agent sessions. Each session owns one ACP agent process running inside the
//! workspace's worktree. Agents authenticate with whatever the user already has
//! set up locally (Claude subscription login, Codex ChatGPT login, OpenCode auth).

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use anyhow::{anyhow, bail, Result};
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{json, Value};
use tokio::sync::mpsc;

use crate::acp::{AcpConnection, Incoming, PROTOCOL_VERSION};
use crate::events::Event;
use crate::root::is_root;
use crate::store::{now, Session, Store};
use crate::Emitter;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentDef {
    pub id: String,
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
}

pub fn builtin_agents() -> Vec<AgentDef> {
    let def = |id: &str, name: &str, command: &str, args: &[&str]| AgentDef {
        id: id.into(),
        name: name.into(),
        command: command.into(),
        args: args.iter().map(|a| a.to_string()).collect(),
    };
    vec![
        def("claude", "Claude Code", "npx", &["-y", "@agentclientprotocol/claude-agent-acp@0.83.0"]),
        def("codex", "Codex", "npx", &["-y", "@agentclientprotocol/codex-acp@2.0.0"]),
        def("opencode", "OpenCode", "opencode", &["acp"]),
    ]
}

const REPLAY_DONE: &str = "replay-done";

struct LiveSession {
    id: String,
    workspace_id: String,
    /// Another one can take over between two turns (`take_over`).
    agent: Mutex<Arc<AgentDef>>,
    cwd: PathBuf,
    conn: tokio::sync::Mutex<Option<Arc<AcpConnection>>>,
    /// The user's MCP servers that its agent started with (`Mcp::revision`).
    mcp_revision: Mutex<Option<u64>>,
    acp_session_id: Mutex<Option<String>>,
    /// Our request id -> JSON-RPC id of the agent's pending permission request.
    permissions: Mutex<HashMap<String, Asked>>,
    /// Our request id -> JSON-RPC id of a pending question (elicitation).
    questions: Mutex<HashMap<String, Asked>>,
    running: AtomicBool,
    replaying: AtomicBool,
    titled: AtomicBool,
    /// Plan mode: the agent plans and asks before acting. Otherwise every
    /// permission request is approved automatically.
    plan: AtomicBool,
    /// While we're changing the agent's mode ourselves, don't treat mode
    /// updates as the agent leaving plan mode.
    applying_mode: AtomicBool,
    config: Mutex<Value>,
    /// The agent accepts `_session/steering` (messages injected mid-turn).
    steering: AtomicBool,
    /// The agent accepts image content in prompts.
    images: AtomicBool,
    /// Latest cumulative cost the agent process reported (Claude and OpenCode
    /// report a running total per process), and this turn's share of it.
    cost_reported: Mutex<Option<f64>>,
    turn_cost: Mutex<Option<f64>>,
    /// Model and effort to apply once the agent's ACP session is there.
    initial: Mutex<Option<Initial>>,
    /// The user's choice for the turns after the running one.
    next: Mutex<Option<Next>>,
    /// The choice there was when the running turn began, until the turn takes it. A later one waits in `next` for the turn's end.
    begins_with: Mutex<Option<Next>>,
    /// One choice of a model after the other.
    choosing: tokio::sync::Mutex<()>,
    /// The model that was waiting for the end of the turn was refused, which a message that took the turn's place has to know.
    refused: Mutex<Option<String>>,
    /// The agent did something in this turn, so its conversation has the turn's message.
    worked: AtomicBool,
    /// The agent's conversation began with this process, so what it cost began at zero.
    began: AtomicBool,
    /// Context for the agent that goes along with the next prompt (e.g. that
    /// the user restored the files to an earlier checkpoint).
    notes: Mutex<Vec<String>>,
    /// Available during handshake too, without waiting for the connect lock.
    transport: Mutex<Option<Arc<AcpConnection>>>,
    closed: AtomicBool,
    cancelled: AtomicBool,
    /// An agent is being started for this chat, and a Stop ends it at once. Holding `conn` says nothing about that: every turn does so for a moment.
    starting: AtomicBool,
    /// The turn's prompt is written to the agent. Until then there is nothing there that could be stopped.
    handed_over: AtomicBool,
    /// Which turn it is: a stop is only for its own one.
    turn: AtomicU64,
    /// Whoever stops the turn, and `hand_over`, decide under this lock.
    ending: Mutex<Ending>,
    /// Messages that take the place of a turn: one after the other, in the order they were sent.
    replacing: tokio::sync::Mutex<()>,
}

#[derive(Debug, Clone)]
struct Initial {
    model: Option<String>,
    effort: Option<String>,
    from: Source,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Source {
    /// A new chat starts with it.
    Preset,
    /// The user switched to it: its effort may have to give way, the model may not.
    Chosen,
    /// What the chat had before its agent was started again. Without it, the agent's own is used.
    Before,
}

/// How a turn ended, once everything the agent sent before that is taken in. Also after an error: what was done until then counts.
async fn with_all_it_did(conn: &AcpConnection, ended: Result<Value>) -> Result<Value> {
    let drained = conn.drain().await;
    ended.and_then(|value| drained.map(|()| value))
}

/// What the agent waits for the user to answer: its JSON-RPC id, and the request.
struct Asked {
    id: Value,
    about: Value,
}

struct Next {
    agent: AgentDef,
    model: String,
    effort: Option<String>,
    /// Model and effort of the agent that goes on until then, as the chat had them before the choice.
    ran: (Option<String>, Option<String>),
    /// What waited to come back on another account (`accounts::picked`).
    kept: Option<String>,
    /// The chat has its line already.
    told: bool,
}

impl LiveSession {
    fn agent(&self) -> Arc<AgentDef> {
        self.agent.lock().clone()
    }
    /// The chat's model is chosen, but the agent runs, or says that it does, with another one.
    fn awaits_choice(&self) -> bool {
        self.is_chosen() || self.initial.lock().as_ref().is_some_and(|i| i.from != Source::Preset)
    }
    /// Another model takes its place at the start of this turn, or after it.
    fn is_chosen(&self) -> bool {
        self.next.lock().is_some() || self.begins_with.lock().is_some()
    }
    /// What the agent goes on with that is being started while another choice waits. `ran`: what it said before it ended.
    fn goes_on_with(&self, ran: &(Option<String>, Option<String>)) -> Option<(Option<String>, Option<String>)> {
        let before = [&self.next, &self.begins_with].into_iter().find_map(|next| next.lock().as_ref().map(|next| next.ran.clone()))?;
        Some(if ran.0.is_some() { ran.clone() } else { before })
    }
    /// Model and effort that the agent says it runs with.
    fn runs_with(&self) -> (Option<String>, Option<String>) {
        let config = self.config.lock();
        let current = |option: Option<&Value>| option.and_then(|o| o["currentValue"].as_str()).map(str::to_string);
        (current(crate::catalog::model_option(&config)), current(crate::catalog::effort_option(&config)))
    }
}

#[derive(Default)]
struct Ending {
    /// How often the user pressed Stop.
    stops: u64,
    /// The turn is being stopped for a message that goes out in its place, and not by the user.
    for_message: bool,
}

/// A message that goes out in the place of a turn. The chat shows it only once it is handed over.
struct Replacement {
    images: Vec<String>,
    handed_over: tokio::sync::oneshot::Sender<()>,
}

/// The message is the agent's, whatever comes of it. Dropped once its prompt is written, or can't be: then the next one may stop its turn.
struct HandedOver(Option<tokio::sync::oneshot::Sender<()>>);
impl Drop for HandedOver {
    fn drop(&mut self) {
        if let Some(tell) = self.0.take() {
            let _ = tell.send(());
        }
    }
}

/// The user pressed Stop before the agent had the message: it was not sent, and nothing of it is in the chat.
#[derive(Debug)]
pub struct TakenBack;
impl std::fmt::Display for TakenBack {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Not sent: the task was stopped.")
    }
}
impl std::error::Error for TakenBack {}

/// Until the agent is ready, or can't be.
struct Starting<'a>(&'a AtomicBool);
impl<'a> Starting<'a> {
    fn new(starting: &'a AtomicBool) -> Self {
        starting.store(true, Ordering::SeqCst);
        Self(starting)
    }
}
impl Drop for Starting<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

struct Connecting(Option<Arc<AcpConnection>>);

impl Drop for Connecting {
    fn drop(&mut self) {
        if let Some(conn) = self.0.take() {
            conn.kill();
        }
    }
}

pub struct Agents {
    store: Arc<Store>,
    emitter: Emitter,
    sessions: Mutex<HashMap<String, Arc<LiveSession>>>,
    defs: Mutex<Vec<AgentDef>>,
    file_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    pub(crate) admissions: crate::supervision::Admissions,
    core: Mutex<Option<std::sync::Weak<crate::Core>>>,
}

impl Agents {
    pub fn new(store: Arc<Store>, emitter: Emitter) -> Self {
        Self {
            store,
            emitter,
            sessions: Mutex::default(),
            defs: Mutex::new(builtin_agents()),
            file_locks: Mutex::default(),
            admissions: Default::default(),
            core: Mutex::default(),
        }
    }

    pub fn attach_core(&self, core: std::sync::Weak<crate::Core>) {
        *self.core.lock() = Some(core);
    }
    #[cfg(unix)]
    fn chrome(&self) -> Option<Arc<crate::computer_use::bridge::Chrome>> {
        Some(self.core.lock().as_ref()?.upgrade()?.chrome.clone())
    }
    fn mcp(&self) -> Option<Arc<crate::mcp::Mcp>> {
        Some(self.core.lock().as_ref()?.upgrade()?.mcp.clone())
    }
    /// The chat's Chrome switch was turned on or the user's MCP servers changed after
    /// its agent started, and agents take tools only at startup.
    fn tools_changed(&self, s: &LiveSession) -> bool {
        #[cfg(unix)]
        if self.chrome().is_some_and(|chrome| chrome.needs_restart(&s.id)) {
            return true;
        }
        let Some(had) = *s.mcp_revision.lock() else { return false };
        self.mcp().is_some_and(|mcp| mcp.revision() != had)
    }
    /// Stops the agent, so the next connect brings the tools along.
    async fn restart_for_tools(&self, s: &LiveSession, unused: bool) -> Result<()> {
        crate::accounts::disconnect(&s.transport, &s.conn).await;
        // Not every agent goes on with the model its conversation had: Codex takes the one in its configuration.
        let (model, effort) = s.runs_with();
        if model.is_some() && s.initial.lock().as_ref().is_none_or(|i| i.from != Source::Chosen) {
            *s.initial.lock() = Some(Initial { model, effort, from: Source::Preset });
        }
        // Agents don't save a conversation without messages, so there is none to resume.
        if unused {
            let session = self.store.session(&s.id)?;
            *s.acp_session_id.lock() = None;
            s.initial.lock().get_or_insert(Initial { model: session.model, effort: session.effort, from: Source::Preset });
        }
        Ok(())
    }
    fn delegation_servers(&self, session: &str) -> Value {
        if self.is_reviewer(session) {
            return json!([]);
        }
        let core = self.core.lock().as_ref().and_then(|core| core.upgrade());
        let mut servers = core
            .map(|core| core.delegation_servers(session))
            .unwrap_or_else(|| json!([]));
        if is_root(session) {
            return servers;
        }
        #[cfg(unix)]
        if let (Some(config), Some(servers)) = (self.chrome().and_then(|chrome| chrome.mcp_config(session)), servers.as_array_mut()) {
            servers.push(config);
        }
        servers
    }
    /// Suneiro's own tools, and the user's MCP servers where the chat may have any tools.
    async fn mcp_servers(&self, s: &LiveSession, caps: &Value) -> Result<Value> {
        let mut servers = self.delegation_servers(&s.id);
        let Some(mcp) = self.mcp().filter(|_| !is_root(&s.id) && !self.is_reviewer(&s.id)) else { return Ok(servers) };
        let http = caps.pointer("/mcpCapabilities/http").and_then(Value::as_bool).unwrap_or(false);
        // The keychain can wait for the user.
        let (revision, own) = tokio::task::spawn_blocking(move || mcp.for_agent(http)).await??;
        *s.mcp_revision.lock() = Some(revision);
        if let Some(servers) = servers.as_array_mut() {
            servers.extend(own);
        }
        Ok(servers)
    }

    pub(crate) async fn prepare_reviewer(self: &Arc<Self>, session_id: &str) -> Result<String> {
        let s = self.get(session_id)?;
        self.connect(&s).await?;
        let config = s.config.lock();
        let (_, value) = reviewer_mode(&config).ok_or_else(|| anyhow!("agent does not advertise a restricted review mode"))?;
        Ok(if value == "read-only" { "agent-enforced read-only" } else { "plan mode; permissions denied; not sandboxed" }.into())
    }

    pub(crate) fn is_reviewer(&self, session_id: &str) -> bool {
        match self.store.setting(&format!("review_session:{session_id}")) {
            Ok(value) => value.is_some(),
            Err(_) => true,
        }
    }

    pub fn defs(&self) -> Vec<AgentDef> {
        self.defs.lock().clone()
    }

    /// Add or replace an agent definition.
    pub fn register(&self, def: AgentDef) {
        let mut defs = self.defs.lock();
        defs.retain(|d| d.id != def.id);
        defs.push(def);
    }

    pub fn def(&self, id: &str) -> Result<AgentDef> {
        self.defs.lock().iter().find(|a| a.id == id).cloned().ok_or_else(|| anyhow!("unknown agent `{id}`"))
    }

    fn live(&self, session: &Session, cwd: PathBuf) -> Result<Arc<LiveSession>> {
        anyhow::ensure!(!self.store.workspace(&session.workspace_id)?.is_cloud(), "cloud sessions must use the cloud backend, never a local ACP process");
        if let Some(s) = self.sessions.lock().get(&session.id) {
            return Ok(s.clone());
        }
        let live = Arc::new(LiveSession {
            id: session.id.clone(),
            workspace_id: session.workspace_id.clone(),
            agent: Mutex::new(Arc::new(self.def(&session.agent_id)?)),
            cwd,
            conn: tokio::sync::Mutex::new(None),
            mcp_revision: Mutex::default(),
            acp_session_id: Mutex::new(session.acp_session_id.clone()),
            permissions: Mutex::default(),
            questions: Mutex::default(),
            running: AtomicBool::new(false),
            replaying: AtomicBool::new(false),
            titled: AtomicBool::new(!session.title.is_empty()),
            plan: AtomicBool::new(false),
            applying_mode: AtomicBool::new(false),
            config: Mutex::new(json!([])),
            steering: AtomicBool::new(false),
            images: AtomicBool::new(true),
            cost_reported: Mutex::new(None),
            turn_cost: Mutex::new(None),
            initial: Mutex::new(None),
            next: Mutex::default(),
            begins_with: Mutex::default(),
            choosing: Default::default(),
            refused: Mutex::default(),
            worked: AtomicBool::new(false),
            began: AtomicBool::new(false),
            notes: Mutex::default(),
            transport: Mutex::new(None),
            closed: AtomicBool::new(false),
            cancelled: AtomicBool::new(false),
            starting: AtomicBool::new(false),
            handed_over: AtomicBool::new(false),
            turn: AtomicU64::new(0),
            ending: Mutex::default(),
            replacing: tokio::sync::Mutex::default(),
        });
        Ok(self.sessions.lock().entry(session.id.clone()).or_insert(live).clone())
    }

    fn get(&self, session_id: &str) -> Result<Arc<LiveSession>> {
        if let Some(s) = self.sessions.lock().get(session_id) {
            return Ok(s.clone());
        }
        let session = self.store.session(session_id)?;
        let ws = self.store.workspace(&session.workspace_id)?;
        self.live(&session, PathBuf::from(ws.path))
    }

    fn state(&self, s: &LiveSession, state: &str, error: Option<String>) {
        if state == "error" {
            let core = self.core.lock().as_ref().and_then(|core| core.upgrade());
            if let Some(core) = core {
                core.delegation_failure(&s.id, error.as_deref().unwrap_or("unknown agent error"));
            }
        }
        self.emitter.emit(Event::SessionState { session_id: s.id.clone(), state: state.into(), error, phase: None });
    }

    /// Start the agent in the background so config options (model, mode) are
    /// ready by the time the user types their first message.
    pub fn warm_up(self: &Arc<Self>, session_id: &str) {
        let this = self.clone();
        let session_id = session_id.to_string();
        tokio::spawn(async move {
            let Ok(s) = this.get(&session_id) else { return };
            let agent = s.agent();
            if let Err(e) = this.connect(&s).await {
                // Ended for another one that takes over.
                if !s.is_chosen() && Arc::ptr_eq(&agent, &s.agent()) {
                    this.state(&s, "error", Some(format!("{e:#}")));
                }
            }
        });
    }

    async fn connect(self: &Arc<Self>, s: &Arc<LiveSession>) -> Result<Arc<AcpConnection>> {
        let mut guard = s.conn.lock().await;
        if !s.running.load(Ordering::SeqCst) {
            s.cancelled.store(false, Ordering::SeqCst);
        }
        if s.closed.load(Ordering::SeqCst) || s.cancelled.load(Ordering::SeqCst) {
            bail!("agent session was closed or canceled before connecting");
        }
        if let Some(conn) = guard.as_ref().filter(|c| c.is_alive()) {
            if self.is_reviewer(&s.id) { self.apply_mode(s, conn).await?; }
            return Ok(conn.clone());
        }
        // Whoever stopped before this is seen below, and whoever stops from now on ends the agent.
        let starting = Starting::new(&s.starting);
        if !s.running.load(Ordering::SeqCst) {
            self.state(s, "connecting", None);
        }
        let ready = async {
            loop {
                if s.closed.load(Ordering::SeqCst) || s.cancelled.load(Ordering::SeqCst) {
                    bail!("agent startup canceled");
                }
                match self.store.workspace(&s.workspace_id)?.status.as_str() {
                    "creating" => tokio::time::sleep(std::time::Duration::from_millis(150)).await,
                    "failed" => bail!("the workspace's worktree could not be created (see the Setup tab)"),
                    "archived" => bail!("this workspace is archived; restore it first"),
                    _ => break,
                }
            }
            Ok(())
        };
        tokio::time::timeout(std::time::Duration::from_secs(300), ready)
            .await
            .map_err(|_| anyhow!("workspace setup timed out after 5 minutes; see the Setup tab"))??;
        let agent = s.agent();
        let ran = s.runs_with();
        let (account, moving) = crate::accounts::start(&self.core, &s.id, &agent.id)?;
        let (conn, rx) = AcpConnection::spawn_as(&agent.command, &agent.args, &s.cwd, &account)?;
        let mut attempt = Connecting(Some(conn.clone()));
        *s.transport.lock() = Some(conn.clone());
        self.resolve_requests(s);
        s.replaying.store(false, Ordering::SeqCst);
        *s.cost_reported.lock() = None;
        tokio::spawn(self.clone().handle_incoming(s.clone(), conn.clone(), rx));
        if s.closed.load(Ordering::SeqCst) || s.cancelled.load(Ordering::SeqCst) {
            bail!("agent startup canceled");
        }
        let init = conn
            .request(
                "initialize",
                json!({
                    "protocolVersion": PROTOCOL_VERSION,
                    "clientCapabilities": {
                        "fs": {"readTextFile": false, "writeTextFile": false},
                        "terminal": false,
                        "elicitation": {"form": {}}
                    },
                    "clientInfo": {"name": "suneiro", "version": env!("CARGO_PKG_VERSION")}
                }),
            )
            .await?;
        let caps = init.get("agentCapabilities").cloned().unwrap_or(Value::Null);
        self.emitter.emit(Event::SessionCapabilities {
            session_id: s.id.clone(),
            capabilities: crate::capabilities::SessionCapabilities::from_initialize(&init),
        });
        s.steering.store(
            init.pointer("/_meta/steering/supported").and_then(Value::as_bool).unwrap_or(false),
            Ordering::SeqCst,
        );
        s.images.store(
            caps.pointer("/promptCapabilities/image").and_then(Value::as_bool).unwrap_or(false),
            Ordering::SeqCst,
        );
        let cwd = s.cwd.to_string_lossy().to_string();
        let mcp_servers = self.mcp_servers(s, &caps).await?;
        if s.initial.lock().is_none() {
            // Agents don't all go on with the model their conversation had.
            let (model, effort) = match s.goes_on_with(&ran) {
                Some(before) => before,
                None => self.store.session(&s.id).map(|s| (s.model, s.effort))?,
            };
            if model.is_some() {
                *s.initial.lock() = Some(Initial { model, effort, from: Source::Before });
            }
        }
        let existing = s.acp_session_id.lock().clone();
        // An agent that is told the conversation anyway doesn't need its own old one.
        let told = self.store.is_told(&s.id, &agent.id)?;
        let mut resumed = None;
        if let Some(id) = &existing {
            let mut params = json!({"sessionId": id, "cwd": cwd, "mcpServers": mcp_servers});
            if is_root(&s.id) {
                params["_meta"] = root_meta();
            }
            let result: Result<Value> = if caps.pointer("/sessionCapabilities/resume").is_some_and(Value::is_object) {
                conn.request("session/resume", params).await
            } else if caps.get("loadSession").and_then(Value::as_bool) == Some(true) {
                s.replaying.store(true, Ordering::SeqCst);
                let result = conn.request("session/load", params).await;
                conn.mark(REPLAY_DONE);
                result
            } else if told {
                Err(anyhow!("this agent can't resume"))
            } else {
                bail!("agent cannot resume saved conversation `{id}`; start a new chat explicitly to keep the existing conversation intact");
            };
            resumed = match result {
                Ok(response) => Some(response),
                Err(e) if told && conn.is_alive() => {
                    log::info!("{} starts again with the whole chat: {e:#}", agent.id);
                    self.store.seen_nothing(&s.id, &agent.id)?;
                    None
                }
                Err(e) => bail!("could not resume saved conversation `{id}`: {e:#}. Existing conversation was kept; no prompt was replayed. Retry or start a new chat explicitly"),
            };
        }
        let is_new = resumed.is_none();
        s.began.store(is_new, Ordering::SeqCst);
        let response = if let Some(response) = resumed {
            response
        } else {
            let mut params = json!({"cwd": cwd, "mcpServers": mcp_servers});
            if is_root(&s.id) {
                params["_meta"] = root_meta();
            }
            let response = conn.request("session/new", params).await?;
            let id = response
                .get("sessionId")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
                .ok_or_else(|| anyhow!("agent returned no sessionId"))?;
            self.store.set_conversation(&s.id, &agent.id, id)?;
            *s.acp_session_id.lock() = Some(id.to_string());
            response
        };
        if s.agent().id == "opencode" {
            let config = &response["configOptions"];
            let initial = s.initial.lock().clone();
            let validation = crate::opencode::validate_initial(
                config,
                initial.as_ref().filter(|i| i.from != Source::Before).and_then(|i| i.model.as_deref()),
                initial.as_ref().filter(|i| i.from == Source::Preset).and_then(|i| i.effort.as_deref()),
            );
            if let Err(error) = validation {
                conn.kill();
                return Err(error);
            }
        }

        if let Some(moving) = &moving {
            let (model, effort) = s.goes_on_with(&ran).unwrap_or_else(|| moving.wanted());
            let mut initial = s.initial.lock();
            if initial.as_ref().is_none_or(|i| i.from != Source::Chosen) {
                *initial = Some(Initial { model, effort, from: Source::Preset });
            }
        }
        if let Some(opts) = response.get("configOptions").filter(|v| v.is_array()) {
            self.set_config_options(s, opts.clone());
        }
        if is_new || s.initial.lock().is_some() {
            // Claude permission-mode changes can switch models; apply the user's pin last.
            if s.agent().id == "claude" {
                if let Err(e) = self.apply_mode(s, &conn).await {
                    log::warn!("could not apply permission mode: {e:#}");
                }
            }

            if let Err(e) = self.apply_initial(s, &conn).await {
                let from = s.initial.lock().as_ref().map(|i| i.from);
                if from == Some(Source::Chosen) || (from == Some(Source::Preset) && matches!(agent.id.as_str(), "opencode" | "codex")) {
                    conn.kill();
                    return Err(e);
                }
                log::warn!("could not apply initial model: {e:#}");
                self.settled(s);
            }
        }
        if let Err(e) = self.apply_mode(s, &conn).await {
            if s.agent().id == "codex" || self.is_reviewer(&s.id) {
                conn.kill();
                return Err(e);
            }
            log::warn!("could not apply permission mode: {e:#}");
        }
        {
            // A Stop finds an agent that starts, or one that is ready, never something in between.
            let _ending = s.ending.lock();
            if !conn.is_alive() || s.closed.load(Ordering::SeqCst) || s.cancelled.load(Ordering::SeqCst) {
                bail!("agent disconnected or startup canceled before the session was ready");
            }
            drop(starting);
        }
        if let Some(moving) = moving {
            crate::accounts::arrived(&self.core, &s.id, &s.agent().id, moving)?;
        }
        if !s.running.load(Ordering::SeqCst) {
            self.state(s, "idle", None);
        }
        *guard = Some(conn.clone());
        attempt.0.take();
        Ok(conn)
    }

    fn resolve_requests(&self, s: &LiveSession) {
        let permissions: Vec<String> = s.permissions.lock().drain().map(|(id, _)| id).collect();
        for request_id in permissions {
            self.emitter.emit(Event::PermissionResolved { session_id: s.id.clone(), request_id });
        }
        let questions: Vec<String> = s.questions.lock().drain().map(|(id, _)| id).collect();
        for request_id in questions {
            self.emitter.emit(Event::QuestionResolved { session_id: s.id.clone(), request_id });
        }
    }

    async fn handle_incoming(
        self: Arc<Self>,
        s: Arc<LiveSession>,
        conn: Arc<AcpConnection>,
        mut rx: mpsc::UnboundedReceiver<Incoming>,
    ) {
        while let Some(msg) = rx.recv().await {
            if !s.transport.lock().as_ref().is_some_and(|active| Arc::ptr_eq(active, &conn)) {
                break;
            }
            match msg {
                Incoming::Barrier(done) => {
                    let _ = done.send(());
                }
                Incoming::Marker(REPLAY_DONE) => s.replaying.store(false, Ordering::SeqCst),
                Incoming::Marker(_) => {}
                Incoming::Notification { method, params } if method == "session/update" => {
                    if s.replaying.load(Ordering::SeqCst) {
                        continue;
                    }
                    let Some(update) = params.get("update").cloned() else { continue };
                    self.on_update(&s, update);
                }
                Incoming::Notification { .. } => {}
                Incoming::Request { id, method, params } => match method.as_str() {
                    // Root's own tools are pre-approved; it gets nothing else.
                    "session/request_permission" if self.is_reviewer(&s.id) || is_root(&s.id) => {
                        let _ = conn.respond(id, json!({"outcome": {"outcome": "cancelled"}})).await;
                    }
                    "session/request_permission" if !s.plan.load(Ordering::SeqCst) => {
                        let options = params.get("options").cloned().unwrap_or(json!([]));
                        let outcome = match auto_allow_option(&options) {
                            Some(option_id) => json!({"outcome": "selected", "optionId": option_id}),
                            None => json!({"outcome": "cancelled"}),
                        };
                        let _ = conn.respond(id, json!({"outcome": outcome})).await;
                    }
                    "session/request_permission" => {
                        let request_id = uuid::Uuid::new_v4().to_string();
                        s.permissions.lock().insert(request_id.clone(), Asked { id, about: params.clone() });
                        self.emitter.emit(Event::PermissionRequest {
                            session_id: s.id.clone(),
                            request_id,
                            tool_call: params.get("toolCall").cloned().unwrap_or(Value::Null),
                            options: params.get("options").cloned().unwrap_or(json!([])),
                        });
                    }
                    "elicitation/create" if params["mode"] == "form" || params["mode"].is_null() => {
                        let request_id = uuid::Uuid::new_v4().to_string();
                        s.questions.lock().insert(request_id.clone(), Asked { id, about: params.clone() });
                        self.emitter.emit(Event::Question {
                            session_id: s.id.clone(),
                            request_id,
                            message: params["message"].as_str().unwrap_or("").to_string(),
                            schema: params.get("requestedSchema").cloned().unwrap_or(json!({})),
                            tool_call_id: params["toolCallId"].as_str().map(str::to_string),
                            auto_resolve_ms: params.pointer("/_meta/codex/autoResolutionMs").and_then(|v| v.as_u64()),
                        });
                    }
                    "elicitation/create" => {
                        // URL mode (e.g. MCP OAuth) isn't supported yet.
                        let _ = conn.respond(id, json!({"action": "decline"})).await;
                    }
                    _ => {
                        let _ = conn.respond_error(id, -32601, "method not supported").await;
                    }
                },
                Incoming::Closed { stderr_tail } => {
                    s.replaying.store(false, Ordering::SeqCst);
                    let pending: Vec<String> = s.permissions.lock().drain().map(|(k, _)| k).collect();
                    for request_id in pending {
                        self.emitter.emit(Event::PermissionResolved { session_id: s.id.clone(), request_id });
                    }
                    let questions: Vec<String> = s.questions.lock().drain().map(|(k, _)| k).collect();
                    for request_id in questions {
                        self.emitter.emit(Event::QuestionResolved { session_id: s.id.clone(), request_id });
                    }
                    // One that the app ended, for example at a Stop, is no crash: its turn says how it went.
                    if s.running.load(Ordering::SeqCst) && !conn.was_killed() {
                        let tail = stderr_tail.lines().rev().take(8).collect::<Vec<_>>();
                        let tail = tail.into_iter().rev().collect::<Vec<_>>().join("\n");
                        self.state(&s, "error", Some(format!("Agent exited unexpectedly.\n{tail}")));
                    }
                    break;
                }
            }
        }
    }

    fn on_update(self: &Arc<Self>, s: &Arc<LiveSession>, update: Value) {
        let kind = update.get("sessionUpdate").and_then(|k| k.as_str()).unwrap_or("");
        if matches!(kind, "agent_message_chunk" | "agent_thought_chunk" | "tool_call" | "plan") && s.handed_over.load(Ordering::SeqCst) {
            s.worked.store(true, Ordering::SeqCst);
        }
        match kind {
            "config_option_update" => {
                if let Some(opts) = update.get("configOptions") {
                    self.set_config_options(s, opts.clone());
                    self.check_plan_exit(s);
                }
            }
            "usage_update" => {
                if let Some(total) = update.pointer("/cost/amount").and_then(|v| v.as_f64()) {
                    if update.pointer("/cost/currency").and_then(|c| c.as_str()).unwrap_or("USD") == "USD" {
                        let mut last = s.cost_reported.lock();
                        // Per-process running total: the increase is this turn's
                        // cost; a smaller value means the total was reset.
                        let delta = match *last {
                            Some(prev) if total + 1e-9 >= prev => total - prev,
                            Some(_) => total,
                            None => 0.0_f64.max(total - self.baseline_after_resume(s, total)),
                        };
                        *last = Some(total);
                        let mut turn = s.turn_cost.lock();
                        *turn = Some(turn.unwrap_or(0.0) + delta);
                    }
                }
            }
            "current_mode_update" => {
                if let Some(mode) = update.get("currentModeId").and_then(|m| m.as_str()) {
                    let mut config = s.config.lock().clone();
                    if let Some(opts) = config.as_array_mut() {
                        for o in opts.iter_mut().filter(|o| o["id"] == "mode") {
                            o["currentValue"] = json!(mode);
                        }
                    }
                    self.set_config_options(s, config);
                    self.check_plan_exit(s);
                }
            }
            "session_info_update" => {
                // Agents often echo the raw prompt here; only use it if we have nothing better.
                if let Some(title) = update.get("title").and_then(|t| t.as_str()) {
                    if !s.titled.load(Ordering::SeqCst) {
                        self.set_title(s, title);
                    }
                }
            }
            _ => {}
        }
        self.emitter.emit(Event::SessionUpdate { session_id: s.id.clone(), update });
    }

    /// The agent runs with the model that was waiting for it, so what it says of its model is the chat's.
    fn settled(&self, s: &LiveSession) {
        let held = s.awaits_choice();
        s.initial.lock().take();
        if held {
            let config = s.config.lock().clone();
            self.set_config_options(s, config);
            if let Ok(session) = self.store.session(&s.id) {
                self.emitter.emit(Event::SessionChanged { session });
            }
        }
    }

    /// First cost report of a freshly connected process. A brand-new session
    /// starts at zero; a resumed one may report its earlier total again, so we
    /// count only what exceeds the cost already recorded for this session.
    fn baseline_after_resume(&self, s: &LiveSession, total: f64) -> f64 {
        if s.began.load(Ordering::SeqCst) {
            return 0.0;
        }
        let agent = s.agent();
        let recorded: f64 =
            self.store.usage_for_session(&s.id).map(|rows| rows.iter().filter(|u| u.agent == agent.id).filter_map(|u| u.cost_usd).sum()).unwrap_or(0.0);
        // If the reported total is below what we recorded, it restarted at zero.
        if total + 1e-9 >= recorded {
            recorded
        } else {
            0.0
        }
    }

    /// Store a finished turn's tokens and cost, and tell the UI.
    fn record_usage(&self, s: &LiveSession, result: &Value) {
        let cost = s.turn_cost.lock().take();
        let usage = &result["usage"];
        let n = |k: &str| usage[k].as_i64().unwrap_or(0);
        let input = n("inputTokens");
        let cached = n("cachedReadTokens") + n("cachedWriteTokens");
        let output = n("outputTokens") + n("thoughtTokens");
        if input + cached + output == 0 && cost.is_none() {
            return;
        }
        let configured = crate::catalog::model_option(&s.config.lock())
            .and_then(|o| o["currentValue"].as_str().map(str::to_string));
        let model = if s.agent().id == "codex" {
            crate::codex::reported_model(result).map(str::to_string).or(configured)
        } else {
            configured.or_else(|| result.pointer("/_meta/quota/model_usage/0/model").and_then(|m| m.as_str()).map(str::to_string))
        }.unwrap_or_else(|| "unknown".into());
        let Ok(ws) = self.store.workspace(&s.workspace_id) else { return };
        let record = crate::store::UsageRecord {
            session_id: s.id.clone(),
            workspace_id: ws.id,
            repo_id: ws.repo_id,
            agent: s.agent().id.clone(),
            model,
            ts: now(),
            input_tokens: input,
            cached_tokens: cached,
            output_tokens: output,
            cost_usd: cost,
        };
        if self.store.add_usage(&record).is_ok() {
            self.emitter.emit(Event::Usage { session_id: s.id.clone(), usage: crate::usage::price(record) });
        }
    }

    fn set_config_options(&self, s: &LiveSession, opts: Value) {
        if let Some(catalog) = crate::catalog::from_config(&opts) {
            crate::catalog::save(&self.store, &s.agent().id, &catalog);
        }
        *s.config.lock() = opts.clone();
        if s.awaits_choice() {
            return;
        }
        let (model, effort) = s.runs_with();
        if model.is_some() || effort.is_some() {
            let _ = self.store.set_running_model(&s.id, model.as_deref(), effort.as_deref());
        }
        self.emitter.emit(Event::SessionConfig { session_id: s.id.clone(), config_options: opts });
    }

    /// When the user approves a plan, agents leave plan mode on their own;
    /// follow them back to auto-accept.
    fn check_plan_exit(self: &Arc<Self>, s: &Arc<LiveSession>) {
        if self.is_reviewer(&s.id) || !s.plan.load(Ordering::SeqCst) || s.applying_mode.load(Ordering::SeqCst) {
            return;
        }
        if is_plan(&s.config.lock()) {
            return;
        }
        s.plan.store(false, Ordering::SeqCst);
        self.emitter.emit(Event::SessionMode { session_id: s.id.clone(), plan: false });
        let this = self.clone();
        let s = s.clone();
        tokio::spawn(async move {
            let conn = s.conn.lock().await.clone();
            if let Some(conn) = conn {
                let _ = this.apply_mode(&s, &conn).await;
            }
        });
    }

    /// Push our plan/auto-accept choice into the agent's own config options.
    async fn apply_mode(&self, s: &LiveSession, conn: &AcpConnection) -> Result<()> {
        let changes = if self.is_reviewer(&s.id) {
            let config = s.config.lock();
            let modes = reviewer_modes(&config).ok_or_else(|| anyhow!("agent does not advertise a restricted review mode"))?;
            if modes.iter().all(|(id, value)| option(&config, id).is_some_and(|o| o["currentValue"] == *value)) { Vec::new() } else { modes }
        } else if is_root(&s.id) {
            let config = s.config.lock();
            let ask = option(&config, "mode").is_some_and(|o| has_value(o, "default") && o["currentValue"] != "default");
            if ask { vec![("mode".into(), "default".into())] } else { Vec::new() }
        } else if s.agent().id == "codex" {
            crate::codex::mode_changes(&s.config.lock(), s.plan.load(Ordering::SeqCst))?
        } else {
            mode_changes(&s.config.lock(), s.plan.load(Ordering::SeqCst))
        };

        if changes.is_empty() {
            return Ok(());
        }
        s.applying_mode.store(true, Ordering::SeqCst);
        let acp_id = s.acp_session_id.lock().clone().unwrap_or_default();
        let mut result = Ok(());
        for (config_id, value) in changes {
            match conn.request("session/set_config_option", json!({"sessionId": acp_id, "configId": config_id, "value": value})).await {
                Ok(r) => {
                    if let Some(opts) = r.get("configOptions").filter(|v| v.is_array()) {
                        self.set_config_options(s, opts.clone());
                    }
                }
                Err(e) => result = Err(e),
            }
        }
        s.applying_mode.store(false, Ordering::SeqCst);
        if self.is_reviewer(&s.id) {
            let config = s.config.lock();
            let modes = reviewer_modes(&config).ok_or_else(|| anyhow!("review mode unavailable"))?;
            if !modes.iter().all(|(id, value)| option(&config, id).is_some_and(|o| o["currentValue"] == *value)) { bail!("agent did not confirm restricted review mode"); }
        }
        result
    }

    /// Choose model, effort and plan mode for a session before it connects.
    pub fn preset(&self, session_id: &str, plan: bool, model: Option<String>, effort: Option<String>) -> Result<()> {
        let s = self.get(session_id)?;
        s.plan.store(plan, Ordering::SeqCst);
        *s.initial.lock() = Some(Initial { model, effort, from: Source::Preset });
        if plan {
            self.emitter.emit(Event::SessionMode { session_id: s.id.clone(), plan });
        }
        Ok(())
    }

    async fn apply_initial(&self, s: &LiveSession, conn: &AcpConnection) -> Result<()> {
        let Some(Initial { model, effort, from }) = s.initial.lock().clone() else { return Ok(()) };
        let agent = s.agent();
        let (model, effort) = if agent.id == "codex" { crate::codex::preset(model, effort) } else { (model, effort) };
        let acp_id = s.acp_session_id.lock().clone().unwrap_or_default();
        // Model first: the available effort levels can depend on it.
        for (is_model, want) in [(true, model), (false, effort)] {
            let Some(want) = want else { continue };
            let change = {
                let config = s.config.lock();
                let option = if is_model {
                    crate::catalog::model_option(&config)
                } else {
                    crate::catalog::effort_option(&config)
                };
                let offered = option.map(crate::catalog::choices).unwrap_or_default();
                let has = |value: &str| offered.iter().any(|c| c.value == value);
                let want = match from {
                    Source::Chosen if !is_model => crate::handoff::fit_effort(&offered, &want),
                    Source::Before if !has(&want) => None,
                    _ => Some(want),
                };
                let Some(want) = want else { continue };
                if agent.id == "opencode" {
                    let id = option.and_then(|o| o["id"].as_str()).unwrap_or(if is_model { "model" } else { "effort" });
                    crate::opencode::validate_control(&config, id, &json!(want))?;
                }
                if agent.id == "codex" && !has(&want) {
                    bail!("Codex does not support requested {} `{want}` for this session", if is_model { "model" } else { "reasoning effort" });
                }
                // Claude Code also takes other names for a model than the ones it lists.
                let sent = has(&want) || (is_model && from == Source::Chosen);
                match option {
                    Some(o) if sent && o["currentValue"] != want.as_str() => Some((o["id"].as_str().unwrap_or("").to_string(), want)),
                    None if is_model && from == Source::Chosen => bail!("{} doesn't let Suneiro choose its model", agent.name),
                    _ => None,
                }
            };
            let Some((config_id, want)) = change else { continue };
            let r = conn.request("session/set_config_option", json!({"sessionId": acp_id, "configId": config_id, "value": want})).await?;
            if let Some(opts) = r.get("configOptions").filter(|v| v.is_array()) {
                self.set_config_options(s, opts.clone());
            }
        }
        self.settled(s);
        Ok(())
    }

    /// The user picked another model for this chat, from its own agent or from another one. It answers from the next
    /// message on; a turn that runs now ends as it began. The conversation, its files and everything else stay.
    pub async fn switch_model(self: &Arc<Self>, session_id: &str, agent_id: &str, model: &str, effort: Option<String>) -> Result<()> {
        if self.is_reviewer(session_id) { bail!("reviewer configuration is fixed; create a task instead"); }
        let s = self.get(session_id)?;
        let def = self.def(agent_id)?;
        let _one = s.choosing.lock().await;
        let before = self.store.session(session_id)?;
        let stays = before.agent_id == agent_id;
        anyhow::ensure!(stays || !is_root(session_id), "Root keeps its agent; only its model can change");
        // One that was only kept from the model before is shown once the agent says what the new one has.
        let shown = effort.clone();
        let starting = s.initial.lock().as_ref().and_then(|initial| initial.effort.clone());
        let waiting = [&s.next, &s.begins_with].into_iter().find_map(|next| next.lock().as_ref().map(|n| (n.effort.clone(), n.kept.clone(), n.ran.clone())));
        let (wished, kept, ran) = waiting.unwrap_or_else(|| (starting, None, (before.model.clone(), before.effort.clone())));
        let effort = effort.or_else(|| wished.or(before.effort.clone()).filter(|_| !model.ends_with(']')));
        let used = self.store.has_user_message(session_id)?;
        let kept = crate::accounts::picked(&self.store, session_id)?.or(kept);
        let busy = {
            let _ending = s.ending.lock();
            self.store.choose_model(session_id, agent_id, Some(model), shown.as_deref())?;
            let other = s.agent().id != agent_id;
            let busy = s.running.load(Ordering::SeqCst);
            *s.next.lock() = Some(Next { agent: def, model: model.into(), effort, ran, kept: kept.clone(), told: busy });
            // Nobody needs the one that is just being started any more.
            if other && !busy && s.starting.load(Ordering::SeqCst) {
                if let Some(conn) = s.transport.lock().as_ref() {
                    conn.kill();
                }
            }
            busy
        };
        if stays && !busy {
            let done = async {
                self.take_over(&s, &s.next, false).await?;
                self.connect(&s).await
            };
            if let Err(e) = done.await {
                s.next.lock().take();
                s.initial.lock().take();
                self.store.choose_model(session_id, agent_id, before.model.as_deref(), before.effort.as_deref())?;
                crate::accounts::unpicked(&self.store, session_id, kept)?;
                if s.transport.lock().as_ref().is_some_and(|conn| conn.is_alive()) {
                    let config = s.config.lock().clone();
                    self.set_config_options(&s, config);
                }
                return Err(e);
            }
        }
        let session = self.store.session(session_id)?;
        if used && (session.agent_id != before.agent_id || session.model != before.model) {
            self.emitter.emit(self.store.switched(session.clone(), &before));
        }
        self.emitter.emit(Event::SessionChanged { session });
        // It is there after a restart, also right after this.
        self.store.flush_events();
        if !stays && !busy {
            self.take_over(&s, &s.next, false).await?;
            self.warm_up(session_id);
        }
        Ok(())
    }

    /// Between two turns: the model chosen meanwhile takes its place. `starting`: by the turn that is about to start, or ends.
    async fn take_over(&self, s: &LiveSession, chosen: &Mutex<Option<Next>>, starting: bool) -> Result<()> {
        let mut conn = s.conn.lock().await;
        let (kept, told, before) = {
            let _ending = s.ending.lock();
            if !starting && s.running.load(Ordering::SeqCst) {
                return Ok(());
            }
            let Some(Next { agent, model, effort, kept, told, .. }) = chosen.lock().take() else { return Ok(()) };
            *s.initial.lock() = Some(Initial { model: Some(model), effort, from: Source::Chosen });
            let before = (agent.id != s.agent().id).then(|| {
                s.transport.lock().take();
                *s.agent.lock() = Arc::new(agent);
                *s.config.lock() = json!([]);
                *s.mcp_revision.lock() = None;
                *s.turn_cost.lock() = None;
                s.steering.store(false, Ordering::SeqCst);
                s.images.store(true, Ordering::SeqCst);
                conn.take()
            });
            (kept, told, before)
        };
        if let Some(before) = before {
            self.resolve_requests(s);
            crate::accounts::left(&self.core, &s.id);
            *s.acp_session_id.lock() = self.store.session(&s.id)?.acp_session_id;
            // Two agents never work in one folder at the same time.
            if let Some(before) = before {
                before.end().await;
            }
            return Ok(());
        }
        let Some(conn) = conn.as_ref().filter(|conn| conn.is_alive()) else { return Ok(()) }; // applied on connect
        let Err(error) = self.apply_initial(s, conn).await else { return Ok(()) };
        self.keep_model(s, kept, told)?;
        Err(error.context(format!("{} didn't take this model, so the chat keeps the one it had", s.agent().name)))
    }

    /// The agent refused the chosen model and runs with the one it had: that is what the chat shows, too.
    fn keep_model(&self, s: &LiveSession, kept: Option<String>, told: bool) -> Result<()> {
        s.initial.lock().take();
        // Another choice has been made since.
        if s.next.lock().is_some() {
            return Ok(());
        }
        let chosen = self.store.session(&s.id)?;
        let (model, effort) = s.runs_with();
        self.store.choose_model(&s.id, &chosen.agent_id, model.as_deref(), effort.as_deref())?;
        crate::accounts::unpicked(&self.store, &s.id, kept)?;
        let session = self.store.session(&s.id)?;
        if told && session.model != chosen.model {
            self.emitter.emit(self.store.switched(session.clone(), &chosen));
        }
        let config = s.config.lock().clone();
        self.set_config_options(s, config);
        self.emitter.emit(Event::SessionChanged { session });
        Ok(())
    }

    pub async fn set_plan_mode(self: &Arc<Self>, session_id: &str, plan: bool) -> Result<()> {
        if self.is_reviewer(session_id) && !plan { bail!("reviewer permissions cannot be elevated; create a task instead"); }
        if is_root(session_id) { bail!("Root has no plan mode; it only uses its own tools"); }
        let s = self.get(session_id)?;
        s.plan.store(plan, Ordering::SeqCst);
        self.emitter.emit(Event::SessionMode { session_id: s.id.clone(), plan });
        // Leaving plan mode also approves anything the agent is waiting on.
        if !plan {
            let conn = s.conn.lock().await.clone();
            if let Some(conn) = &conn {
                let pending: Vec<(String, Asked)> = s.permissions.lock().drain().collect();
                for (request_id, asked) in pending {
                    let _ = conn.respond(asked.id, json!({"outcome": {"outcome": "cancelled"}})).await;
                    self.emitter.emit(Event::PermissionResolved { session_id: s.id.clone(), request_id });
                }
            }
        }
        let conn = s.conn.lock().await.clone();
        match conn {
            Some(conn) => {
                let result = self.apply_mode(&s, &conn).await;
                if s.agent().id == "codex" && result.is_err() {
                    conn.kill();
                    s.conn.lock().await.take();
                }
                result
            }
            None => Ok(()), // applied on connect
        }
    }

    fn set_title(&self, s: &LiveSession, title: &str) {
        let title: String = title.lines().next().unwrap_or("").chars().take(60).collect();
        if title.trim().is_empty() {
            return;
        }
        s.titled.store(true, Ordering::SeqCst);
        let _ = self.store.set_session_title(&s.id, &title);
        self.emitter.emit(Event::SessionTitle { session_id: s.id.clone(), title });
    }

    /// Instant heuristic title, upgraded to a Haiku summary when it arrives.
    /// The workspace gets the same title if it doesn't have one yet.
    fn auto_title(self: &Arc<Self>, s: &Arc<LiveSession>, text: &str) {
        let text = crate::root::strip_marker(text);
        let quick = crate::title::quick_title(text);
        self.set_title(s, &quick);
        let title_workspace = self.store.workspace(&s.workspace_id).map(|w| w.title.is_empty()).unwrap_or(false);
        if title_workspace {
            self.set_workspace_title(&s.workspace_id, &quick);
        }
        let this = self.clone();
        let s = s.clone();
        let text = text.to_string();
        tokio::spawn(async move {
            let summary = crate::title::summarize(&text).await;
            if let Some(summary) = &summary {
                this.set_title(&s, summary);
                if title_workspace {
                    this.set_workspace_title(&s.workspace_id, summary);
                }
            }
            if title_workspace {
                this.name_branch(&s.workspace_id, summary.as_deref().unwrap_or(&quick)).await;
            }
        });
    }

    /// Rename a workspace's auto-named branch ("suneiro/tokyo") after its task
    /// ("suneiro/fix-login-bug"), as long as it hasn't been pushed.
    async fn name_branch(&self, workspace_id: &str, title: &str) {
        // The worktree may still be checking out.
        let mut waited = 0;
        let ws = loop {
            let Ok(ws) = self.store.workspace(workspace_id) else { return };
            if ws.is_cloud() { return; }
            if ws.status != "creating" {
                break ws;
            }
            if waited > 600 {
                return;
            }
            waited += 1;
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        };
        let settings: crate::setup::Settings =
            self.store.setting("settings").ok().flatten().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
        let Some(slug) = crate::workspace::branch_slug(title) else { return };
        let path = std::path::Path::new(&ws.path);
        let pushed = crate::git::has_upstream(path).await || crate::git::remote_branch_exists(path, &ws.branch).await;
        if !settings.rename_branches || !ws.branch.ends_with(&ws.name) || pushed {
            return;
        }
        let prefix = &ws.branch[..ws.branch.len() - ws.name.len()];
        let mut branch = format!("{prefix}{slug}");
        let mut n = 2;
        while crate::git::branch_exists(path, &branch).await || crate::git::remote_branch_exists(path, &branch).await {
            branch = format!("{prefix}{slug}-{n}");
            n += 1;
        }
        if let Err(e) = crate::git::git(path, &["branch", "-m", &ws.branch, &branch]).await {
            log::warn!("could not rename branch: {e:#}");
            return;
        }
        let _ = self.store.set_workspace_branch(workspace_id, &branch);
        let _ = self.store.made_branch_renamed(workspace_id, &ws.branch, &branch);
        self.emitter.emit(Event::WorkspaceBranch { workspace_id: workspace_id.into(), branch });
    }

    fn set_workspace_title(&self, workspace_id: &str, title: &str) {
        if title.trim().is_empty() {
            return;
        }
        let _ = self.store.set_workspace_title(workspace_id, title);
        self.emitter.emit(Event::WorkspaceTitle { workspace_id: workspace_id.into(), title: title.into() });
    }

    pub fn prompt(self: &Arc<Self>, session_id: &str, text: String) -> Result<()> {
        self.prompt_with(session_id, text, Vec::new())
    }

    /// Prompt with attached images (paths of image files).
    pub fn prompt_with(self: &Arc<Self>, session_id: &str, text: String, images: Vec<String>) -> Result<()> {
        self.prompt_with_options(session_id, text, images, true, None)
    }

    /// Send an approved brief literally: no implicit @file attachments or queued context.
    pub fn prompt_brief(self: &Arc<Self>, session_id: &str, text: String) -> Result<()> {
        self.prompt_with_options(session_id, text, Vec::new(), false, None)
    }

    fn announce(self: &Arc<Self>, s: &Arc<LiveSession>, text: &str, images: Vec<String>) {
        if !s.titled.load(Ordering::SeqCst) && !text.trim().is_empty() {
            self.auto_title(s, text);
        }
        self.emitter.emit(Event::UserMessage { session_id: s.id.clone(), text: text.into(), ts: now(), images, steered: false });
    }

    /// The one place where it is decided whether the agent gets a turn's message or a Stop came first. After `Some` a Stop stops the turn;
    /// after `None` the agent never gets the message, and a `replacement` is still the sender's.
    fn hand_over(self: &Arc<Self>, s: &Arc<LiveSession>, text: &str, replacement: &mut Option<Replacement>) -> Option<HandedOver> {
        let _ending = s.ending.lock();
        if s.closed.load(Ordering::SeqCst) || s.cancelled.load(Ordering::SeqCst) {
            return None;
        }
        Some(HandedOver(replacement.take().map(|Replacement { images, handed_over }| {
            self.announce(s, text, images);
            handed_over
        })))
    }

    fn prompt_with_options(self: &Arc<Self>, session_id: &str, text: String, images: Vec<String>, expand_context: bool, mut replacement: Option<Replacement>) -> Result<()> {
        let expand_context = expand_context && !self.is_reviewer(session_id);
        let s = self.get(session_id)?;
        let lock = self.workspace_lock(&s.workspace_id);
        let _guard = lock.try_lock().map_err(|_| anyhow!("workspace operation is running; wait for it to finish"))?;
        let ws = self.store.workspace(&s.workspace_id)?;
        let permit = self.admissions.admit(&self.store, session_id, &ws.repo_id)?;
        // Before the turn starts: a failed look must not leave the chat "working".
        let restart = if self.tools_changed(&s) { Some(!self.store.has_user_message(&s.id)?) } else { None };
        let so_far = {
            // A Stop finds either no turn or this one, never half of it. For a replacement, `steer_with` holds the lock already.
            let _ending = replacement.is_none().then(|| s.ending.lock());
            // Another agent is told what was said before this message. Under the lock, so that no switch comes in between.
            let so_far = self.store.said_so_far(&s.id)?;
            if s.running.swap(true, Ordering::SeqCst) {
                bail!("agent is still working");
            }
            s.turn.fetch_add(1, Ordering::SeqCst);
            s.cancelled.store(false, Ordering::SeqCst);
            s.worked.store(false, Ordering::SeqCst);
            s.refused.lock().take();
            *s.begins_with.lock() = s.next.lock().take();
            so_far
        };
        if replacement.is_none() {
            self.announce(&s, &text, images.clone());
        }
        self.state(&s, "running", None);
        self.emitter.emit(Event::WorkspaceStatus { workspace_id: s.workspace_id.clone(), status: "dirty".into() });

        let this = self.clone();
        tokio::spawn(async move {
            let mut result = async {
                if crate::accounts::should_move(&this.core, &s.id, &s.agent().id) {
                    crate::accounts::disconnect(&s.transport, &s.conn).await;
                }
                if let Some(unused) = restart {
                    this.restart_for_tools(&s, unused).await?;
                }
                this.take_over(&s, &s.begins_with, true).await?;
                let conn = this.connect(&s).await?;
                let missed = this.store.missed(&s.id, &s.agent().id, so_far)?;
                let checkpoint = this.checkpoint(&s).await;
                let acp_id = s.acp_session_id.lock().clone().unwrap_or_default();
                let literal = !expand_context || this.is_reviewer(&s.id) || this.store.setting(&format!("literal_context:{}", s.id))?.is_some();
                let mut blocks = if literal { json!([{"type": "text", "text": text}]) } else { prompt_blocks(&text, &s.cwd) };
                if let Some(list) = blocks.as_array_mut() {
                    list.extend(image_blocks(&images, s.images.load(Ordering::SeqCst)));
                    if let Some(missed) = missed {
                        // A command of the agent works only at the start of the prompt.
                        let at = if text.starts_with('/') { list.len() } else { 0 };
                        list.insert(at, json!({"type": "text", "text": missed}));
                    }
                }
                let handed_over = this.hand_over(&s, &text, &mut replacement);
                // It belongs to the message before it in the chat.
                if let (Some(commit), None) = (checkpoint, &replacement) {
                    this.emitter.emit(Event::Checkpoint { session_id: s.id.clone(), commit });
                }
                let notes: Vec<String> = if expand_context { s.notes.lock().drain(..).collect() } else { Vec::new() };
                if let (false, Some(list)) = (notes.is_empty(), blocks.as_array_mut()) {
                    list.push(json!({"type": "text", "text": format!("<system-reminder>\n{}\n</system-reminder>", notes.join("\n"))}));
                }

                let r = if let Some(handed_over) = handed_over {
                    let written = || {
                        s.handed_over.store(true, Ordering::SeqCst);
                        drop(handed_over);
                    };
                    conn.request_then("session/prompt", json!({"sessionId": acp_id, "prompt": blocks}), None, written).await
                } else {
                    Err(anyhow!("prompt canceled before it was sent"))
                };
                let r = with_all_it_did(&conn, r).await;

                let r = if s.agent().id == "opencode" {
                    crate::opencode::prompt_result(r, !images.is_empty() && s.images.load(Ordering::SeqCst))
                } else {
                    r
                };

                if r.is_err() {
                    let mut pending = s.notes.lock();
                    let later = std::mem::take(&mut *pending);
                    *pending = notes.into_iter().chain(later).collect();
                }
                r
            }.await;
            while crate::accounts::should_continue(&this.core, &s.id, &s.agent().id, s.runs_with().0, &result).await && !s.cancelled.load(Ordering::SeqCst) {
                this.record_usage(&s, &json!({}));
                result = async {
                    crate::accounts::disconnect(&s.transport, &s.conn).await;
                    let conn = this.connect(&s).await?;
                    if s.closed.load(Ordering::SeqCst) || s.cancelled.load(Ordering::SeqCst) {
                        bail!("canceled while the chat moved to another account");
                    }
                    let acp_id = s.acp_session_id.lock().clone().unwrap_or_default();
                    let mut prompt = json!([{"type": "text", "text": crate::accounts::CONTINUE}]);
                    // It began again there, and knows nothing of this chat.
                    if s.began.load(Ordering::SeqCst) {
                        let until = this.store.said_so_far(&s.id)?;
                        let whole = this.store.missed(&s.id, &s.agent().id, until)?.ok_or_else(|| anyhow!("the chat could not be read for the next account"))?;
                        prompt = json!([{"type": "text", "text": whole}, {"type": "text", "text": crate::accounts::CONTINUE_CHAT}]);
                        if let Some(list) = prompt.as_array_mut() {
                            list.extend(image_blocks(&images, s.images.load(Ordering::SeqCst)));
                        }
                    }
                    let r = conn.request("session/prompt", json!({"sessionId": acp_id, "prompt": prompt})).await;
                    with_all_it_did(&conn, r).await
                }.await;
            }
            // The agent couldn't be reached: the chat shows the message with the reason, unless a Stop came first.
            let taken_back = replacement.is_some() && this.hand_over(&s, &text, &mut replacement).is_none();
            // The Stop came before the agent had the message, and the agent is as ready as before.
            let never_sent = result.is_err()
                && !s.handed_over.load(Ordering::SeqCst)
                && s.cancelled.load(Ordering::SeqCst)
                && !s.closed.load(Ordering::SeqCst)
                && s.transport.lock().as_ref().is_some_and(|conn| conn.is_alive());
            let id = s.agent().id.clone();
            let noted = match &result {
                Ok(_) => this.store.caught_up(&s.id, &id),
                Err(_) if s.worked.load(Ordering::SeqCst) => this.store.worked(&s.id, &id),
                // What the user stopped in time it isn't told later, either.
                Err(_) if !s.handed_over.load(Ordering::SeqCst) && !s.cancelled.load(Ordering::SeqCst) && expand_context && !is_root(&s.id) => this.store.never_got(&s.id, &id),
                _ => Ok(()),
            };
            if let Err(e) = noted {
                log::warn!("the agent may be told again what it knows: {e:#}");
            }
            // Before another model takes over, which the turn didn't run on.
            if let Ok(r) = &result {
                this.record_usage(&s, r);
            }
            // The turn failed before it took the choice it had.
            let unused = s.begins_with.lock().take();
            if let Some(unused) = unused {
                s.next.lock().get_or_insert(unused);
            }
            // Before the turn's end is told, with which the next message goes out.
            let chosen = s.next.lock().as_ref().is_some_and(|next| next.agent.id == s.agent().id);
            if chosen && !s.closed.load(Ordering::SeqCst) {
                if let Err(e) = this.take_over(&s, &s.next, true).await {
                    let error = format!("{e:#}");
                    *s.refused.lock() = Some(error.clone());
                    // Not `state`: the turn didn't fail.
                    this.emitter.emit(Event::SessionState { session_id: s.id.clone(), state: "error".into(), error: Some(error), phase: None });
                }
            }
            s.handed_over.store(false, Ordering::SeqCst);
            s.running.store(false, Ordering::SeqCst);
            let for_message = std::mem::take(&mut s.ending.lock().for_message);
            match result {
                _ if taken_back => this.state(&s, "idle", None),
                Ok(r) => {
                    let stop_reason = r.get("stopReason").and_then(Value::as_str).unwrap_or("end_turn");
                    this.emitter.emit(Event::TurnEnd {
                        session_id: s.id.clone(),
                        stop_reason: stop_reason.into(),
                        ts: now(),
                        for_message,
                    });
                    this.state(&s, "idle", None);
                }
                Err(_) if never_sent => {
                    this.emitter.emit(Event::TurnEnd { session_id: s.id.clone(), stop_reason: "cancelled".into(), ts: now(), for_message });
                    this.state(&s, "idle", None);
                }
                // The agent didn't stop, or stopped with an error: it was asked to, and the next turn says whether it still works.
                Err(e) if for_message => {
                    log::info!("turn ended for the next message: {e:#}");
                    this.emitter.emit(Event::TurnEnd { session_id: s.id.clone(), stop_reason: "cancelled".into(), ts: now(), for_message });
                    this.state(&s, "idle", None);
                }
                Err(e) => this.state(&s, "error", Some(format!("{e:#}"))),
            }
            this.emitter.emit(Event::WorkspaceStatus { workspace_id: s.workspace_id.clone(), status: "dirty".into() });
            drop(permit);
            // Ready for the next message. A turn that started already does this itself.
            if s.next.lock().is_some() && !s.closed.load(Ordering::SeqCst) {
                if let Err(e) = this.take_over(&s, &s.next, false).await {
                    this.state(&s, "error", Some(format!("{e:#}")));
                } else {
                    this.warm_up(&s.id);
                }
            }
        });
        Ok(())
    }

    /// Snapshot the worktree before a turn so the user can go back to it.
    /// Best-effort: a failure only means there's no restore point.
    async fn checkpoint(&self, s: &LiveSession) -> Option<String> {
        if is_root(&s.id) {
            return None; // no files of its own
        }
        let lock = self.workspace_lock(&s.workspace_id);
        let _guard = lock.lock().await;
        let refname = format!("refs/runner/checkpoints/{}/{}", s.id, now());
        match crate::git::checkpoint(&s.cwd, &refname).await {
            Ok(commit) => Some(commit),
            Err(e) => {
                log::warn!("checkpoint failed: {e:#}");
                None
            }
        }
    }

    /// Serializes snapshotting and restoring a workspace's files.
    pub fn workspace_lock(&self, workspace_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.file_locks.lock().entry(workspace_id.to_string()).or_default().clone()
    }

    /// Tell every open chat of a workspace something along with its next prompt.
    pub fn add_note(&self, workspace_id: &str, note: &str) {
        for s in self.sessions.lock().values().filter(|s| s.workspace_id == workspace_id) {
            s.notes.lock().push(note.to_string());
        }
    }

    /// Tell one chat something along with its next prompt.
    pub(crate) fn note_session(&self, session_id: &str, note: &str) -> Result<()> {
        self.get(session_id)?.notes.lock().push(note.to_string());
        Ok(())
    }

    /// Whether any chat of the workspace is in the middle of a turn.
    pub fn workspace_busy(&self, workspace_id: &str) -> bool {
        self.sessions.lock().values().any(|s| s.workspace_id == workspace_id && s.running.load(Ordering::SeqCst))
    }

    /// Deliver a message now. If a turn is running, agents that support
    /// steering get it injected into that turn; others are stopped and then
    /// prompted. With no turn running it's an ordinary prompt.
    /// Returns "injected", "interrupted" or "sent", or fails with `TakenBack`.
    pub async fn steer(self: &Arc<Self>, session_id: &str, text: String) -> Result<&'static str> {
        self.steer_with(session_id, text, Vec::new()).await
    }

    pub async fn steer_with(
        self: &Arc<Self>,
        session_id: &str,
        text: String,
        images: Vec<String>,
    ) -> Result<&'static str> {
        let s = self.get(session_id)?;
        let stops = s.ending.lock().stops;
        // While a message is on its way in the place of a turn, the next one goes behind it.
        if s.replacing.try_lock().is_ok() && !s.running.load(Ordering::SeqCst) {
            self.prompt_with(session_id, text, images)?;
            return Ok("sent");
        }
        let conn = s.conn.lock().await.clone();
        if let (true, Some(conn)) = (s.steering.load(Ordering::SeqCst), conn) {
            let acp_id = s.acp_session_id.lock().clone().unwrap_or_default();
            let mut blocks = prompt_blocks(&text, &s.cwd);
            if let Some(list) = blocks.as_array_mut() {
                list.extend(image_blocks(&images, s.images.load(Ordering::SeqCst)));
            }
            let r = conn
                .request(
                    "_session/steering",
                    json!({
                        "sessionId": acp_id,
                        "prompt": blocks,
                        // If the turn just ended, hand the message back so it
                        // goes through a normal, tracked session/prompt.
                        "_meta": {"steering": {"idleBehavior": "promptRequired"}}
                    }),
                )
                .await?;
            return match r["outcome"].as_str().unwrap_or("") {
                "injected" | "startedNewTurn" => {
                    self.emitter.emit(Event::UserMessage { session_id: s.id.clone(), text, ts: now(), images, steered: true });
                    Ok("injected")
                }
                "promptRequired" => {
                    self.prompt_with(session_id, text, images)?;
                    Ok("sent")
                }
                other => bail!("the agent couldn't take the message right now ({other})"),
            };
        }
        // No steering support: stop the turn, then send.
        let _replacing = s.replacing.lock().await;
        let taken_back = |ending: &Ending| if ending.stops == stops { Ok(()) } else { Err(TakenBack) };
        // The message before this one reaches the agent first, or stopping its turn would lose it.
        while s.running.load(Ordering::SeqCst) && !s.handed_over.load(Ordering::SeqCst) {
            taken_back(&s.ending.lock())?;
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        let (running, turn) = {
            let mut ending = s.ending.lock();
            taken_back(&ending)?;
            let running = s.running.load(Ordering::SeqCst);
            // A turn that the user has stopped already stays stopped by the user.
            if running && !s.cancelled.swap(true, Ordering::SeqCst) {
                ending.for_message = true;
            }
            (running, s.turn.load(Ordering::SeqCst))
        };
        if running {
            self.withdraw_chrome(session_id);
            self.stop_turn(&s, turn).await?;
        }
        // Its last events are out once it doesn't count any more.
        let ended = || self.admissions.running(&[s.id.clone()].into()) == 0 && !s.running.load(Ordering::SeqCst);
        for _ in 0..600 {
            if ended() {
                break;
            }
            taken_back(&s.ending.lock())?;
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        if !ended() {
            bail!("the agent didn't stop in time; the message is still queued");
        }
        // The message was for the model that the user had chosen.
        if let Some(refused) = s.refused.lock().take() {
            bail!("{refused}");
        }
        let (handed_over, done) = tokio::sync::oneshot::channel();
        {
            // From here on a Stop finds a turn, whose message `hand_over` gives to the agent or not.
            let ending = s.ending.lock();
            taken_back(&ending)?;
            self.prompt_with_options(session_id, text, images.clone(), true, Some(Replacement { images, handed_over }))?;
        }
        done.await.map_err(|_| TakenBack)?;
        Ok("interrupted")
    }

    /// The user's Stop: it ends the turn, and takes back what was to go out in its place.
    pub async fn cancel(&self, session_id: &str) -> Result<()> {
        self.withdraw_chrome(session_id);
        let s = self.get(session_id)?;
        let turn = {
            let mut ending = s.ending.lock();
            ending.stops += 1;
            ending.for_message = false;
            let starting = s.starting.load(Ordering::SeqCst);
            if !starting && !s.running.load(Ordering::SeqCst) {
                return Ok(());
            }
            s.cancelled.store(true, Ordering::SeqCst);
            if starting {
                // Before it is spawned there is none, and `connect` sees the Stop right after that.
                if let Some(conn) = s.transport.lock().as_ref() {
                    conn.kill();
                }
                return Ok(());
            }
            s.turn.load(Ordering::SeqCst)
        };
        self.stop_turn(&s, turn).await
    }

    fn withdraw_chrome(&self, _session_id: &str) {
        #[cfg(unix)]
        if let Some(chrome) = self.chrome() {
            chrome.withdraw(_session_id);
        }
    }

    async fn stop_turn(&self, s: &LiveSession, turn: u64) -> Result<()> {
        let conn = s.transport.lock().clone();
        let Some(conn) = conn else { return Ok(()) };
        let permissions: Vec<(String, Asked)> = s.permissions.lock().drain().collect();
        for (request_id, _) in &permissions {
            self.emitter.emit(Event::PermissionResolved { session_id: s.id.clone(), request_id: request_id.clone() });
        }
        let questions: Vec<(String, Asked)> = s.questions.lock().drain().collect();
        for (request_id, _) in &questions {
            self.emitter.emit(Event::QuestionResolved { session_id: s.id.clone(), request_id: request_id.clone() });
        }
        let runs = || s.running.load(Ordering::SeqCst) && s.turn.load(Ordering::SeqCst) == turn;
        let cancel = async {
            for (_, asked) in permissions {
                conn.respond(asked.id, json!({"outcome": {"outcome": "cancelled"}})).await?;
            }
            for (_, asked) in questions {
                conn.respond(asked.id, json!({"action": "cancel"})).await?;
            }
            // Overtaking the prompt it would be ignored, and the agent would work on.
            while runs() && !s.handed_over.load(Ordering::SeqCst) {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
            if !runs() {
                return Ok(());
            }
            let acp_id = s.acp_session_id.lock().clone().unwrap_or_default();
            conn.notify("session/cancel", json!({"sessionId": acp_id})).await?;
            while runs() {
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            }
            Ok::<(), anyhow::Error>(())
        };
        // Includes blocked replies and stdin writes, not just the response grace period.
        match tokio::time::timeout(std::time::Duration::from_secs(5), cancel).await {
            Ok(Ok(())) => Ok(()),
            Ok(Err(e)) => {
                conn.kill();
                Err(e)
            }
            // For a message that goes out in its place: the agent is started again for it, and didn't crash.
            Err(_) if s.ending.lock().for_message => {
                crate::accounts::disconnect(&s.transport, &s.conn).await;
                Ok(())
            }
            Err(_) => {
                self.end_agent_of(s, turn, &conn);
                Ok(())
            }
        }
    }

    /// Only while that turn runs: it may have ended after all, and the next one begun.
    fn end_agent_of(&self, s: &LiveSession, turn: u64, conn: &AcpConnection) {
        let _ending = s.ending.lock();
        if s.running.load(Ordering::SeqCst) && s.turn.load(Ordering::SeqCst) == turn {
            conn.kill();
        }
    }

    pub async fn respond_permission(&self, session_id: &str, request_id: &str, option_id: Option<String>) -> Result<()> {
        let s = self.get(session_id)?;
        let Asked { id, about } =
            s.permissions.lock().remove(request_id).ok_or_else(|| anyhow!("permission request already resolved"))?;
        let conn = s.conn.lock().await.clone().ok_or_else(|| anyhow!("agent not connected"))?;
        let chosen = about["options"].as_array().into_iter().flatten().find(|o| o["optionId"].as_str() == option_id.as_deref());
        let answer = chosen.and_then(|o| o["name"].as_str()).unwrap_or("No answer").to_string();
        let outcome = match option_id {
            Some(option_id) => json!({"outcome": "selected", "optionId": option_id}),
            None => json!({"outcome": "cancelled"}),
        };
        conn.respond(id, json!({"outcome": outcome})).await?;
        let about = format!("Permission for: {}", about["toolCall"]["title"].as_str().unwrap_or("a step"));
        self.emitter.emit(Event::Answered { session_id: s.id.clone(), about, answer });
        self.emitter.emit(Event::PermissionResolved { session_id: s.id.clone(), request_id: request_id.into() });
        Ok(())
    }

    /// Answer a question: `response` is `{"action": "accept", "content": {..}}`,
    /// `{"action": "decline"}` (skip) or `{"action": "cancel"}`.
    pub async fn answer_question(&self, session_id: &str, request_id: &str, response: Value) -> Result<()> {
        let s = self.get(session_id)?;
        let asked = s.questions.lock().remove(request_id).ok_or_else(|| anyhow!("question already answered"))?;
        let conn = s.conn.lock().await.clone().ok_or_else(|| anyhow!("agent not connected"))?;
        let (about, answer) = crate::handoff::answer_to(asked.about["message"].as_str().unwrap_or(""), &asked.about["requestedSchema"], &response);
        conn.respond(asked.id, response).await?;
        self.emitter.emit(Event::Answered { session_id: s.id.clone(), about, answer });
        self.emitter.emit(Event::QuestionResolved { session_id: s.id.clone(), request_id: request_id.into() });
        Ok(())
    }

    pub async fn set_config(self: &Arc<Self>, session_id: &str, config_id: &str, value: Value) -> Result<()> {
        if self.is_reviewer(session_id) { bail!("reviewer configuration is fixed; create a task instead"); }
        if is_root(session_id) && config_id == "mode" { bail!("Root's permission mode is fixed"); }
        let s = self.get(session_id)?;
        let is_model = config_id == "model" || crate::catalog::model_option(&s.config.lock()).is_some_and(|o| o["id"] == config_id);
        if let (true, Some(model)) = (is_model, value.as_str()) {
            let agent = self.store.session(session_id)?.agent_id;
            return self.switch_model(session_id, &agent, model, None).await;
        }
        // For the model that answers from the next message on, not for the one that answers now.
        if crate::catalog::effort_option(&s.config.lock()).is_some_and(|o| o["id"] == config_id) {
            let (mut next, mut begins_with) = (s.next.lock(), s.begins_with.lock());
            if let (Some(next), Some(effort)) = (next.as_mut().or(begins_with.as_mut()), value.as_str()) {
                next.effort = Some(effort.into());
                let session = self.store.session(session_id)?;
                self.store.choose_model(session_id, &session.agent_id, session.model.as_deref(), Some(effort))?;
                self.emitter.emit(Event::SessionChanged { session: self.store.session(session_id)? });
                return Ok(());
            }
        }
        let conn = self.connect(&s).await?;
        let acp_id = s.acp_session_id.lock().clone().unwrap_or_default();
        if s.agent().id == "opencode" {
            crate::opencode::validate_control(&s.config.lock(), config_id, &value)?;
        }
        let mut params = json!({"sessionId": acp_id, "configId": config_id, "value": value});
        if value.is_boolean() {
            params["type"] = json!("boolean");
        }
        let r = conn.request("session/set_config_option", params).await?;
        if let Some(opts) = r.get("configOptions").filter(|v| v.is_array()) {
            self.set_config_options(&s, opts.clone());
        }
        let config = s.config.lock().clone();
        crate::accounts::chose(&self.store, &s.id, &config, config_id, &value)
    }

    /// Workspace of every chat in the middle of a turn, one entry per chat.
    pub fn running_workspaces(&self) -> Vec<String> {
        self.sessions.lock().values().filter(|s| s.running.load(Ordering::SeqCst)).map(|s| s.workspace_id.clone()).collect()
    }

    /// Whether a message can reach the agent mid-turn without stopping it.
    pub fn can_steer(&self, session_id: &str) -> bool {
        self.sessions.lock().get(session_id).is_some_and(|s| s.steering.load(Ordering::SeqCst))
    }

    pub fn is_running(&self, session_id: &str) -> bool {
        self.sessions.lock().get(session_id).is_some_and(|s| s.running.load(Ordering::SeqCst))
    }

    pub fn close(&self, session_id: &str) {
        #[cfg(unix)]
        if let Some(core) = self.core.lock().as_ref().and_then(|core| core.upgrade()) {
            if let Some(bridge) = core.delegation.bridge.lock().as_ref() {
                bridge.revoke(session_id);
            }
            core.chrome.turn_off(Some(session_id));
        }
        if let Some(s) = self.sessions.lock().remove(session_id) {
            s.closed.store(true, Ordering::SeqCst);
            if let Some(conn) = s.transport.lock().as_ref() {
                conn.kill();
            }
        }
    }

    pub fn shutdown(&self) {
        let ids: Vec<String> = self.sessions.lock().keys().cloned().collect();
        for id in ids {
            self.close(&id);
        }
    }
}

/// Claude Code options for Root: only Suneiro's Root tools, no built-in tools
/// and nothing from the user's own settings (MCP servers, hooks, CLAUDE.md),
/// because any other tool would bypass the checks in root.rs.
fn root_meta() -> Value {
    json!({
        "systemPrompt": crate::root::instructions(),
        "claudeCode": {"options": {
            "tools": [],
            "settingSources": [],
            "strictMcpConfig": true,
            "allowedTools": [format!("mcp__{}", crate::root::MCP_SERVER)],
        }}
    })
}

/// The prompt text plus every `@path` that names a file in the worktree:
/// small text files are embedded (all our agents support embedded context),
/// others are passed as links for the agent to read itself.
fn prompt_blocks(text: &str, cwd: &std::path::Path) -> Value {
    // No empty text block (e.g. images only): the model API rejects those.
    let mut blocks = if text.trim().is_empty() { vec![] } else { vec![json!({"type": "text", "text": text})] };
    let mut seen = std::collections::HashSet::new();
    for word in text.split_whitespace() {
        let Some(path) = word.strip_prefix('@') else { continue };
        let path = path.trim_end_matches([',', '.', ':', ';', ')', '!', '?']);
        let abs = cwd.join(path);
        if path.is_empty() || !abs.is_file() || !seen.insert(path.to_string()) {
            continue;
        }
        let uri = format!("file://{}", abs.display());
        let text = std::fs::metadata(&abs).ok().filter(|m| m.len() <= 200_000).and_then(|_| std::fs::read_to_string(&abs).ok());
        blocks.push(match text {
            Some(text) => json!({"type": "resource", "resource": {"uri": uri, "text": text, "mimeType": "text/plain"}}),
            None => json!({"type": "resource_link", "uri": uri, "name": path}),
        });
    }
    Value::Array(blocks)
}

/// Image files as ACP image blocks, or as links to the files for agents
/// that don't take images directly (they can still open them).
fn image_blocks(paths: &[String], supported: bool) -> Vec<Value> {
    use base64::Engine;
    paths
        .iter()
        .filter_map(|path| {
            let uri = format!("file://{path}");
            if !supported {
                let name = std::path::Path::new(path).file_name()?.to_string_lossy().to_string();
                return Some(json!({"type": "resource_link", "uri": uri, "name": name}));
            }
            let data = std::fs::read(path).ok()?;
            Some(json!({
                "type": "image",
                "mimeType": crate::attachments::mime_type(path),
                "data": base64::engine::general_purpose::STANDARD.encode(data),
                "uri": uri,
            }))
        })
        .collect()
}

/// Prefer "always" so the agent stops asking for the same tool.
fn auto_allow_option(options: &Value) -> Option<String> {
    let options = options.as_array()?;
    ["allow_always", "allow_once"]
        .iter()
        .find_map(|kind| options.iter().find(|o| o["kind"] == *kind))
        .and_then(|o| o["optionId"].as_str())
        .map(str::to_string)
}

fn option<'a>(config: &'a Value, id: &str) -> Option<&'a Value> {
    config.as_array()?.iter().find(|o| o["id"] == id)
}

fn has_value(opt: &Value, value: &str) -> bool {
    let flat = |o: &Value| o["value"] == value;
    opt["options"]
        .as_array()
        .is_some_and(|opts| opts.iter().any(|o| flat(o) || o["options"].as_array().is_some_and(|g| g.iter().any(flat))))
}

fn reviewer_modes(config: &Value) -> Option<Vec<(String, String)>> {
    let mode = reviewer_mode(config)?;
    let mut modes = Vec::new();
    if option(config, "collaboration_mode").is_some_and(|o| has_value(o, "plan")) {
        modes.push(("collaboration_mode".into(), "plan".into()));
    }
    modes.push(mode);
    Some(modes)
}

fn reviewer_mode(config: &Value) -> Option<(String, String)> {
    let mode = option(config, "mode")?;
    let value = ["read-only", "plan"].into_iter().find(|value| has_value(mode, value))?;
    Some(("mode".into(), value.into()))
}

fn is_plan(config: &Value) -> bool {
    ["mode", "collaboration_mode"].iter().filter_map(|id| option(config, id)).any(|o| o["currentValue"] == "plan")
}

/// Config changes that put the agent into plan or auto-accept mode.
///
/// - Claude: `mode` = plan | bypassPermissions
/// - Codex: `collaboration_mode` = plan | default, `mode` = agent-full-access
/// - OpenCode: `mode` = plan | build
fn mode_changes(config: &Value, plan: bool) -> Vec<(String, String)> {
    const AUTO: &[&str] = &["bypassPermissions", "agent-full-access", "build", "acceptEdits", "auto"];
    let mut changes = Vec::new();
    let mut want = |id: &str, value: &str| {
        if let Some(o) = option(config, id) {
            if has_value(o, value) && o["currentValue"] != value {
                changes.push((id.to_string(), value.to_string()));
            }
        }
    };
    let auto_value = option(config, "mode").and_then(|o| AUTO.iter().find(|v| has_value(o, v)).copied());
    let collab_plan = option(config, "collaboration_mode").is_some_and(|o| has_value(o, "plan"));
    if collab_plan {
        want("collaboration_mode", if plan { "plan" } else { "default" });
        if let Some(v) = auto_value {
            want("mode", v);
        }
    } else if plan {
        want("mode", "plan");
    } else if let Some(v) = auto_value {
        want("mode", v);
    }
    changes
}

#[cfg(test)]
mod tests {
    use super::*;

    fn select(id: &str, current: &str, values: &[&str]) -> Value {
        json!({"id": id, "type": "select", "currentValue": current,
               "options": values.iter().map(|v| json!({"value": v, "name": v})).collect::<Vec<_>>()})
    }

    #[test]
    fn claude_mode_changes() {
        let config = json!([select("mode", "auto", &["default", "acceptEdits", "plan", "auto", "bypassPermissions"])]);
        assert_eq!(mode_changes(&config, false), vec![("mode".into(), "bypassPermissions".into())]);
        assert_eq!(mode_changes(&config, true), vec![("mode".into(), "plan".into())]);
    }

    #[test]
    fn codex_mode_changes() {
        let config = json!([
            select("mode", "agent", &["read-only", "workspace-write", "agent", "agent-full-access"]),
            select("collaboration_mode", "default", &["default", "plan"]),
        ]);
        assert_eq!(crate::codex::mode_changes(&config, false).unwrap(), vec![("mode".into(), "agent-full-access".into())]);
        assert_eq!(
            crate::codex::mode_changes(&config, true).unwrap(),
            vec![("mode".into(), "read-only".into()), ("collaboration_mode".into(), "plan".into())]
        );
        assert!(!is_plan(&config));
    }

    #[test]
    fn opencode_mode_changes() {
        let config = json!([select("mode", "build", &["build", "plan"])]);
        assert!(mode_changes(&config, false).is_empty());
        assert_eq!(mode_changes(&config, true), vec![("mode".into(), "plan".into())]);
    }

    #[test]
    fn mentions_become_resource_links() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("src")).unwrap();
        std::fs::write(dir.path().join("src/a.ts"), "x").unwrap();
        let blocks = prompt_blocks("look at @src/a.ts, not @missing.ts or @src/a.ts again", dir.path());
        let blocks = blocks.as_array().unwrap();
        assert_eq!(blocks.len(), 2);
        assert_eq!(blocks[1]["type"], "resource");
        assert_eq!(blocks[1]["resource"]["text"], "x");
        assert_eq!(prompt_blocks("  ", dir.path()), json!([]));
        assert!(blocks[1]["resource"]["uri"].as_str().unwrap().ends_with("/src/a.ts"));
    }

    #[test]
    fn picks_allow_always() {
        let opts = json!([{"optionId": "a", "kind": "allow_once"}, {"optionId": "b", "kind": "allow_always"}, {"optionId": "c", "kind": "reject_once"}]);
        assert_eq!(auto_allow_option(&opts).as_deref(), Some("b"));
    }
}

/// A Stop in the middle of a step that lasts microseconds: each test holds that step open.
#[cfg(test)]
mod stop_tests {
    use super::*;
    use crate::{Repo, Workspace};
    use std::sync::mpsc;
    use std::time::Duration;

    /// Says who it is, and takes a prompt that begins with "slow" as work until it is stopped.
    const AGENT: &str = r#"
const send = (m) => console.log(JSON.stringify({ jsonrpc: "2.0", ...m }));
let end;
require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") return send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (method === "session/new") return send({ id, result: { sessionId: "s" } });
  if (method === "session/cancel") return end?.();
  const { text } = params.prompt[0];
  send({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${process.pid} ${text}` } } } });
  end = () => { end = null; send({ id, result: { stopReason: "cancelled" } }); };
  if (!text.startsWith("slow")) send({ id, result: { stopReason: "end_turn" } });
});
"#;

    type Hook = Arc<Mutex<Option<Box<dyn FnOnce() + Send>>>>;

    struct Chat {
        core: Arc<crate::Core>,
        s: Arc<LiveSession>,
        log: Arc<Mutex<Vec<Event>>>,
        /// Runs once, when the next turn has begun and before its task does anything.
        begun: Hook,
        _dir: tempfile::TempDir,
    }

    impl Chat {
        async fn new() -> Self {
            std::env::set_var("SUNEIRO_NO_AI_TITLES", "1");
            let dir = tempfile::tempdir().unwrap();
            let (log, begun): (Arc<Mutex<Vec<Event>>>, Hook) = Default::default();
            let (sink, hook) = (log.clone(), begun.clone());
            let core = crate::Core::new(&dir.path().join("data"), Arc::new(move |e| {
                // The last thing before the turn's task starts. There is one more after a turn's end.
                let begins = matches!(sink.lock().last(), Some(Event::SessionState { state, .. }) if state == "running");
                if begins && matches!(&e, Event::WorkspaceStatus { .. }) {
                    if let Some(run) = hook.lock().take() {
                        run();
                    }
                }
                sink.lock().push(e);
            })).unwrap();
            core.agents.register(AgentDef { id: "fake".into(), name: "Fake".into(), command: "node".into(), args: vec!["-e".into(), AGENT.into()] });
            let path = dir.path().display().to_string();
            core.store.add_repo(&Repo { id: "r".into(), name: "r".into(), path: path.clone(), default_branch: "main".into() }).unwrap();
            core.store.add_workspace(&Workspace {
                id: "w".into(), repo_id: "r".into(), name: "w".into(), branch: "b".into(), base_branch: "main".into(), path,
                status: "ready".into(), created_at: 0, title: String::new(), archived_at: None, delete_at: None, unread: false,
            }).unwrap();
            let sid = core.create_session("w", "fake", None, None).unwrap().id;
            let s = core.agents.get(&sid).unwrap();
            let c = Self { core, s, log, begun, _dir: dir };
            // The agent runs and has nothing to do.
            c.core.agents.connect(&c.s).await.unwrap();
            c
        }
        /// What reached an agent, as "<its process> <text>".
        fn received(&self) -> Vec<String> {
            self.log.lock().iter().filter_map(|e| match e { Event::SessionUpdate { update, .. } => update["content"]["text"].as_str().map(str::to_owned), _ => None }).collect()
        }
        fn states(&self) -> Vec<(String, Option<String>)> {
            self.log.lock().iter().filter_map(|e| match e { Event::SessionState { state, error, .. } => Some((state.clone(), error.clone())), _ => None }).collect()
        }
        fn ends(&self) -> Vec<(String, bool)> {
            self.log.lock().iter().filter_map(|e| match e { Event::TurnEnd { stop_reason, for_message, .. } => Some((stop_reason.clone(), *for_message)), _ => None }).collect()
        }
        /// Sleeps without tokio: the worker that would wake it can be the one that waits for the database.
        fn until(&self, what: &str, done: impl Fn(&Self) -> bool) {
            for _ in 0..2000 {
                if done(self) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            panic!("timed out waiting for {what}; got {:#?}", self.log.lock());
        }
        fn say(&self, text: &str) -> String {
            self.core.agents.prompt(&self.s.id, text.into()).unwrap();
            self.until(text, |c| c.received().iter().any(|t| t.ends_with(text)));
            self.received().last().unwrap().split(' ').next().unwrap().to_owned()
        }
        fn at_rest(&self) {
            self.until("the turn's end", |c| !c.s.running.load(Ordering::SeqCst) && c.states().last().unwrap().0 != "running");
        }
        /// The next turn's `connect` waits for the database, holding the connection's lock, until the answer is dropped.
        fn hold_the_next_connect(&self) -> mpsc::Sender<()> {
            let (release, wait) = mpsc::channel::<()>();
            let store = self.core.store.clone();
            *self.begun.lock() = Some(Box::new(move || {
                let (held, is_held) = mpsc::channel();
                std::thread::spawn(move || {
                    let _db = store.conn.lock();
                    held.send(()).unwrap();
                    let _ = wait.recv();
                });
                is_held.recv().unwrap();
            }));
            release
        }
        /// The user's Stop while `connect` is held.
        async fn stop_while(&self, release: mpsc::Sender<()>) {
            self.until("the turn at the agent's connection", |c| c.s.conn.try_lock().is_err());
            let (agents, sid) = (self.core.agents.clone(), self.s.id.clone());
            let stop = tokio::spawn(async move { agents.cancel(&sid).await });
            self.until("the Stop", |c| c.s.cancelled.load(Ordering::SeqCst));
            std::thread::sleep(Duration::from_millis(50));
            drop(release);
            stop.await.unwrap().unwrap();
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_stop_while_a_message_looks_for_its_running_agent_leaves_the_agent_alone() {
        let c = Chat::new().await;
        let agent = c.say("one");
        c.at_rest();
        let release = c.hold_the_next_connect();
        c.core.agents.prompt(&c.s.id, "two".into()).unwrap();
        c.stop_while(release).await;
        c.at_rest();
        assert_eq!(c.received(), [format!("{agent} one")], "the agent never gets it");
        assert!(c.states().iter().all(|(state, error)| state != "error" && error.is_none()), "{:?}", c.states());
        assert_eq!(c.ends().last().unwrap(), &("cancelled".into(), false), "it ends as a Stop");
        assert_eq!(c.say("three"), agent, "the same process");
        c.core.shutdown();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_stop_while_a_message_sent_now_looks_for_its_running_agent_takes_it_back() {
        let c = Chat::new().await;
        let agent = c.say("slow one");
        let release = c.hold_the_next_connect();
        let (agents, sid) = (c.core.agents.clone(), c.s.id.clone());
        let two = tokio::spawn(async move { agents.steer(&sid, "two".into()).await });
        c.until("its turn", |c| c.ends().len() == 1 && c.s.running.load(Ordering::SeqCst));
        c.stop_while(release).await;
        assert!(two.await.unwrap().unwrap_err().is::<TakenBack>());
        c.at_rest();
        assert_eq!(c.received(), [format!("{agent} slow one")]);
        assert!(c.states().iter().all(|(state, error)| state != "error" && error.is_none()), "{:?}", c.states());
        assert_eq!(c.say("three"), agent, "the same process");
        c.core.shutdown();
    }

    /// Anything that looks at the connection holds its lock for a moment, also in the middle of a turn.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_stop_while_something_else_looks_at_the_connection_is_an_ordinary_stop() {
        let c = Chat::new().await;
        let agent = c.say("slow one");
        let looks = c.s.conn.lock().await;
        c.core.agents.cancel(&c.s.id).await.unwrap();
        c.at_rest();
        drop(looks);
        assert_eq!((c.ends(), c.states().last().unwrap()), (vec![("cancelled".into(), false)], &("idle".into(), None)));
        assert_eq!(c.say("two"), agent, "the same process");
        c.core.shutdown();
    }

    /// A Stop that has to end the agent (while it starts, or because it doesn't react) is no crash. One that ends by itself is.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn only_an_agent_that_the_app_didnt_end_has_exited_unexpectedly() {
        for ended_by_app in [true, false] {
            let c = Chat::new().await;
            c.say("slow one");
            let conn = c.s.transport.lock().clone().unwrap();
            if ended_by_app {
                conn.kill();
                c.at_rest();
            }
            // Told only now, when the next turn has begun already.
            c.s.running.store(true, Ordering::SeqCst);
            c.s.cancelled.store(false, Ordering::SeqCst);
            let before = c.states().len();
            let (tell, rx) = tokio::sync::mpsc::unbounded_channel();
            tell.send(Incoming::Closed { stderr_tail: "the end".into() }).unwrap();
            c.core.agents.clone().handle_incoming(c.s.clone(), conn, rx).await;
            let crash = ("error".to_string(), Some("Agent exited unexpectedly.\nthe end".to_string()));
            assert_eq!(c.states()[before..], if ended_by_app { vec![] } else { vec![crash] });
            c.core.shutdown();
        }
    }

    /// The five seconds for an agent that doesn't react are over just as its turn ends and the next one begins.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_late_stop_never_ends_the_agent_of_the_next_turn() {
        let c = Chat::new().await;
        let agent = c.say("slow one");
        let turn = c.s.turn.load(Ordering::SeqCst);
        c.core.agents.cancel(&c.s.id).await.unwrap();
        c.at_rest();
        c.say("slow two");
        let conn = c.s.transport.lock().clone().unwrap();
        c.core.agents.end_agent_of(&c.s, turn, &conn);
        assert!(conn.is_alive());
        assert_eq!(c.states().last().unwrap(), &("running".into(), None));
        c.core.agents.cancel(&c.s.id).await.unwrap();
        c.at_rest();
        assert_eq!(c.say("three"), agent, "the same process");
        c.core.shutdown();
    }
}
