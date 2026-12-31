//! Which chat may use Chrome, and the only path from that chat's agent to the tab
//! the user shared.
//!
//! Two consents, both given by the user and never stored: the switch in one chat
//! (`Core::set_chrome`) and sharing one tab in the extension. The socket exists only
//! while a switch is on. Both kinds of clients are this app's own executable: the
//! agent's MCP server, let in once by a token it gets over ACP, and the host Chrome
//! starts for the extension. Turning the switch off drops every connection at once,
//! which withdraws a waiting approval in Chrome.
use super::{native_host::*, *};
use crate::{Core, Emitter, Event};
use parking_lot::Mutex;
use std::{
    os::unix::fs::{FileTypeExt, PermissionsExt},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Weak,
    },
};
use tokio::{
    net::{
        unix::{OwnedReadHalf, OwnedWriteHalf},
        UnixListener, UnixStream,
    },
    sync::{mpsc, oneshot},
    task::AbortHandle,
};

pub const HOST: &str = "com.suneiro.computer_use";
/// Extension ids that may start the host: the Chrome Web Store's, and in debug builds
/// also that of `extensions/chrome` (from the `key` in its manifest). An id doesn't
/// prove where an extension was installed from: both public keys are public, so an
/// unpacked extension can have either id. Leaving the development id out of release
/// builds separates the builds; it doesn't authenticate the extension.
#[cfg(not(debug_assertions))]
pub const EXTENSION_IDS: &[&str] = &["klejncpipagdmepgngpeklbmhmkjkbfg"];
#[cfg(debug_assertions)]
pub const EXTENSION_IDS: &[&str] = &["klejncpipagdmepgngpeklbmhmkjkbfg", "bajeknnlhpehkmpggbbmeekidgpechjd"];
/// Where users get the extension. Release builds don't offer Chrome without it.
pub const EXTENSION_URL: Option<&str> = Some("https://chromewebstore.google.com/detail/klejncpipagdmepgngpeklbmhmkjkbfg");
/// The first extension version whose Stop also ends a share that is still starting.
/// Raise it only for a version that is already in the store.
pub(super) const MIN_EXTENSION_VERSION: &str = "1.0.1";
const HELLO_TIMEOUT: Duration = Duration::from_secs(5);
const NO_TAB: &str = "No Chrome tab is shared with this chat. Ask the user to open the page in Chrome, click the Suneiro extension and share the tab, and to tell you when that's done.";
const ENDED: &str = "Sharing ended before an answer arrived. Nothing is repeated. Tell the user; they can share the tab again, then observe before you assume anything happened.";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Phase {
    /// The switch is on, no tab is shared yet.
    Waiting,
    Shared,
    /// An action waits for the user's answer in Chrome.
    Approval,
}
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub session_id: String,
    pub phase: Phase,
    /// Origin of the shared tab, as the extension reported it.
    pub origin: Option<String>,
    /// Why the last share ended.
    pub notice: Option<String>,
    /// The agent process got its tools after the switch was turned on. Until
    /// then they come with the user's next message.
    pub ready: bool,
}

/// What the UI needs once, at startup; changes come as events.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    pub available: bool,
    pub extension_url: Option<&'static str>,
    pub status: Option<Status>,
}

#[derive(Clone)]
struct App {
    executable: PathBuf,
    /// Chrome's folder for native-messaging hosts; `None` leaves it alone.
    hosts: Option<PathBuf>,
    runtime: Option<PathBuf>,
}
struct Job {
    request: Value,
    reply: oneshot::Sender<Value>,
}
struct Share {
    id: u64,
    jobs: mpsc::Sender<Job>,
    task: AbortHandle,
}
struct Active {
    id: u64,
    status: Status,
    title: String,
    /// Handed out, not used yet.
    token: Option<String>,
    agent: Option<AbortHandle>,
    share: Option<Share>,
    socket: PathBuf,
    accept: AbortHandle,
    lock: std::fs::File,
}
impl Drop for Active {
    fn drop(&mut self) {
        self.accept.abort();
        if let Some(agent) = &self.agent {
            agent.abort();
        }
        if let Some(share) = &self.share {
            share.task.abort();
        }
        let _ = std::fs::remove_file(&self.socket);
        // Closing isn't enough: a process being started right now holds a copy of the file
        // until it runs its own program, and the next switch would find the lock taken.
        use std::os::fd::AsRawFd;
        unsafe { libc::flock(self.lock.as_raw_fd(), libc::LOCK_UN) };
    }
}

