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

#[derive(Serialize, Deserialize)]
struct Secret {
    address: String,
    values: BTreeMap<String, String>,
}

struct Keychain;
impl Keychain {
    fn entry(key: &str) -> Result<keyring::Entry> {
        Ok(keyring::Entry::new("com.suneiro.desktop.mcp", key)?)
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

    pub fn list(&self) -> Result<Vec<Server>> {
        Ok(self.store.setting(KEY)?.map(|s| serde_json::from_str(&s)).transpose()?.unwrap_or_default())
    }

    fn write(&self, list: &[Server]) -> Result<()> {
        self.store.set_setting(KEY, &serde_json::to_string(list)?)?;
        self.revision.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    fn secret(&self, server: &Server) -> Result<Secret> {
        let vault = self.vault.read().clone();
        let saved = vault.load(&server.id)?.with_context(|| format!("the saved values of the MCP server {} are gone; enter them again in Settings", server.name))?;
        // Without the parser's message, which could quote the secret.
        serde_json::from_str(&saved).map_err(|_| anyhow::anyhow!("the saved values of the MCP server {} can't be read; enter them again in Settings", server.name))
    }

    pub fn save(&self, input: Input) -> Result<Vec<Server>> {
        let _gate = self.gate.lock();
        let mut list = self.list()?;
        let at = input.id.as_ref().map(|id| list.iter().position(|s| s.id == *id).context("this MCP server was removed")).transpose()?;
        let old = at.map(|i| list[i].clone());
        let name = input.name.trim().to_string();
        check_name(&name)?;
        ensure!(!list.iter().any(|s| s.name.eq_ignore_ascii_case(&name) && Some(&s.id) != input.id.as_ref()), "there is already an MCP server named {name}");

        let given = input.address.map(|a| a.trim().to_string()).filter(|a| !a.is_empty());
        let keeps = given.is_none() || input.values.values().any(Option::is_none);
        let saved = match &old {
            Some(old) if keeps => {
                ensure!(old.kind == input.kind, "enter the address and all values for another kind of server");
                Some(self.secret(old)?)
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
                    ensure!(old.as_ref().is_some_and(|old| old.target == target), "the address changed: enter the value of {key} again");
                    saved.as_ref().and_then(|s| s.values.get(&key).cloned()).with_context(|| format!("enter a value for {key}"))?
                }
            };
            ensure!(!value.is_empty() && !value.contains(['\r', '\n', '\0']), "the value of {key} must be one line of text");
            ensure!(!values.keys().any(|k: &String| k == &key || input.kind == Kind::Http && k.eq_ignore_ascii_case(&key)), "{key} is there twice");
            values.insert(key, value);
        }
        let server = Server {
            id: old.as_ref().map(|s| s.id.clone()).unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
            name,
            kind: input.kind,
            target,
            values: values.keys().cloned().collect(),
            enabled: old.as_ref().is_none_or(|s| s.enabled),
        };
        self.vault.read().save(&server.id, &serde_json::to_string(&Secret { address, values })?)?;
        match at {
            Some(i) => list[i] = server,
            None => list.push(server),
        }
        self.write(&list)?;
        Ok(list)
    }

    pub fn set_enabled(&self, id: &str, enabled: bool) -> Result<Vec<Server>> {
        let _gate = self.gate.lock();
        let mut list = self.list()?;
        list.iter_mut().find(|s| s.id == id).context("this MCP server was removed")?.enabled = enabled;
        self.write(&list)?;
        Ok(list)
    }

    pub fn remove(&self, id: &str) -> Result<Vec<Server>> {
        let _gate = self.gate.lock();
        let mut list = self.list()?;
        self.vault.read().remove(id)?;
        list.retain(|s| s.id != id);
        self.write(&list)?;
        Ok(list)
    }

    /// The servers that are on, as ACP takes them, and the revision they are from.
    /// Holds secrets: only for the agent's process.
    pub(crate) fn for_agent(&self, http: bool) -> Result<(u64, Vec<Value>)> {
        let _gate = self.gate.lock();
        let mut servers = Vec::new();
        for server in self.list()?.iter().filter(|s| s.enabled) {
            if server.kind == Kind::Http && !http {
                log::warn!("the agent takes no remote MCP servers; {} is left out", server.name);
                continue;
            }
            let secret = self.secret(server)?;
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
            let url = reqwest::Url::parse(address).map_err(|_| anyhow::anyhow!("enter a full URL, like https://example.com/mcp"))?;
            let host = url.host_str().unwrap_or_default();
            let here = host == "localhost" || host.trim_matches(['[', ']']).parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback());
            ensure!(url.scheme() == "https" || url.scheme() == "http" && here, "the URL must start with https:// (http:// only for this machine)");
            ensure!(url.username().is_empty() && url.password().is_none(), "put the login in a header, not in the URL");
            Ok(url.origin().ascii_serialization())
        }
        Kind::Command => {
            let words = shell_words::split(address).map_err(|_| anyhow::anyhow!("the command has an open quote"))?;
            let program = words.first().filter(|w| !w.is_empty()).context("enter a command")?;
            ensure!(!program.contains('='), "start with the program; variables have their own fields");
            Ok(program.clone())
        }
    }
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
    /// Entries of the user's file per project path, each with `key` again.
    projects: Option<&'static str>,
}

const HARNESSES: &[Harness] = &[
    Harness { agent: "claude", home_env: "CLAUDE_CONFIG_DIR", home: "", files: &[".claude.json"], repo_files: &[".mcp.json"], key: "mcpServers", projects: Some("projects") },
    Harness { agent: "codex", home_env: "CODEX_HOME", home: ".codex", files: &["config.toml"], repo_files: &[".codex/config.toml"], key: "mcp_servers", projects: None },
    Harness {
        agent: "opencode",
        home_env: "OPENCODE_CONFIG_DIR",
        home: ".config/opencode",
        files: &["config.json", "opencode.json", "opencode.jsonc"],
        repo_files: &["opencode.json", "opencode.jsonc"],
        key: "mcp",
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
                add(&mut found.servers, &config[h.key], None);
                for (name, path) in repos.iter().filter(|_| h.projects.is_some()) {
                    add(&mut found.servers, &config[h.projects.unwrap_or_default()][path.to_string_lossy().as_ref()][h.key], Some(name));
                }
            }
            for (name, path) in repos {
                for file in h.repo_files {
                    if let Some(config) = read(&path.join(file), &mut found.unreadable) {
                        add(&mut found.servers, &config[h.key], Some(name));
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

fn add(servers: &mut Vec<OwnServer>, entries: &Value, repo: Option<&String>) {
    for (name, entry) in entries.as_object().into_iter().flatten() {
        let (kind, target) = match entry["url"].as_str() {
            // Parts of it can be variables, so it may be no URL yet. The path can hold a key.
            Some(url) => (Kind::Http, reqwest::Url::parse(url).ok().filter(|u| u.has_host()).map(|u| u.origin().ascii_serialization()).unwrap_or_default()),
            None => (Kind::Command, entry["command"].as_str().or_else(|| entry["command"][0].as_str()).unwrap_or_default().to_string()),
        };
        let enabled = entry["enabled"] != json!(false) && entry["disabled"] != json!(true);
        servers.push(OwnServer { name: name.clone(), kind, target, repo: repo.cloned(), enabled });
    }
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
