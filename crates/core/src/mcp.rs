//! MCP servers that Suneiro itself keeps, for every local task whatever its agent,
//! and a read-only look at the ones the agents have in their own files (docs/MCP.md).
//! The address (URL or command line) and all values are secret: they go to the OS
//! credential store and come back only for an agent's start.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};

use anyhow::{bail, ensure, Context, Result};
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::cloud::TokenVault;
use crate::store::Store;

const KEY: &str = "mcp_servers";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    /// Remote, over Streamable HTTP.
    Http,
    /// A program on this machine.
    Command,
}

/// What the user sees. Contains no secret.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Server {
    pub id: String,
    pub name: String,
    pub kind: Kind,
    /// The URL's scheme and host, or the program.
    pub target: String,
    /// Names of the headers, or of the environment variables.
    pub values: Vec<String>,
    pub enabled: bool,
}

/// What the form sends. No Debug: it holds secrets.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Input {
    pub id: Option<String>,
    pub name: String,
    pub kind: Kind,
    /// A URL or a command line; None keeps the saved one.
    pub address: Option<String>,
    /// All headers or variables; None as a value keeps the saved one.
    pub values: BTreeMap<String, Option<String>>,
}

/// The list as it is stored. The secrets of a server are in an entry of their own, and an
/// edit makes a new one: until the list is written, the server keeps what it had.
#[derive(Default, Serialize, Deserialize)]
struct Saved {
    servers: Vec<SavedServer>,
    /// Entries of the credential store that no server uses, or doesn't yet. They are
    /// written down before they exist and until they are gone, so none is ever lost.
    unused: Vec<String>,
}
#[derive(Clone, Serialize, Deserialize)]
struct SavedServer {
    #[serde(flatten)]
    server: Server,
    entry: String,
}

#[derive(Serialize, Deserialize)]
struct Secret {
    address: String,
    values: BTreeMap<String, String>,
}

struct Keychain;
impl Keychain {
    fn entry(key: &str) -> Result<keyring::Entry> {
        Ok(keyring::Entry::new(&crate::storage::keychain_service("mcp"), key)?)
    }
}
impl TokenVault for Keychain {
    fn load(&self, key: &str) -> Result<Option<String>> {
        match Self::entry(key)?.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => bail!("the keychain is not available; unlock it and try again"),
        }
    }
    fn save(&self, key: &str, secret: &str) -> Result<()> {
        Self::entry(key)?.set_password(secret).map_err(|_| anyhow::anyhow!("could not save the MCP server in the keychain"))
    }
    fn remove(&self, key: &str) -> Result<()> {
        match Self::entry(key)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => bail!("could not remove the MCP server from the keychain"),
        }
    }
}

pub struct Mcp {
    store: Arc<Store>,
    vault: RwLock<Arc<dyn TokenVault>>,
    /// Held while the list changes.
    gate: Mutex<()>,
    revision: AtomicU64,
}

impl Mcp {
    pub fn new(store: Arc<Store>) -> Self {
        Self { store, vault: RwLock::new(Arc::new(Keychain)), gate: Mutex::default(), revision: AtomicU64::new(0) }
    }

    /// Another place for the secrets (tests).
    pub fn set_vault(&self, vault: Arc<dyn TokenVault>) {
        *self.vault.write() = vault;
    }

    /// Grows with every change, so a chat can tell that its agent has an older list.
    pub(crate) fn revision(&self) -> u64 {
        self.revision.load(Ordering::SeqCst)
    }

    fn saved(&self) -> Result<Saved> {
        Ok(self.store.setting(KEY)?.map(|s| serde_json::from_str(&s)).transpose()?.unwrap_or_default())
    }

    fn write(&self, saved: &Saved) -> Result<()> {
        self.store.set_setting(KEY, &serde_json::to_string(saved)?)
    }

    fn shown(saved: Saved) -> Vec<Server> {
        saved.servers.into_iter().map(|s| s.server).collect()
    }

    pub fn list(&self) -> Result<Vec<Server>> {
        Ok(Self::shown(self.saved()?))
    }

    /// The change is stored. What can't be deleted now is tried again with the next change.
    fn changed(&self, mut saved: Saved) -> Vec<Server> {
        self.revision.fetch_add(1, Ordering::SeqCst);
        self.sweep(&mut saved);
        Self::shown(saved)
    }

    fn sweep(&self, saved: &mut Saved) {
        let before = saved.unused.len();
        let vault = self.vault.read().clone();
        saved.unused.retain(|entry| vault.remove(entry).inspect_err(|e| log::warn!("an unused MCP server entry stays for now: {e:#}")).is_err());
        if saved.unused.len() < before {
            if let Err(e) = self.write(saved) {
                log::warn!("could not forget deleted MCP server entries: {e:#}");
            }
        }
    }

