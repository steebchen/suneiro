//! Minimal Agent Client Protocol client: newline-delimited JSON-RPC 2.0 over
//! the agent process's stdio.

use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use anyhow::{anyhow, Context, Result};
use parking_lot::Mutex;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::ChildStdin;
use tokio::sync::{mpsc, oneshot};

use crate::env::tokio_command;
use crate::hidden::Hidden;

pub const PROTOCOL_VERSION: u64 = 1;

#[derive(Debug)]
pub enum Incoming {
    Notification {
        method: String,
        params: Value,
    },
    Request {
        id: Value,
        method: String,
        params: Value,
    },
    /// Injected by the client (not the agent) to mark a position in the stream.
    Marker(&'static str),
    Barrier(oneshot::Sender<()>),
    Closed {
        stderr_tail: String,
    },
}

/// An error the agent answered with, as opposed to a lost or slow process.
#[derive(Debug)]
pub struct AgentError {
    message: String,
    /// The agent's own category, such as `rate_limit`, when it reports one.
    pub kind: Option<String>,
}

impl std::fmt::Display for AgentError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for AgentError {}

type Pending = Mutex<HashMap<u64, oneshot::Sender<Result<Value>>>>;

const CONTROL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);
const STARTUP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);
const WRITE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
const STDERR_SHOWN: usize = 4000;

/// The end of a text, at most so many bytes.
fn last(text: &str, bytes: usize) -> &str {
    let from = text.len().saturating_sub(bytes);
    &text[(from..=text.len()).find(|i| text.is_char_boundary(*i)).unwrap_or(from)..]
}

/// Ends the process group that `pid` leads. Without the `--`, procps on Linux takes `-123` for an option and ends group 1,
/// which means every process it can reach.
#[cfg(unix)]
fn kill_group(pid: u32) -> std::process::Command {
    let mut kill = crate::env::std_command("kill");
    kill.args(["-KILL", "--", &format!("-{pid}")]);
    kill
}

/// A process with its group, which tells it from a later one with the same number.
#[cfg(unix)]
type Process = (u32, u32);

/// The processes that are left of these, or all that `root` started and itself. Agents start their commands in groups of
/// their own, which the end of the agent's group doesn't reach. One that was detached for good has no parent here any more, and
/// goes on, as the user may want it to.
#[cfg(unix)]
fn processes(root: Option<u32>, known: &[Process]) -> Vec<Process> {
    let listed = crate::env::std_command("ps").args(["-axo", "pid=,ppid=,pgid=,stat="]).stderr(Stdio::null()).output();
    let listed = listed.map(|out| String::from_utf8_lossy(&out.stdout).into_owned()).unwrap_or_default();
    let all: Vec<(u32, u32, u32)> = listed
        .lines()
        .filter_map(|line| {
            let mut words = line.split_whitespace();
            let mut number = || words.next()?.parse().ok();
            let (pid, parent, group) = (number()?, number()?, number()?);
            // Ended, and only not collected yet.
            (!words.next()?.starts_with('Z')).then_some((pid, parent, group))
        })
        .collect();
    let Some(root) = root else { return all.iter().map(|p| (p.0, p.2)).filter(|p| known.contains(p)).collect() };
    let mut found: Vec<Process> = all.iter().filter(|p| p.0 == root).map(|p| (p.0, p.2)).collect();
    let mut next = 0;
    while let Some((parent, _)) = found.get(next).copied() {
        next += 1;
        found.extend(all.iter().filter(|p| p.1 == parent && p.0 != parent).map(|p| (p.0, p.2)));
    }
    found
}

#[cfg(unix)]
fn signal(name: &str, processes: &[Process]) {
    if !processes.is_empty() {
        let pids = processes.iter().map(|p| p.0.to_string());
        let _ = crate::env::std_command("kill").arg(name).arg("--").args(pids).stdout(Stdio::null()).stderr(Stdio::null()).status();
    }
}