pub struct Chrome {
    emitter: Emitter,
    app: Mutex<Option<App>>,
    active: Mutex<Option<Active>>,
    ids: AtomicU64,
}

fn failure(error: &str) -> Value {
    json!({"error":error,"recoverable":true})
}

impl Chrome {
    pub(crate) fn new(emitter: Emitter) -> Arc<Self> {
        Arc::new(Self { emitter, app: Mutex::default(), active: Mutex::default(), ids: AtomicU64::new(1) })
    }
    fn next_id(&self) -> u64 {
        self.ids.fetch_add(1, Ordering::Relaxed)
    }
    pub fn status(&self) -> Option<Status> {
        self.active.lock().as_ref().map(|active| active.status.clone())
    }
    fn announce(&self) {
        self.emitter.emit(Event::Chrome { status: self.status() });
    }

    fn turn_on(self: &Arc<Self>, session: &str, title: &str) -> Result<()> {
        let app = self.app.lock().clone().context("Chrome is not available here")?;
        if self.active.lock().as_ref().is_some_and(|active| active.status.session_id == session) {
            return Ok(());
        }
        register_host(&app)?;
        // Another chat loses Chrome first; its socket and lock are free then.
        self.active.lock().take();
        let id = self.next_id();
        let (listener, socket, lock) = listen(&app)?;
        let accept = tokio::spawn(accept(Arc::downgrade(self), listener)).abort_handle();
        *self.active.lock() = Some(Active {
            id,
            status: Status { session_id: session.into(), phase: Phase::Waiting, origin: None, notice: None, ready: false },
            title: title.into(),
            token: None,
            agent: None,
            share: None,
            socket,
            accept,
            lock,
        });
        self.announce();
        Ok(())
    }
    /// Ends everything for this chat (or any chat) at once.
    pub(crate) fn turn_off(&self, session: Option<&str>) {
        let ended = {
            let mut active = self.active.lock();
            let mine = active.as_ref().is_some_and(|a| session.is_none_or(|session| a.status.session_id == session));
            mine.then(|| active.take()).flatten()
        };
        if ended.is_some() {
            drop(ended);
            self.announce();
        }
    }
    /// The user stopped the turn: an action still waiting must not run later.
    pub(crate) fn withdraw(&self, session: &str) {
        let waiting = {
            let active = self.active.lock();
            active
                .as_ref()
                .filter(|a| a.status.session_id == session && a.status.phase == Phase::Approval)
                .and_then(|a| a.share.as_ref())
                .map(|share| (share.id, share.task.clone()))
        };
        if let Some((id, task)) = waiting {
            task.abort();
            self.share_ended(id, "You stopped the agent while an action was waiting, so sharing ended.");
        }
    }

    /// The MCP server for this chat's next agent process, with a fresh token.
    pub(crate) fn mcp_config(&self, session: &str) -> Option<Value> {
        let executable = self.app.lock().as_ref()?.executable.clone();
        let token = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
        let socket = {
            let mut active = self.active.lock();
            let active = active.as_mut().filter(|a| a.status.session_id == session)?;
            if let Some(agent) = active.agent.take() {
                agent.abort();
            }
            active.token = Some(token.clone());
            active.status.ready = true;
            active.socket.clone()
        };
        self.announce();
        Some(json!({"name":"suneiro-computer","command":executable,"args":[MCP_FLAG],"env":[
            {"name":SOCKET_ENV,"value":socket},
            {"name":TOKEN_ENV,"value":token},
        ]}))
    }
    /// Agents take tools only at startup, so the chat's process has to start again.
    pub(crate) fn needs_restart(&self, session: &str) -> bool {
        self.active.lock().as_ref().is_some_and(|a| a.status.session_id == session && !a.status.ready)
    }