    fn secret(&self, SavedServer { server, entry }: &SavedServer) -> Result<Secret> {
        let vault = self.vault.read().clone();
        let saved = vault.load(entry)?.with_context(|| format!("the saved values of the MCP server {} are gone; enter them again in Settings", server.name))?;
        // Without the parser's message, which could quote the secret.
        serde_json::from_str(&saved).map_err(|_| anyhow::anyhow!("the saved values of the MCP server {} can't be read; enter them again in Settings", server.name))
    }

    pub fn save(&self, input: Input) -> Result<Vec<Server>> {
        let _gate = self.gate.lock();
        let mut stored = self.saved()?;
        let at = input.id.as_ref().map(|id| stored.servers.iter().position(|s| s.server.id == *id).context("this MCP server was removed")).transpose()?;
        let kept = at.map(|i| stored.servers[i].clone());
        let old = kept.as_ref().map(|s| &s.server);
        let name = input.name.trim().to_string();
        check_name(&name)?;
        ensure!(!stored.servers.iter().any(|s| s.server.name.eq_ignore_ascii_case(&name) && Some(&s.server.id) != input.id.as_ref()), "there is already an MCP server named {name}");

        let given = input.address.map(|a| a.trim().to_string()).filter(|a| !a.is_empty());
        let keeps = given.is_none() || input.values.values().any(Option::is_none);
        let saved = match &kept {
            Some(kept) if keeps => {
                ensure!(kept.server.kind == input.kind, "enter the address and all values for another kind of server");
                Some(self.secret(kept)?)
            }
            _ => None,
        };
        let address = given.or_else(|| saved.as_ref().map(|s| s.address.clone())).context("enter the server's address")?;
        let target = target(input.kind, &address)?;
        let mut values = BTreeMap::new();
        for (key, value) in input.values {
            let key = key.trim().to_string();
            check_value_name(input.kind, &key)?;
            let value = match value {
                Some(value) => value,
                None => {
                    ensure!(old.is_some_and(|old| old.target == target), "the address changed: enter the value of {key} again");
                    saved.as_ref().and_then(|s| s.values.get(&key).cloned()).with_context(|| format!("enter a value for {key}"))?
                }
            };
            ensure!(!value.is_empty() && !value.contains(['\r', '\n', '\0']), "the value of {key} must be one line of text");
            ensure!(!values.keys().any(|k: &String| k == &key || input.kind == Kind::Http && k.eq_ignore_ascii_case(&key)), "{key} is there twice");
            values.insert(key, value);
        }
        let server = Server {
            id: old.map(|s| s.id.clone()).unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
            name,
            kind: input.kind,
            target,
            values: values.keys().cloned().collect(),
            enabled: old.is_none_or(|s| s.enabled),
        };
        let entry = uuid::Uuid::new_v4().to_string();
        stored.unused.push(entry.clone());
        self.write(&stored)?;
        let secret = serde_json::to_string(&Secret { address, values })?;
        let result = self.vault.read().save(&entry, &secret).and_then(|()| {
            let mut next = Saved { servers: stored.servers.clone(), unused: stored.unused.iter().filter(|e| **e != entry).cloned().collect() };
            let server = SavedServer { server, entry };
            match at {
                Some(i) => next.unused.push(std::mem::replace(&mut next.servers[i], server).entry),
                None => next.servers.push(server),
            }
            self.write(&next).map(|()| next)
        });
        match result {
            Ok(next) => Ok(self.changed(next)),
            Err(e) => {
                self.sweep(&mut stored);
                Err(e)
            }
        }
    }

    pub fn set_enabled(&self, id: &str, enabled: bool) -> Result<Vec<Server>> {
        let _gate = self.gate.lock();
        let mut saved = self.saved()?;
        saved.servers.iter_mut().find(|s| s.server.id == id).context("this MCP server was removed")?.server.enabled = enabled;
        self.write(&saved)?;
        Ok(self.changed(saved))
    }

    pub fn remove(&self, id: &str) -> Result<Vec<Server>> {
        let _gate = self.gate.lock();
        let mut saved = self.saved()?;
        if let Some(i) = saved.servers.iter().position(|s| s.server.id == id) {
            let entry = saved.servers.remove(i).entry;
            saved.unused.push(entry);
            self.write(&saved)?;
        }
        Ok(self.changed(saved))
    }