/// Ends an agent with its commands, and returns once they are gone: first it may save what it has.
#[cfg(unix)]
fn end_all(root: u32) {
    let mut left = processes(Some(root), &[]);
    for (name, looks) in [("-TERM", 60), ("-KILL", 40)] {
        signal(name, &left);
        for _ in 0..looks {
            left = processes(None, &left);
            if left.is_empty() {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
    }
    log::warn!("{} processes of an agent didn't end", left.len());
}

struct Transport {
    pending: Pending,
    alive: AtomicBool,
    error: Mutex<String>,
    /// As the agent wrote it: only `fail` lets it out.
    stderr: Mutex<String>,
    hidden: Mutex<Hidden>,
    incoming: mpsc::UnboundedSender<Incoming>,
    closed: tokio::sync::watch::Sender<bool>,
    #[cfg(unix)]
    pid: Option<u32>,
}

impl Transport {
    fn fail(&self, reason: impl Into<String>) {
        let mut pending = self.pending.lock();
        if !self.alive.swap(false, Ordering::SeqCst) {
            return;
        }
        let hidden = self.hidden.lock();
        let tail = last(&hidden.clean(&self.stderr.lock()), STDERR_SHOWN).to_string();
        let reason = hidden.clean(&reason.into());
        drop(hidden);
        let reason = if tail.is_empty() {
            reason
        } else {
            format!("{reason}\nAgent stderr:\n{tail}")
        };
        *self.error.lock() = reason.clone();
        for (_, waiter) in pending.drain() {
            let _ = waiter.send(Err(anyhow!(reason.clone())));
        }
        self.closed.send_replace(true);
        #[cfg(unix)]
        if let Some(pid) = self.pid {
            let _ = kill_group(pid)
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
        let _ = self.incoming.send(Incoming::Closed {
            stderr_tail: reason,
        });
    }

    fn error(&self) -> anyhow::Error {
        anyhow!(self.error.lock().clone())
    }
}

struct PendingRequest<'a> {
    id: u64,
    transport: &'a Transport,
}

impl Drop for PendingRequest<'_> {
    fn drop(&mut self) {
        self.transport.pending.lock().remove(&self.id);
    }
}

// A canceled write may have sent only part of a JSON frame. Never reuse that stream.
struct Writing<'a> {
    transport: &'a Transport,
    complete: bool,
}

impl Drop for Writing<'_> {
    fn drop(&mut self) {
        if !self.complete {
            self.transport
                .fail("ACP write interrupted; reconnect before sending another message");
        }
    }
}

pub struct AcpConnection {
    stdin: tokio::sync::Mutex<ChildStdin>,
    transport: Arc<Transport>,
    next_id: AtomicU64,
    killed: AtomicBool,
}

impl AcpConnection {
    pub fn spawn(program: &str, args: &[String], cwd: &Path) -> Result<(Arc<Self>, mpsc::UnboundedReceiver<Incoming>)> {
        Self::spawn_as(program, args, cwd, &Default::default())
    }