    async fn welcome(self: Arc<Self>, stream: UnixStream) -> Result<()> {
        let executable = self.app.lock().as_ref().context("not available")?.executable.clone();
        verify_peer(&stream, &executable)?;
        let (read, mut write) = stream.into_split();
        let mut read = BufReader::new(read);
        let hello = tokio::time::timeout(HELLO_TIMEOUT, read_line(&mut read)).await??.context("no greeting")?;
        match hello["role"].as_str() {
            Some("agent") => {
                let error = {
                    let mut guard = self.active.lock();
                    let active = guard.as_mut().context("Chrome is off")?;
                    // Compared and spent under the lock: a token lets in one process, once.
                    if active.token.is_some() && active.token.as_deref() == hello["token"].as_str() {
                        active.token = None;
                        let id = active.id;
                        active.agent = Some(tokio::spawn(agent(self.clone(), id, read, write)).abort_handle());
                        return Ok(());
                    }
                    json!({"error":"this chat's access was already used or has ended","recoverable":false})
                };
                write_line(&mut write, &error).await
            }
            _ => {
                // First of all, so that an old extension can't end a share that works.
                if !compatible(&hello["hello"]["version"]) {
                    // The extension shows this and stops; versions before 1.0.1 do too.
                    let reason = format!("Update the Suneiro extension to {MIN_EXTENSION_VERSION} or later: open chrome://extensions, turn on Developer mode and click Update. Then share the tab again.");
                    return write_line(&mut write, &json!({"event":"refused","reason":reason})).await;
                }
                let origin = hello["hello"]["origin"].as_str().filter(|o| o.len() <= 300 && (o.starts_with("http://") || o.starts_with("https://")));
                let origin = origin.context("the extension named no page")?.to_owned();
                let (active_id, title) = {
                    let active = self.active.lock();
                    let active = active.as_ref().context("Chrome is off")?;
                    (active.id, active.title.clone())
                };
                write_line(&mut write, &json!({"event":"ready","chat":title})).await?;
                {
                    let mut guard = self.active.lock();
                    let active = guard.as_mut().filter(|a| a.id == active_id).context("Chrome was turned off")?;
                    // What the user shared last counts.
                    if let Some(old) = active.share.take() {
                        old.task.abort();
                    }
                    let id = self.next_id();
                    let (jobs, inbox) = mpsc::channel(1);
                    let task = tokio::spawn(share(self.clone(), id, read, write, inbox)).abort_handle();
                    active.share = Some(Share { id, jobs, task });
                    active.status = Status { phase: Phase::Shared, origin: Some(origin), notice: None, ..active.status.clone() };
                }
                self.announce();
                Ok(())
            }
        }
    }
    async fn relay(&self, active_id: u64, request: Value) -> Value {
        let jobs = {
            let active = self.active.lock();
            let active = active.as_ref().filter(|a| a.id == active_id);
            active.and_then(|a| a.share.as_ref()).map(|share| share.jobs.clone())
        };
        let Some(jobs) = jobs else { return failure(NO_TAB) };
        let (reply, answer) = oneshot::channel();
        if jobs.send(Job { request, reply }).await.is_err() {
            return failure(NO_TAB);
        }
        answer.await.unwrap_or_else(|_| failure(ENDED))
    }
    fn set_phase(&self, share: u64, phase: Phase) {
        {
            let mut active = self.active.lock();
            let Some(active) = active.as_mut().filter(|a| a.share.as_ref().is_some_and(|s| s.id == share)) else { return };
            active.status.phase = phase;
        }
        self.announce();
    }
    fn share_ended(&self, share: u64, notice: &str) {
        {
            let mut active = self.active.lock();
            let Some(active) = active.as_mut().filter(|a| a.share.as_ref().is_some_and(|s| s.id == share)) else { return };
            active.share = None;
            active.status = Status { phase: Phase::Waiting, origin: None, notice: Some(notice.into()), ..active.status.clone() };
        }
        self.announce();
    }
}

/// A version as Chrome allows it in a manifest: one to four numbers up to 65535,
/// without leading zeros. Missing ones count as 0.
fn parse_version(text: &str) -> Option<[u16; 4]> {
    let mut version = [0; 4];
    for (index, part) in text.split('.').enumerate() {
        let plain = part.bytes().all(|b| b.is_ascii_digit()) && (part == "0" || !part.starts_with('0'));
        *version.get_mut(index)? = part.parse().ok().filter(|_| plain)?;
    }
    Some(version)
}
/// Whether the extension says it is new enough. This is about compatibility only: it
/// proves nothing about who made the extension. Versions before 1.0.1 don't say theirs.
pub(super) fn compatible(version: &Value) -> bool {
    version.as_str().and_then(parse_version).is_some_and(|version| Some(version) >= parse_version(MIN_EXTENSION_VERSION))
}