    /// The servers that are on, as ACP takes them, and the revision they are from.
    /// Holds secrets: only for the agent's process.
    pub(crate) fn for_agent(&self, http: bool) -> Result<(u64, Vec<Value>)> {
        let _gate = self.gate.lock();
        let mut servers = Vec::new();
        for saved in self.saved()?.servers.iter().filter(|s| s.server.enabled) {
            let server = &saved.server;
            if server.kind == Kind::Http && !http {
                log::warn!("the agent takes no remote MCP servers; {} is left out", server.name);
                continue;
            }
            let secret = self.secret(saved)?;
            let values: Vec<Value> = secret.values.iter().map(|(name, value)| json!({"name": name, "value": value})).collect();
            servers.push(match server.kind {
                Kind::Http => json!({"type": "http", "name": server.name, "url": secret.address, "headers": values}),
                Kind::Command => {
                    let words = shell_words::split(&secret.address).map_err(|_| anyhow::anyhow!("the command of {} has an open quote", server.name))?;
                    json!({"name": server.name, "command": words.first(), "args": &words[1..], "env": values})
                }
            });
        }
        Ok((self.revision(), servers))
    }
}

fn check_name(name: &str) -> Result<()> {
    let plain = name.len() <= 64 && name.starts_with(|c: char| c.is_ascii_alphanumeric()) && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    ensure!(plain, "a name has up to 64 letters, digits, - or _ and starts with a letter or digit");
    ensure!(!name.to_ascii_lowercase().starts_with("suneiro"), "names that start with suneiro are taken by Suneiro's own tools");
    Ok(())
}

fn check_value_name(kind: Kind, key: &str) -> Result<()> {
    let ok = !key.is_empty()
        && match kind {
            Kind::Http => key.chars().all(|c| c.is_ascii_alphanumeric() || "!#$%&'*+-.^_|~".contains(c) || c == '\x60'),
            Kind::Command => !key.starts_with(|c: char| c.is_ascii_digit()) && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'),
        };
    ensure!(ok, "{} is not a valid name for {}", if key.is_empty() { "an empty text" } else { key }, if kind == Kind::Http { "a header" } else { "a variable" });
    Ok(())
}

/// What may be shown of an address. Its messages never repeat it.
fn target(kind: Kind, address: &str) -> Result<String> {
    match kind {
        Kind::Http => {
            let url = reqwest::Url::parse(address).ok().filter(|_| full_url(address)).context("enter a full URL, like https://example.com/mcp")?;
            let host = url.host_str().unwrap_or_default();
            let here = host == "localhost" || host.trim_matches(['[', ']']).parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback());
            ensure!(url.scheme() == "https" || url.scheme() == "http" && here, "the URL must start with https:// (http:// only for this machine)");
            ensure!(url.username().is_empty() && url.password().is_none(), "put the login in a header, not in the URL");
            ensure!(url.fragment().is_none(), "leave out the part from # on: it is never sent to a server");
            Ok(url.origin().ascii_serialization())
        }
        Kind::Command => {
            let words = shell_words::split(address).map_err(|_| anyhow::anyhow!("the command has an open quote"))?;
            let program = words.first().filter(|w| !w.is_empty()).context("enter a command")?;
            ensure!(plain_program(program), "start with the program, then its arguments; variables have their own fields and a URL is for a remote server");
            Ok(program.clone())
        }
    }
}

/// Whether it is written as an address with a host. The parser also takes `https:/a/b` and
/// leaves out line breaks, so what it reads is not always what stands there.
fn full_url(text: &str) -> bool {
    let host = ["https://", "http://", "wss://", "ws://"].iter().find_map(|scheme| text.get(..scheme.len()).filter(|s| s.eq_ignore_ascii_case(scheme)).map(|_| &text[scheme.len()..]));
    host.is_some_and(|host| !host.starts_with(['/', '\\'])) && !text.contains(|c: char| c.is_whitespace() || c.is_control())
}

/// Whether this is only a program, and so may be shown: a name, or a path that says so. No
/// address, no variable, and no arguments in the same text.
fn plain_program(program: &str) -> bool {
    let name = |text: &str| !text.is_empty() && text.chars().all(|c| c.is_alphanumeric() || "._+-@".contains(c));
    if !program.contains('/') {
        return name(program) && !program.starts_with(['-', '@', '.']);
    }
    let Some(path) = ["/", "./", "../", "~/"].iter().find_map(|start| program.strip_prefix(start)) else { return false };
    // Any other character, such as a space, only if that file is there.
    path.split('/').all(name) || Path::new(program).is_absolute() && Path::new(program).is_file()
}

// ---- what the agents have themselves ----

/// Where an agent keeps its own MCP servers. Another agent needs an entry here.
struct Harness {
    agent: &'static str,
    /// Variable that moves its directory, and the directory in the user's home.
    home_env: &'static str,
    home: &'static str,
    files: &'static [&'static str],
    /// In a repository.
    repo_files: &'static [&'static str],
    key: &'static str,
    /// The command and its arguments are one list; else the command is a text of its own.
    one_list: bool,
    /// What `type` is for a program and for a remote server; None: it can be missing.
    local: &'static [Option<&'static str>],
    remote: &'static [Option<&'static str>],
    /// Entries of the user's file per project path, each with `key` again.
    projects: Option<&'static str>,
}