    /// Start the agent with one of the user's accounts.
    pub fn spawn_as(
        program: &str,
        args: &[String],
        cwd: &Path,
        account: &crate::accounts::AccountEnv,
    ) -> Result<(Arc<Self>, mpsc::UnboundedReceiver<Incoming>)> {
        let mut cmd = tokio_command(program);
        account.apply(&mut cmd);
        cmd.envs(crate::opencode::web_search_env(program, crate::env::login_env()));
        cmd.args(args)
            .current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(unix)]
        cmd.process_group(0);
        let mut child = cmd.spawn().with_context(|| format!("failed to start `{program}`; check that it is installed and available on your login-shell PATH"))?;
        let stdin = child.stdin.take().expect("piped stdin");
        let stdout = child.stdout.take().expect("piped stdout");
        let mut stderr = child.stderr.take().expect("piped stderr");
        let (tx, rx) = mpsc::unbounded_channel();
        let (closed, _) = tokio::sync::watch::channel(false);
        let transport = Arc::new(Transport {
            pending: Mutex::default(),
            alive: AtomicBool::new(true),
            error: Mutex::new("agent connection closed".into()),
            stderr: Mutex::default(),
            hidden: Mutex::default(),
            incoming: tx,
            closed,
            #[cfg(unix)]
            pid: child.id(),
        });
        let stderr_task = {
            let transport = transport.clone();
            let mut closed = transport.closed.subscribe();
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                loop {
                    let result = tokio::select! {
                        biased;
                        _ = closed.changed() => break,
                        result = stderr.read(&mut buf) => result,
                    };
                    let Ok(n) = result else { break };
                    if n == 0 {
                        break;
                    }
                    let mut tail = transport.stderr.lock();
                    tail.push_str(&String::from_utf8_lossy(&buf[..n]));
                    // More than is shown: a secret that this cuts is never in the shown part.
                    let cut = tail.len() - last(&tail, 2 * STDERR_SHOWN).len();
                    tail.drain(..cut);
                }
            })
        };
        {
            let transport = transport.clone();
            let mut closed = transport.closed.subscribe();
            tokio::spawn(async move {
                // Read bounded frames incrementally; a peer need not finish a line to exceed the limit.
                let mut stdout = BufReader::new(stdout);
                let mut frame = Vec::new();
                let reason = loop {
                    let chunk = tokio::select! {
                        biased;
                        _ = closed.changed() => return,
                        result = stdout.fill_buf() => match result {
                            Ok(chunk) => chunk,
                            Err(e) => break format!("ACP stdout read failed: {e}"),
                        },
                    };
                    if chunk.is_empty() {
                        break if frame.is_empty() {
                            "Agent closed ACP stdout".into()
                        } else {
                            "Agent closed ACP stdout mid-frame (partial JSON output)".into()
                        };
                    }
                    let n = chunk
                        .iter()
                        .position(|b| *b == b'\n')
                        .map(|i| i + 1)
                        .unwrap_or(chunk.len());
                    let complete = chunk[n - 1] == b'\n';
                    if frame.len() + n > MAX_FRAME_BYTES {
                        break format!("ACP frame exceeds {MAX_FRAME_BYTES} bytes; check the agent's stdout protocol");
                    }
                    frame.extend_from_slice(&chunk[..n]);
                    stdout.consume(n);
                    if !complete {
                        continue;
                    }
                    if !frame.iter().all(u8::is_ascii_whitespace) {
                        let mut msg = match serde_json::from_slice::<Value>(&frame) {
                            Ok(msg) => msg,
                            Err(e) => break format!("Invalid ACP JSON from agent stdout: {e}; stdout must contain only newline-delimited JSON-RPC"),
                        };
                        transport.hidden.lock().clean_message(&mut msg);
                        if let Err(e) = dispatch(msg, &transport.pending, &transport.incoming) {
                            break format!("Invalid ACP message: {e}");
                        }
                    }
                    frame.clear();
                };
                // Give stderr's final diagnostic a bounded opportunity to arrive.
                let _ =
                    tokio::time::timeout(std::time::Duration::from_millis(100), stderr_task).await;
                transport.fail(reason);
            });
        }
        {
            let transport = transport.clone();
            let mut closed = transport.closed.subscribe();
            tokio::spawn(async move {
                tokio::select! {
                    biased;
                    _ = closed.changed() => {},
                    result = child.wait() => {
                        // stdout may be inherited by a descendant, so EOF alone is not a process monitor.
                        tokio::task::yield_now().await;
                        let reason = match result {
                            Ok(status) => format!("Agent process exited ({status})"),
                            Err(e) => format!("Could not wait for agent process: {e}"),
                        };
                        transport.fail(reason);
                    }
                }
                // Always reap the direct child, including explicit kill and protocol failure.
                let _ = child.kill().await;
                let _ = child.wait().await;
            });
        }
        Ok((
            Arc::new(Self {
                stdin: tokio::sync::Mutex::new(stdin),
                transport,
                next_id: AtomicU64::new(1),
                killed: AtomicBool::new(false),
            }),
            rx,
        ))
    }

    pub fn is_alive(&self) -> bool {
        self.transport.alive.load(Ordering::SeqCst)
    }

    async fn write(&self, msg: Value) -> Result<()> {
        let mut line = serde_json::to_vec(&msg)?;
        line.push(b'\n');
        let result = tokio::time::timeout(WRITE_TIMEOUT, async {
            let mut stdin = self.stdin.lock().await;
            if !self.is_alive() {
                return Err(self.transport.error());
            }
            let mut writing = Writing {
                transport: &self.transport,
                complete: false,
            };
            stdin.write_all(&line).await.context("writing ACP frame")?;
            stdin.flush().await.context("flushing ACP frame")?;
            writing.complete = true;
            Ok(())
        })
        .await;
        match result {
            Ok(Ok(())) => Ok(()),
            Ok(Err(e)) => {
                self.transport.fail(format!("ACP write failed: {e:#}"));
                Err(e)
            }
            Err(_) => {
                self.transport
                    .fail("ACP write timed out after 10s; agent is not reading stdin");
                Err(self.transport.error())
            }
        }
    }

    pub async fn request(&self, method: &str, params: Value) -> Result<Value> {
        let timeout = match method {
            "session/prompt" => None,
            "initialize" | "session/new" | "session/load" | "session/resume" => {
                Some(STARTUP_TIMEOUT)
            }
            _ => Some(CONTROL_TIMEOUT),
        };
        self.request_with_timeout(method, params, timeout).await
    }

    /// Prompts have no duration limit. Custom bounds are useful for discovery and fault tests.
    pub async fn request_with_timeout(
        &self,
        method: &str,
        params: Value,
        timeout: Option<std::time::Duration>,
    ) -> Result<Value> {
        self.request_then(method, params, timeout, || ()).await
    }

    /// `written` runs once the request is on the agent's stdin: what is written after that can't overtake it.
    pub async fn request_then(
        &self,
        method: &str,
        params: Value,
        timeout: Option<std::time::Duration>,
        written: impl FnOnce() + Send,
    ) -> Result<Value> {
        if let Some(servers) = params.get("mcpServers") {
            *self.transport.hidden.lock() = Hidden::of(servers);
        }
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        {
            let mut pending = self.transport.pending.lock();
            if !self.is_alive() {
                return Err(self.transport.error());
            }
            pending.insert(id, tx);
        }
        let _pending = PendingRequest {
            id,
            transport: &self.transport,
        };
        let request = async {
            self.write(json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}))
                .await?;
            written();
            rx.await.map_err(|_| self.transport.error())?
        };
        let result = match timeout {
            Some(timeout) => match tokio::time::timeout(timeout, request).await {
                Ok(result) => result,
                Err(_) => {
                    self.transport.fail(format!("ACP `{method}` timed out after {:.1}s; check the agent login and restart the session. The request was not replayed", timeout.as_secs_f64()));
                    Err(self.transport.error())
                }
            },
            None => request.await,
        };
        result.with_context(|| format!("ACP `{method}` failed"))
    }

    pub async fn notify(&self, method: &str, params: Value) -> Result<()> {
        self.write(json!({"jsonrpc": "2.0", "method": method, "params": params}))
            .await
    }

    pub async fn respond(&self, id: Value, result: Value) -> Result<()> {
        self.write(json!({"jsonrpc": "2.0", "id": id, "result": result}))
            .await
    }

    pub async fn respond_error(&self, id: Value, code: i64, message: &str) -> Result<()> {
        self.write(json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}}))
            .await
    }

    pub fn mark(&self, marker: &'static str) {
        let _ = self.transport.incoming.send(Incoming::Marker(marker));
    }

    /// Wait until the consumer has applied all preceding notifications.
    pub async fn drain(&self) -> Result<()> {
        let (tx, rx) = oneshot::channel();
        self.transport
            .incoming
            .send(Incoming::Barrier(tx))
            .map_err(|_| anyhow!("ACP event consumer closed"))?;
        tokio::time::timeout(WRITE_TIMEOUT, rx)
            .await
            .context("ACP event drain timed out")?
            .context("ACP event consumer closed before drain")
    }

    /// The app ended the agent, which didn't exit by itself.
    pub fn was_killed(&self) -> bool {
        self.killed.load(Ordering::SeqCst)
    }

    /// For another agent that takes its place: returns once nothing of it works in the folder any more.
    pub async fn end(&self) {
        #[cfg(unix)]
        if let Some(pid) = self.transport.pid.filter(|_| self.is_alive()) {
            self.killed.store(true, Ordering::SeqCst);
            let _ = tokio::task::spawn_blocking(move || end_all(pid)).await;
        }
        self.kill();
    }

    pub fn kill(&self) {
        if self.is_alive() {
            self.killed.store(true, Ordering::SeqCst);
        }
        self.transport
            .fail("Agent connection stopped; no pending request was replayed");
    }
}