/// The origins of [`EXTENSION_IDS`], as Chrome writes them in its host manifest and
/// passes them to the host.
pub(super) fn extension_origins() -> Vec<String> {
    EXTENSION_IDS.iter().map(|id| format!("chrome-extension://{id}/")).collect()
}

/// Writes our host into Chrome's own folder, so Chrome starts it only for the ids in
/// [`EXTENSION_IDS`]. Touches no Chrome profile.
fn register_host(app: &App) -> Result<()> {
    let Some(folder) = &app.hosts else { return Ok(()) };
    ensure!(
        folder.parent().is_some_and(Path::is_dir),
        "Google Chrome isn't set up on this Mac. Install it, open it once, then try again."
    );
    let origins = extension_origins();
    let manifest = json!({"name":HOST,"description":"Suneiro: use one shared Chrome tab in a chat","path":app.executable,"type":"stdio","allowed_origins":origins});
    let text = serde_json::to_string_pretty(&manifest)?;
    let path = folder.join(format!("{HOST}.json"));
    if std::fs::read_to_string(&path).is_ok_and(|old| old == text) {
        return Ok(());
    }
    std::fs::create_dir_all(folder)?;
    let draft = folder.join(format!(".{HOST}.{}", std::process::id()));
    std::fs::write(&draft, text)?;
    std::fs::rename(&draft, &path).context("could not connect Suneiro to Chrome")
}

fn listen(app: &App) -> Result<(UnixListener, PathBuf, std::fs::File)> {
    let socket = socket_path(app.runtime.as_deref(), &app.executable)?;
    private_dir(socket.parent().context("runtime directory missing")?)?;
    let lock = exclusive(&socket.with_extension("lock"), "Another running Suneiro is using Chrome. Turn it off there first.")?;
    // Holding the lock, any socket left here is stale; never touch foreign files.
    match std::fs::symlink_metadata(&socket) {
        Ok(found) => {
            ensure!(found.file_type().is_socket(), "refusing to replace {}", socket.display());
            std::fs::remove_file(&socket)?;
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    let listener = UnixListener::bind(&socket).with_context(|| format!("cannot bind {}", socket.display()))?;
    std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600))?;
    Ok((listener, socket, lock))
}
async fn accept(chrome: Weak<Chrome>, listener: UnixListener) {
    let slots = Arc::new(tokio::sync::Semaphore::new(8));
    while let Ok((stream, _)) = listener.accept().await {
        let Some(chrome) = chrome.upgrade() else { return };
        let Ok(slot) = slots.clone().try_acquire_owned() else { continue };
        tokio::spawn(async move {
            let _slot = slot;
            if let Err(error) = chrome.welcome(stream).await {
                log::warn!("Chrome connection refused: {error:#}");
            }
        });
    }
}

/// One agent process. Its requests go to whatever tab is shared right now.
async fn agent(chrome: Arc<Chrome>, active: u64, mut read: BufReader<OwnedReadHalf>, mut write: OwnedWriteHalf) {
    let serve = async {
        write_line(&mut write, &json!({"result":{}})).await?;
        let mut buf = Vec::new();
        while let Some(frame) = next_frame(&mut read, &mut buf).await? {
            let request: Value = serde_json::from_slice(&frame)?;
            if request["method"] == "cancel" {
                continue; // It crossed the answer.
            }
            // Dropping the relay ends the share, and with it a waiting approval.
            let reply = tokio::select! {
                reply = chrome.relay(active, request) => reply,
                next = next_frame(&mut read, &mut buf) => match next? {
                    Some(next) if serde_json::from_slice::<Value>(&next)?["method"] == "cancel" => failure("Cancelled. Observe before you assume anything happened."),
                    _ => bail!("the agent left or sent two requests at once"),
                }
            };
            write_line(&mut write, &reply).await?;
        }
        Ok(())
    };
    if let Err(error) = serve.await {
        log::warn!("Chrome tools: {error:#}");
    }
    // The next message starts the agent again with a new token.
    let mut guard = chrome.active.lock();
    if let Some(active) = guard.as_mut().filter(|a| a.id == active && a.token.is_none()) {
        active.status.ready = false;
    }
}