const HARNESSES: &[Harness] = &[
    Harness { agent: "claude", home_env: "CLAUDE_CONFIG_DIR", home: "", files: &[".claude.json"], repo_files: &[".mcp.json"], key: "mcpServers", one_list: false, local: &[None, Some("stdio")], remote: &[Some("http"), Some("streamable-http"), Some("sse"), Some("ws")], projects: Some("projects") },
    Harness { agent: "codex", home_env: "CODEX_HOME", home: ".codex", files: &["config.toml"], repo_files: &[".codex/config.toml"], key: "mcp_servers", one_list: false, local: &[None, Some("stdio")], remote: &[None, Some("http"), Some("streamable_http")], projects: None },
    Harness {
        agent: "opencode",
        home_env: "OPENCODE_CONFIG_DIR",
        home: ".config/opencode",
        files: &["config.json", "opencode.json", "opencode.jsonc"],
        repo_files: &["opencode.json", "opencode.jsonc"],
        key: "mcp",
        one_list: true,
        local: &[Some("local")],
        remote: &[Some("remote")],
        projects: None,
    },
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnServer {
    pub name: String,
    pub kind: Kind,
    pub target: String,
    /// The repository it is for; None: every task of this agent.
    pub repo: Option<String>,
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentServers {
    pub agent: String,
    pub servers: Vec<OwnServer>,
    /// Files that are there but can't be read.
    pub unreadable: Vec<String>,
}

/// The servers in the agents' own files. Starts and changes nothing. `repos`: name and path.
pub fn agent_servers(home: &Path, env: &dyn Fn(&str) -> Option<String>, repos: &[(String, PathBuf)]) -> Vec<AgentServers> {
    HARNESSES
        .iter()
        .map(|h| {
            let dir = env(h.home_env).filter(|v| !v.is_empty()).map(PathBuf::from).unwrap_or_else(|| home.join(h.home));
            let mut found = AgentServers { agent: h.agent.into(), servers: vec![], unreadable: vec![] };
            for file in h.files {
                let Some(config) = read(&dir.join(file), &mut found.unreadable) else { continue };
                add(h, &mut found.servers, &config[h.key], None);
                for (name, path) in repos.iter().filter(|_| h.projects.is_some()) {
                    add(h, &mut found.servers, &config[h.projects.unwrap_or_default()][path.to_string_lossy().as_ref()][h.key], Some(name));
                }
            }
            for (name, path) in repos {
                for file in h.repo_files {
                    if let Some(config) = read(&path.join(file), &mut found.unreadable) {
                        add(h, &mut found.servers, &config[h.key], Some(name));
                    }
                }
            }
            let mut seen = HashSet::new();
            // The file that is read last wins, as for the agents.
            found.servers.reverse();
            found.servers.retain(|s| seen.insert((s.name.clone(), s.repo.clone())));
            found.servers.sort_by(|a, b| (&a.repo, &a.name).cmp(&(&b.repo, &b.name)));
            found
        })
        .collect()
}

fn read(path: &Path, unreadable: &mut Vec<String>) -> Option<Value> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(e) if matches!(e.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory) => return None,
        Err(_) => {
            unreadable.push(path.display().to_string());
            return None;
        }
    };
    let config = if path.extension().is_some_and(|e| e == "toml") {
        toml::from_str::<toml::Value>(&text).ok().and_then(|v| serde_json::to_value(v).ok())
    } else {
        serde_json::from_str(&text).or_else(|_| serde_json::from_str(&plain_json(&text))).ok()
    };
    if config.is_none() {
        unreadable.push(path.display().to_string());
    }
    config
}

/// Only entries that the agent can use and that can be shown without a secret.
fn add(h: &Harness, servers: &mut Vec<OwnServer>, entries: &Value, repo: Option<&String>) {
    for (name, entry) in entries.as_object().into_iter().flatten() {
        if let Some((kind, target, enabled)) = own_entry(h, entry) {
            servers.push(OwnServer { name: name.clone(), kind, target, repo: repo.cloned(), enabled });
        }
    }
}

fn own_entry(h: &Harness, entry: &Value) -> Option<(Kind, String, bool)> {
    let fields = entry.as_object()?;
    let flag = |key: &str| fields.get(key).map_or(Some(None), |v| v.as_bool().map(Some));
    let (on, off) = (flag("enabled")?, flag("disabled")?);
    let enabled = on != Some(false) && off != Some(true);
    let texts = |key: &str| fields.get(key).is_none_or(|v| v.as_array().is_some_and(|list| list.iter().all(Value::is_string)));
    let pairs = |key: &str| fields.get(key).is_none_or(|v| v.as_object().is_some_and(|map| map.values().all(Value::is_string)));
    if !texts("args") || !["env", "environment", "headers", "http_headers", "env_http_headers"].iter().all(|key| pairs(key)) {
        return None;
    }
    let kind = match fields.get("type") {
        None => None,
        Some(kind) => Some(kind.as_str()?),
    };
    let (kind, target) = match (fields.get("url"), fields.get("command")) {
        (Some(url), None) if h.remote.contains(&kind) && !fields.contains_key("args") => (Kind::Http, own_host(url.as_str()?)?),
        (None, Some(command)) if h.local.contains(&kind) => {
            let program = match command {
                Value::Array(words) if h.one_list && !fields.contains_key("args") && words.iter().all(Value::is_string) => words.first()?.as_str()?,
                Value::String(program) if !h.one_list => program,
                _ => return None,
            };
            (Kind::Command, plain_program(program).then(|| program.to_string())?)
        }
        _ => return None,
    };
    Some((kind, target, enabled))
}