impl Drop for AcpConnection {
    fn drop(&mut self) {
        self.kill();
    }
}

fn safe_error_details(data: &Value) -> Value {
    fn summary(data: &Value, depth: u8) -> Value {
        let mut out = serde_json::Map::new();
        if depth == 0 {
            return Value::Object(out);
        }
        for key in ["code", "type", "name", "status", "statusCode", "retryable"] {
            if let Some(value) = data.get(key) {
                let safe = match value {
                    Value::Number(_) | Value::Bool(_) => true,
                    Value::String(s) => {
                        s.len() <= 80
                            && !s.is_empty()
                            && s.bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
                            && !s.starts_with("sk-")
                            && !s.starts_with("sk_")
                            && !s.starts_with("eyJ")
                    }
                    _ => false,
                };
                out.insert(
                    key.into(),
                    if safe {
                        value.clone()
                    } else {
                        json!("[redacted]")
                    },
                );
            }
        }
        for key in ["error", "cause"] {
            if let Some(value) = data.get(key) {
                let nested = summary(value, depth - 1);
                if nested != json!({}) {
                    out.insert(key.into(), nested);
                }
            }
        }
        Value::Object(out)
    }
    // Provider bodies may echo keys, prompts or HTTP headers. Never print arbitrary data.
    summary(data, 4)
}