/// One shared tab, one request at a time.
async fn share(chrome: Arc<Chrome>, id: u64, mut read: BufReader<OwnedReadHalf>, mut write: OwnedWriteHalf, mut jobs: mpsc::Receiver<Job>) {
    let mut buf = Vec::new();
    let notice = loop {
        let Job { request, mut reply } = tokio::select! {
            job = jobs.recv() => match job { Some(job) => job, None => return },
            _ = next_frame(&mut read, &mut buf) => break "Sharing ended in Chrome.",
        };
        let acts = request["method"] == "act";
        if acts {
            chrome.set_phase(id, Phase::Approval);
        }
        let exchange = async {
            tokio::time::timeout(WRITE_TIMEOUT, write_line(&mut write, &request)).await??;
            let frame = next_frame(&mut read, &mut buf).await?.context("closed")?;
            Ok::<Value, anyhow::Error>(serde_json::from_slice(&frame)?)
        };
        let answer = tokio::select! {
            answer = tokio::time::timeout(SHARE_DEADLINE, exchange) => answer,
            _ = reply.closed() => break "The agent stopped waiting for an action, so sharing ended.",
        };
        if acts {
            chrome.set_phase(id, Phase::Shared);
        }
        let (answer, open) = match answer {
            Ok(Ok(value)) => match super::reply(value) {
                Reply::Result(result) => (json!({"result":result}), request["method"] != "stop"),
                Reply::Recoverable(error) => (failure(&error), true),
                Reply::Fatal(error) => (failure(&format!("{error}. Sharing ended; the user has to share a tab again.")), false),
            },
            Ok(Err(_)) => (failure(ENDED), false),
            Err(_) => (failure("Chrome did not answer in time, so sharing ended. The outcome is unknown: do not repeat the action."), false),
        };
        let _ = reply.send(answer);
        if !open {
            break "Sharing ended in Chrome.";
        }
    };
    chrome.share_ended(id, notice);
}

impl Core {
    /// Host opt-in, like `set_delegation_executable`: this executable must hand
    /// `computer_use::cli_args` to `computer_use::run_cli` before starting its UI.
    /// `hosts` is Chrome's native-messaging folder (`chrome_hosts_folder`).
    pub fn set_chrome_executable(&self, executable: &Path, hosts: Option<PathBuf>) -> Result<()> {
        let executable = executable.canonicalize()?;
        ensure!(executable.is_file(), "Chrome host executable must be a file");
        *self.chrome.app.lock() = Some(App { executable, hosts, runtime: runtime_dir() });
        Ok(())
    }
    /// Whether to offer Chrome at all.
    pub fn chrome_available(&self) -> bool {
        cfg!(target_os = "macos") && (cfg!(debug_assertions) || EXTENSION_URL.is_some()) && self.chrome.app.lock().is_some()
    }
    pub fn chrome_info(&self) -> Info {
        Info { available: self.chrome_available(), extension_url: EXTENSION_URL, status: self.chrome.status() }
    }
    /// The user's switch in one chat. One chat at a time; off after a restart.
    pub fn set_chrome(&self, session_id: &str, on: bool) -> Result<()> {
        if !on {
            self.chrome.turn_off(Some(session_id));
            return Ok(());
        }
        let session = self.store.session(session_id)?;
        ensure!(!crate::root::is_root(session_id), "Root can't use Chrome");
        ensure!(!self.agents.is_reviewer(session_id), "this restricted chat can't use Chrome");
        ensure!(!self.store.workspace(&session.workspace_id)?.is_cloud(), "Cloud chats can't use Chrome yet");
        ensure!(self.chrome_available(), "Chrome is not available in this version");
        let title = if session.title.is_empty() { "New chat" } else { &session.title };
        self.chrome.turn_on(session_id, title)?;
        self.agents.note_session(session_id, "The user turned on Chrome for this chat in Suneiro. The tab they share can only be reached with the suneiro_computer_* tools: start with suneiro_computer_observe. Other browser or computer tools you may have reach different windows, which the user did not share here: do not use them for this. The user approves every action in Chrome. If no tab is shared, ask for it.")
    }
}
/// Chrome's per-user folder for native-messaging hosts.
pub fn chrome_hosts_folder() -> Option<PathBuf> {
    cfg!(target_os = "macos").then(|| Some(dirs::home_dir()?.join("Library/Application Support/Google/Chrome/NativeMessagingHosts"))).flatten()
}