/// Scheme and host, without the path, which can hold a key. Empty where the agent still
/// fills in a variable: nobody else knows the host then.
fn own_host(text: &str) -> Option<String> {
    let variable = |text: &str| text.contains(['$', '{']);
    let url = match reqwest::Url::parse(text) {
        Ok(url) if full_url(text) => url,
        _ => return variable(text).then(String::new),
    };
    let host = url.host_str()?;
    let port = url.port().map(|port| format!(":{port}")).unwrap_or_default();
    Some(if variable(host) { String::new() } else { format!("{}://{host}{port}", url.scheme()) })
}

/// JSON with comments and trailing commas, without them.
fn plain_json(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    let mut quoted = false;
    while let Some(c) = chars.next() {
        match c {
            '\\' if quoted => {
                out.push(c);
                out.extend(chars.next());
                continue;
            }
            '"' => quoted = !quoted,
            '/' if !quoted && chars.peek() == Some(&'/') => {
                while chars.peek().is_some_and(|c| *c != '\n') {
                    chars.next();
                }
                continue;
            }
            '/' if !quoted && chars.peek() == Some(&'*') => {
                chars.next();
                let mut last = ' ';
                for c in chars.by_ref() {
                    if last == '*' && c == '/' {
                        break;
                    }
                    last = c;
                }
                continue;
            }
            '}' | ']' if !quoted => {
                let end = out.trim_end().len();
                if out[..end].ends_with(',') {
                    out.truncate(end - 1);
                }
            }
            _ => {}
        }
        out.push(c);
    }
    out
}

impl crate::Core {
    /// What the agents on this machine have in their own configuration.
    pub fn agent_mcp_servers(&self) -> Result<Vec<AgentServers>> {
        let repos: Vec<_> = self.store.repos()?.into_iter().filter(|r| !r.path.is_empty()).map(|r| (r.name, PathBuf::from(r.path))).collect();
        let env = crate::env::login_env();
        Ok(agent_servers(&dirs::home_dir().unwrap_or_default(), &|name| env.get(name).cloned(), &repos))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct Memory(Mutex<BTreeMap<String, String>>);
    impl TokenVault for Memory {
        fn load(&self, key: &str) -> Result<Option<String>> {
            Ok(self.0.lock().get(key).cloned())
        }
        fn save(&self, key: &str, secret: &str) -> Result<()> {
            self.0.lock().insert(key.into(), secret.into());
            Ok(())
        }
        fn remove(&self, key: &str) -> Result<()> {
            self.0.lock().remove(key);
            Ok(())
        }
    }

    fn input(id: Option<&str>, name: &str, kind: Kind, address: Option<&str>, values: &[(&str, Option<&str>)]) -> Input {
        Input {
            id: id.map(Into::into),
            name: name.into(),
            kind,
            address: address.map(Into::into),
            values: values.iter().map(|(k, v)| (k.to_string(), v.map(Into::into))).collect(),
        }
    }

    /// The list can't be written while the new one contains `text`.
    fn refuse_writes(dir: &Path, text: &str) -> rusqlite::Connection {
        let db = rusqlite::Connection::open(dir.join("db")).unwrap();
        for event in ["INSERT", "UPDATE"] {
            db.execute_batch(&format!("CREATE TRIGGER no_{event} BEFORE {event} ON settings WHEN NEW.key = '{KEY}' AND NEW.value LIKE '%{text}%' BEGIN SELECT RAISE(ABORT, 'no space'); END")).unwrap();
        }
        db
    }

    #[test]
    fn a_list_that_cannot_be_written_changes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let (mcp, vault) = mcp(dir.path());
        let id = mcp.save(input(None, "docs", Kind::Http, Some("https://a.example/mcp"), &[("X-Key", Some("one"))])).unwrap()[0].id.clone();
        let before = (mcp.list().unwrap(), mcp.for_agent(true).unwrap());
        let same = |mcp: &Mcp, vault: &Memory| {
            assert_eq!((mcp.list().unwrap(), mcp.for_agent(true).unwrap()), before);
            assert_eq!(vault.0.lock().len(), 1, "no entry is left over");
        };

        // The new entry is there already when the list with the new host fails.
        let db = refuse_writes(dir.path(), "b.example");
        assert!(mcp.save(input(Some(&id), "docs", Kind::Http, Some("https://b.example/mcp"), &[("X-Key", Some("two"))])).is_err());
        assert!(mcp.save(input(None, "more", Kind::Http, Some("https://b.example/mcp"), &[])).is_err());
        same(&mcp, &vault);
        db.execute_batch("DROP TRIGGER no_INSERT; DROP TRIGGER no_UPDATE").unwrap();
        refuse_writes(dir.path(), "");
        assert!(mcp.save(input(Some(&id), "docs", Kind::Http, Some("https://c.example/mcp"), &[])).is_err());
        assert!(mcp.remove(&id).is_err());
        same(&mcp, &vault);
    }