fn dispatch(msg: Value, pending: &Pending, tx: &mpsc::UnboundedSender<Incoming>) -> Result<()> {
    if msg.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return Err(anyhow!("expected JSON-RPC 2.0 object"));
    }
    if msg.get("method").is_some_and(|method| !method.is_string()) {
        return Err(anyhow!("JSON-RPC method must be a string"));
    }
    let method = msg.get("method").and_then(Value::as_str);
    let id = msg.get("id").filter(|v| !v.is_null());
    if let Some(id) = id {
        if !id.is_string() && !id.is_number() {
            return Err(anyhow!("invalid JSON-RPC id"));
        }
    }
    match (method, id) {
        (Some(method), id) => {
            let params = msg.get("params").cloned().unwrap_or(Value::Null);
            let incoming = match id {
                Some(id) => Incoming::Request {
                    id: id.clone(),
                    method: method.into(),
                    params,
                },
                None => Incoming::Notification {
                    method: method.into(),
                    params,
                },
            };
            let _ = tx.send(incoming);
        }
        (None, Some(id)) => {
            if msg.get("result").is_some() == msg.get("error").is_some() {
                return Err(anyhow!(
                    "response must contain exactly one of result or error"
                ));
            }
            let result = match msg.get("error") {
                Some(err) => {
                    let message = err
                        .get("message")
                        .and_then(Value::as_str)
                        .ok_or_else(|| anyhow!("invalid JSON-RPC error message"))?;
                    let code = err
                        .get("code")
                        .and_then(Value::as_i64)
                        .ok_or_else(|| anyhow!("invalid JSON-RPC error code"))?;
                    let details = err
                        .get("data")
                        .map(safe_error_details)
                        .filter(|data| data != &json!({}));
                    let message = match details {
                        Some(details) => format!("agent error {code}: {message}; details: {details}"),
                        None => format!("agent error {code}: {message}"),
                    };
                    let kind = err.pointer("/data/errorKind").and_then(Value::as_str).map(str::to_string);
                    Err(AgentError { message, kind }.into())
                }
                None => Ok(msg["result"].clone()),
            };
            // Late responses to canceled requests are valid but have no waiter.
            if let Some(id) = id.as_u64() {
                if let Some(waiter) = pending.lock().remove(&id) {
                    let _ = waiter.send(result);
                }
            }
        }
        (None, None) => return Err(anyhow!("message has neither method nor response id")),
    }
    Ok(())
}

#[cfg(all(test, unix))]
mod group_tests {
    use super::kill_group;
    use std::io::{BufRead, BufReader, Read};
    use std::os::unix::process::CommandExt;
    use std::process::{Child, Command, Stdio};
    use std::time::Duration;

    fn args(pid: u32) -> Vec<String> {
        let kill = kill_group(pid);
        assert_eq!(kill.get_program(), "kill");
        kill.get_args()
            .map(|a| a.to_str().unwrap().to_owned())
            .collect()
    }
    /// Its own process group, so only a `kill` that goes too far ends it.
    fn start(script: &str) -> Child {
        let mut sh = Command::new("sh");
        sh.args(["-c", script])
            .stdout(Stdio::piped())
            .process_group(0);
        sh.spawn().unwrap()
    }

    #[test]
    fn the_group_is_never_an_option() {
        for pid in [12345, 7] {
            assert_eq!(args(pid), ["-KILL", "--", &format!("-{pid}")]);
        }
    }