    /// Keeps what it has: neither new entries nor deletions.
    struct Locked(Arc<Memory>);
    impl TokenVault for Locked {
        fn load(&self, key: &str) -> Result<Option<String>> {
            self.0.load(key)
        }
        fn save(&self, _: &str, _: &str) -> Result<()> {
            bail!("locked")
        }
        fn remove(&self, _: &str) -> Result<()> {
            bail!("locked")
        }
    }

    #[test]
    fn a_locked_credential_store_loses_and_leaves_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let (mcp, vault) = mcp(dir.path());
        let id = mcp.save(input(None, "docs", Kind::Command, Some("x --key one"), &[])).unwrap()[0].id.clone();
        let before = mcp.for_agent(true).unwrap();
        mcp.set_vault(Arc::new(Locked(vault.clone())));
        assert!(mcp.save(input(Some(&id), "docs", Kind::Command, Some("y --key two"), &[])).is_err());
        assert_eq!(mcp.for_agent(true).unwrap(), before);
        // Removed for every task at once; its entry goes as soon as it can.
        assert!(mcp.remove(&id).unwrap().is_empty());
        assert!(mcp.for_agent(true).unwrap().1.is_empty());
        assert_eq!(vault.0.lock().len(), 1);
        mcp.set_vault(vault.clone());
        mcp.save(input(None, "other", Kind::Command, Some("x"), &[])).unwrap();
        assert_eq!(vault.0.lock().len(), 1);
        assert!(mcp.saved().unwrap().unused.is_empty());
    }

    fn mcp(dir: &Path) -> (Mcp, Arc<Memory>) {
        let mcp = Mcp::new(Arc::new(Store::open(&dir.join("db")).unwrap()));
        let vault = Arc::new(Memory::default());
        mcp.set_vault(vault.clone());
        (mcp, vault)
    }

    #[test]
    fn secrets_go_to_the_vault_and_to_the_agent_only() {
        let dir = tempfile::tempdir().unwrap();
        let (mcp, vault) = mcp(dir.path());
        mcp.save(input(None, "docs", Kind::Http, Some("https://mcp.example.com/s/SECRET1?key=SECRET2"), &[("Authorization", Some("Bearer SECRET3"))])).unwrap();
        let list = mcp.save(input(None, "local", Kind::Command, Some("npx -y 'a tool' --key SECRET4"), &[("TOKEN", Some("SECRET5"))])).unwrap();
        assert_eq!((list[0].target.as_str(), list[1].target.as_str()), ("https://mcp.example.com", "npx"));
        assert!(!serde_json::to_string(&list).unwrap().contains("SECRET"));
        assert!(!mcp.store.setting(KEY).unwrap().unwrap().contains("SECRET"));
        let (_, servers) = mcp.for_agent(true).unwrap();
        assert_eq!(
            servers,
            [
                json!({"type": "http", "name": "docs", "url": "https://mcp.example.com/s/SECRET1?key=SECRET2", "headers": [{"name": "Authorization", "value": "Bearer SECRET3"}]}),
                json!({"name": "local", "command": "npx", "args": ["-y", "a tool", "--key", "SECRET4"], "env": [{"name": "TOKEN", "value": "SECRET5"}]}),
            ]
        );
        assert_eq!(mcp.for_agent(false).unwrap().1.len(), 1);

        let before = mcp.revision();
        mcp.set_enabled(&list[1].id, false).unwrap();
        assert!(mcp.revision() > before);
        assert_eq!(mcp.for_agent(true).unwrap().1.len(), 1);
        mcp.remove(&list[0].id).unwrap();
        mcp.remove(&list[1].id).unwrap();
        assert!(mcp.list().unwrap().is_empty() && vault.0.lock().is_empty());
    }

    #[test]
    fn an_edit_keeps_saved_values_but_not_for_another_host() {
        let dir = tempfile::tempdir().unwrap();
        let (mcp, _) = mcp(dir.path());
        let id = mcp.save(input(None, "docs", Kind::Http, Some("https://a.example/mcp"), &[("X-Key", Some("one"))])).unwrap()[0].id.clone();
        mcp.save(input(Some(&id), "docs2", Kind::Http, None, &[("X-Key", None), ("X-More", Some("two"))])).unwrap();
        let (_, servers) = mcp.for_agent(true).unwrap();
        assert_eq!(servers[0]["name"], "docs2");
        assert_eq!(servers[0]["url"], "https://a.example/mcp");
        assert_eq!(servers[0]["headers"], json!([{"name": "X-Key", "value": "one"}, {"name": "X-More", "value": "two"}]));
        mcp.save(input(Some(&id), "docs2", Kind::Http, Some("https://a.example/other"), &[("X-Key", None)])).unwrap();
        let moved = mcp.save(input(Some(&id), "docs2", Kind::Http, Some("https://b.example/mcp"), &[("X-Key", None)])).unwrap_err();
        assert!(moved.to_string().contains("enter the value of X-Key again"));
        assert_eq!(mcp.list().unwrap()[0].target, "https://a.example");
    }

    #[test]
    fn what_cannot_work_is_refused_without_repeating_it() {
        let dir = tempfile::tempdir().unwrap();
        let (mcp, vault) = mcp(dir.path());
        mcp.save(input(None, "docs", Kind::Command, Some("x"), &[])).unwrap();
        let bad = [
            input(None, "Docs", Kind::Command, Some("x"), &[]),
            input(None, "suneiro-computer", Kind::Command, Some("x"), &[]),
            input(None, "two words", Kind::Command, Some("x"), &[]),
            input(None, "a", Kind::Http, Some("http://SECRET.example"), &[]),
            input(None, "a", Kind::Http, Some("https://user:SECRET@example.com"), &[]),
            input(None, "a", Kind::Http, Some("SECRET"), &[]),
            input(None, "a", Kind::Command, Some("x 'SECRET"), &[]),
            input(None, "a", Kind::Command, Some("KEY=SECRET x"), &[]),
            input(None, "a", Kind::Command, Some("https://example.com/SECRET"), &[]),
            input(None, "a", Kind::Command, Some("'npx --key SECRET'"), &[]),
            input(None, "a", Kind::Command, Some("https:/example.com/SECRET"), &[]),
            input(None, "a", Kind::Command, Some("example.com/SECRET"), &[]),
            input(None, "a", Kind::Command, Some("//example.com/SECRET"), &[]),
            input(None, "a", Kind::Command, Some("npx#SECRET"), &[]),
            input(None, "a", Kind::Http, Some("https://example.com#SECRET"), &[]),
            input(None, "a", Kind::Http, Some("https://example.com/mcp#SECRET"), &[]),
            input(None, "a", Kind::Http, Some("https:/SECRET"), &[]),
            input(None, "a", Kind::Http, Some("https://example.com/SEC\nRET"), &[]),
            input(None, "a", Kind::Command, None, &[]),
            input(None, "a", Kind::Command, Some("x"), &[("KEY", None)]),
            input(None, "a", Kind::Http, Some("https://example.com"), &[("X", Some("SECRET\nY: 1"))]),
            input(None, "a", Kind::Http, Some("https://example.com"), &[("X", Some("1")), ("x", Some("2"))]),
        ];
        for input in bad {
            assert!(!format!("{:#}", mcp.save(input).unwrap_err()).contains("SECRET"));
        }
        assert_eq!((mcp.list().unwrap().len(), vault.0.lock().len()), (1, 1));
        mcp.save(input(None, "here", Kind::Http, Some("http://localhost:3000/mcp"), &[])).unwrap();
    }

    #[test]
    fn entries_that_no_agent_can_use_and_unsafe_ones_are_left_out() {
        let http = |url: &str| json!({"type": "http", "url": url});
        let bad = [
            json!(null), json!("SECRET"), json!([]), json!({}), json!({"command": null}), json!({"command": ""}), json!({"command": 5}),
            json!({"command": "npx --key SECRET"}), json!({"command": "KEY=SECRET"}), json!({"command": "https://x.example/SECRET"}), json!({"command": "https:/x.example/SECRET"}),
            json!({"command": "x.example/SECRET"}), json!({"command": "//x.example/SECRET"}), json!({"command": "npx#SECRET"}), json!({"command": "uvx", "args": 5}), json!({"command": "uvx", "args": ["x", 5]}),
            json!({"command": "uvx", "env": {"KEY": 5}}), json!({"command": "uvx", "enabled": "yes"}), json!({"command": "uvx", "enabled": false, "disabled": 1}), json!({"command": "uvx", "type": 5}), json!({"command": "uvx", "type": "http"}),
            http("SECRET"), http("file:///SECRET"), http("https:/SECRET"), json!({"type": "http", "url": null}), json!({"type": "http", "url": "https://x.example", "command": "x"}), json!({"type": "stdio", "url": "https://x.example"}),
            json!({"type": "http", "url": "https://x.example", "headers": ["SECRET"]}),
        ];
        let names = |agent: &str, entries: &[Value]| {
            let entries: serde_json::Map<String, Value> = entries.iter().enumerate().map(|(i, e)| (format!("{i:02}"), e.clone())).collect();
            let mut found = vec![];
            add(HARNESSES.iter().find(|h| h.agent == agent).unwrap(), &mut found, &Value::Object(entries), None);
            assert!(!serde_json::to_string(&found).unwrap().contains("SECRET"));
            found.into_iter().map(|s| (s.target, s.enabled)).collect::<Vec<_>>()
        };
        let good = [
            http("https://u:SECRET@x.example:8443/SECRET#SECRET"), http("https://${HOST}/SECRET"),
            json!({"command": "uvx", "args": ["SECRET"], "env": {"KEY": "SECRET"}}), json!({"type": "stdio", "command": "/opt/node@20/bin/node", "enabled": false}),
        ];
        let shown = [("https://x.example:8443", true), ("", true), ("uvx", true), ("/opt/node@20/bin/node", false)].map(|(target, on)| (target.to_string(), on));
        for agent in ["claude", "codex"] {
            assert_eq!(names(agent, &bad), [], "{agent}");
            assert_eq!(names(agent, &good), shown, "{agent}");
        }
        assert_eq!(names("codex", &[json!({"url": "https://x.example/SECRET"})]).len(), 1);
        assert_eq!(names("claude", &[json!({"url": "https://x.example/SECRET"})]), [], "without a type it is a program to Claude Code");

        let bad = [
            json!({"type": "remote", "command": ["bun"]}), json!({"type": "local", "command": ["bun"], "args": []}), json!({"type": "local", "url": "https://x.example"}), json!({"command": ["bun"]}), json!({"type": "local", "command": "bun"}), json!({"type": "local", "command": []}),
            json!({"type": "local", "command": ["bun", 5]}), json!({"type": "local", "command": ["npx --key SECRET"]}), json!({"type": "local", "command": ["bun"], "enabled": "no"}),
            json!({"type": "local", "command": ["bun"], "environment": {"KEY": 5}}), json!({"enabled": false}),
        ];
        assert_eq!(names("opencode", &bad), []);
        let good = [json!({"type": "local", "command": ["bun", "SECRET"], "environment": {"KEY": "SECRET"}}), json!({"type": "remote", "url": "https://x.example/SECRET", "enabled": false})];
        assert_eq!(names("opencode", &good), [("bun".to_string(), true), ("https://x.example".to_string(), false)]);
    }

    #[test]
    fn the_agents_own_servers_are_listed_without_secrets() {
        let dir = tempfile::tempdir().unwrap();
        let (home, repo) = (dir.path().join("home"), dir.path().join("repo"));
        let put = |path: PathBuf, text: &str| {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        };
        let claude = json!({
            "mcpServers": {"docs": {"type": "http", "url": "https://docs.example/SECRET", "headers": {"A": "SECRET"}}},
            "projects": {repo.to_str().unwrap(): {"mcpServers": {"mine": {"command": "npx", "args": ["SECRET"], "env": {"K": "SECRET"}}}}, "/elsewhere": {"mcpServers": {"other": {"command": "x"}}}}
        });
        put(home.join(".claude.json"), &claude.to_string());
        put(repo.join(".mcp.json"), r#"{"mcpServers": {"shared": {"command": "uvx"}}}"#);
        put(home.join("elsewhere/config.toml"), "[mcp_servers.node]\ncommand = \"node\"\nargs = [\"SECRET\"]\nenabled = false\n");
        put(repo.join(".codex/config.toml"), "token = SECRET");
        put(home.join(".config/opencode/opencode.jsonc"), "{ // SECRET\n \"mcp\": { /* \" */ \"web\": {\"type\": \"local\", \"command\": [\"bun\", \"http://x\"],}, },\n}");
        let codex = home.join("elsewhere").display().to_string();
        let found = agent_servers(&home, &|name| (name == "CODEX_HOME").then(|| codex.clone()), &[("repo".into(), repo.clone())]);
        let seen: Vec<_> = found.iter().flat_map(|a| a.servers.iter().map(|s| (a.agent.as_str(), s.name.as_str(), s.target.as_str(), s.repo.as_deref(), s.enabled))).collect();
        assert_eq!(
            seen,
            [
                ("claude", "docs", "https://docs.example", None, true),
                ("claude", "mine", "npx", Some("repo"), true),
                ("claude", "shared", "uvx", Some("repo"), true),
                ("codex", "node", "node", None, false),
                ("opencode", "web", "bun", None, true),
            ]
        );
        assert_eq!(found[1].unreadable, [repo.join(".codex/config.toml").display().to_string()]);
        assert!(!serde_json::to_string(&found).unwrap().contains("SECRET"));
    }
}