    /// Kills for real. If it goes wrong it must reach nothing but its own processes, so on Linux it runs once more as the
    /// first process of its own process space. Where that isn't possible, wrong arguments end the test before the kill.
    #[test]
    fn a_group_ends_and_another_process_stays() {
        let own_space = std::process::id() == 1;
        if !own_space {
            let unshare = || {
                let mut c = Command::new("unshare");
                c.args(["--user", "--map-root-user", "--pid", "--fork"]);
                c
            };
            let possible = cfg!(target_os = "linux")
                && unshare()
                    .arg("true")
                    .output()
                    .is_ok_and(|o| o.status.success());
            if possible {
                let test = std::thread::current().name().unwrap().to_owned();
                let run = unshare()
                    .arg(std::env::current_exe().unwrap())
                    .args(["--exact", &test])
                    .output()
                    .unwrap();
                let out = String::from_utf8_lossy(&run.stdout);
                assert!(run.status.success() && out.contains("1 passed"), "{out}");
                return;
            }
        }
        let mut bystander = start("exec sleep 60");
        if own_space {
            // The first digit is what a wrong reading takes, and 1 is the one that ends everything.
            loop {
                let mut last = start("exit");
                last.wait().unwrap();
                if (last.id() + 1).to_string().starts_with('1') {
                    break;
                }
            }
        }
        let mut group = start("sleep 60 & echo ready; wait");
        let mut out = BufReader::new(group.stdout.take().unwrap());
        out.read_line(&mut String::new()).unwrap();
        if own_space {
            assert!(group.id().to_string().starts_with('1'), "{}", group.id());
        } else {
            let safe = ["-KILL", "--", &format!("-{}", group.id())];
            assert_eq!(args(group.id()), safe, "not run: it could end anything");
        }
        let killed = kill_group(group.id()).status().unwrap();
        // The output ends with the last process of the group, not with the first.
        let (done, ended) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = out.read_to_end(&mut vec![]);
            let _ = done.send(());
        });
        let ended = ended.recv_timeout(Duration::from_secs(10));
        std::thread::sleep(Duration::from_millis(200));
        let stays = bystander.try_wait().unwrap().is_none();
        let _ = (bystander.kill(), bystander.wait());
        let _ = (group.kill(), group.wait());
        assert!(stays, "another process was ended, too");
        assert!(ended.is_ok(), "the group is still there");
        assert!(killed.success());
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn spawn(script: &str) -> Arc<AcpConnection> {
        AcpConnection::spawn(
            "node",
            &["-e".into(), script.into()],
            Path::new(env!("CARGO_MANIFEST_DIR")),
        )
        .unwrap()
        .0
    }

    #[tokio::test]
    async fn dropping_request_future_removes_pending_entry() {
        let conn = spawn("process.stdin.resume(); setInterval(()=>{},1000)");
        let task = {
            let conn = conn.clone();
            tokio::spawn(async move { conn.request("session/prompt", json!({})).await })
        };
        tokio::time::timeout(Duration::from_secs(2), async {
            while conn.transport.pending.lock().is_empty() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        task.abort();
        let _ = task.await;
        assert!(conn.transport.pending.lock().is_empty());
        conn.kill();
    }

    #[tokio::test]
    async fn timeout_and_disconnect_remove_pending_entries() {
        let conn = spawn("process.stdin.resume(); setInterval(()=>{},1000)");
        assert!(conn
            .request_with_timeout("initialize", json!({}), Some(Duration::from_millis(100)))
            .await
            .is_err());
        assert!(conn.transport.pending.lock().is_empty());
        assert!(!conn.is_alive());
        assert!(conn.request("session/prompt", json!({})).await.is_err());
        assert!(conn.transport.pending.lock().is_empty());
    }

    #[tokio::test]
    async fn canceling_partial_write_closes_corrupted_stream() {
        let conn = spawn("process.stdin.pause(); setInterval(()=>{},1000)");
        let mut request = Box::pin(conn.request(
            "session/prompt",
            json!({"text": "x".repeat(8 * 1024 * 1024)}),
        ));
        tokio::select! {
            result = &mut request => panic!("write unexpectedly completed: {result:?}"),
            _ = tokio::time::sleep(Duration::from_millis(300)) => {},
        }
        drop(request);
        assert!(!conn.is_alive());
        assert!(conn.transport.pending.lock().is_empty());
    }
}
