//! Several logins of the same subscription provider, in the user's order.
//!
//! Every account is a separate configuration directory of the provider's own
//! CLI, which is how that CLI keeps logins apart. The CLI signs in, stores and
//! refreshes the login itself (on macOS in the Keychain, one entry per
//! directory). Suneiro only chooses the directory: it never reads, copies or
//! stores a password, code or token. What it keeps is a label (email, plan)
//! and the order.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Weak};
use std::time::Duration;

use anyhow::{anyhow, bail, ensure, Context, Result};
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::acp::{AcpConnection, AgentError};
use crate::events::Event;
use crate::store::Store;
use crate::Core;

pub(crate) mod limits;
pub use limits::{Limit, Limits};
use limits::Hold;

/// The login the user's CLI already has, also used in their terminal.
pub const OWN: &str = "own";

/// A provider whose CLI supports one login per configuration directory.
/// Another provider needs an entry here and, if its CLI answers differently,
/// its own `parse_status`.
struct Provider {
    id: &'static str,
    program: &'static str,
    /// Variable that selects the CLI's configuration directory.
    home_env: &'static str,
    default_home: &'static str,
    login: &'static str,
    logout: &'static [&'static str],
    status: &'static [&'static str],
    /// Credentials that would win over the account's own login.
    clear_env: &'static [&'static str],
    /// Entries of the user's own directory every account shares. `projects`
    /// holds the conversations, so a chat can resume on another account.
    shared: &'static [&'static str],
}

const PROVIDERS: &[Provider] = &[Provider {
    id: "claude",
    program: "claude",
    home_env: "CLAUDE_CONFIG_DIR",
    default_home: ".claude",
    login: "auth login --claudeai",
    logout: &["auth", "logout"],
    status: &["auth", "status", "--json"],
    clear_env: &[
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_PROFILE",
        "ANTHROPIC_FEDERATION_RULE_ID",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "CLAUDE_CODE_USE_BEDROCK",
        "CLAUDE_CODE_USE_VERTEX",
        "CLAUDE_CODE_USE_FOUNDRY",
    ],
    shared: &[
        "projects",
        "file-history",
        "plans",
        "settings.json",
        "CLAUDE.md",
        "agents",
        "commands",
        "skills",
        "plugins",
        "rules",
        "output-styles",
    ],
}];

fn provider(id: &str) -> Result<&'static Provider> {
    PROVIDERS.iter().find(|p| p.id == id).ok_or_else(|| anyhow!("{id} does not support several accounts yet"))
}

/// What the user sees. Contains no secret.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Account {
    pub id: String,
    pub email: Option<String>,
    pub organization: Option<String>,
    pub plan: Option<String>,
    /// `None` until the CLI has been asked once.
    pub signed_in: Option<bool>,
    /// Signed in with a subscription, not with an API key billed per use.
    pub subscription: bool,
    pub limits: Limits,
}

impl Default for Account {
    fn default() -> Self {
        Self { id: String::new(), email: None, organization: None, plan: None, signed_in: None, subscription: true, limits: Limits::default() }
    }
}

impl Account {
    pub fn label(&self) -> String {
        self.email.clone().unwrap_or_else(|| "Claude Code login".into())
    }
}

/// Environment that makes a process use one account.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct AccountEnv {
    set: Option<(&'static str, PathBuf)>,
    unset: &'static [&'static str],
}

impl AccountEnv {
    pub fn apply(&self, cmd: &mut tokio::process::Command) {
        for key in self.unset {
            cmd.env_remove(key);
        }
        if let Some((key, home)) = &self.set {
            cmd.env(key, home);
        }
    }
}

/// Command for the sign-in terminal; the provider's own flow does the rest.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignIn {
    pub id: String,
    pub command: String,
}

pub struct Accounts {
    store: Arc<Store>,
    dir: PathBuf,
    /// Program and home of the CLI per provider, when not the usual ones.
    cli: RwLock<HashMap<&'static str, (String, PathBuf)>>,
    lists: Mutex<HashMap<&'static str, Vec<Account>>>,
    /// Directories with a sign-in in progress.
    pending: Mutex<Vec<String>>,
    /// Account each chat's agent process was started with.
    sessions: Mutex<HashMap<String, String>>,
    /// Accounts a chat was refused on, and with which model.
    refused: Mutex<HashMap<(String, String), Refusal>>,
    /// Name of the model a chat ran on, per account: "default" is another
    /// model on another plan.
    models: Mutex<HashMap<(String, String), String>>,
    /// Chats whose provider reported a refused limit during this turn.
    rejected: Mutex<HashSet<String>>,
}

/// The model and effort the user chose for a chat, kept while an account
/// without that model stands in.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Choice {
    model: Option<String>,
    effort: Option<String>,
}

/// A chat on its way to another account.
pub(crate) struct Move {
    from: String,
    choice: Choice,
}

impl Move {
    /// What the new agent process should run with.
    pub(crate) fn wanted(&self) -> (Option<String>, Option<String>) {
        (self.choice.model.clone(), self.choice.effort.clone())
    }
}

/// A limit the provider enforced on a chat. It counts for the model it was
/// met with, because another model can have quota left.
struct Refusal {
    model: Option<String>,
    hold: Hold,
}

/// Sent instead of the user's message when a chat moves on in the middle of a
/// turn: that message is already part of the conversation.
pub(crate) const CONTINUE: &str = "The account used until now reached its usage limit, so this conversation continues on another account. Nothing was lost. Continue exactly where you stopped.";

/// The same for an agent that didn't find its conversation on the next account: it gets the whole chat before this.
pub(crate) const CONTINUE_CHAT: &str = "The last message of the user in this conversation is not done yet. Do it now, and go on exactly where the assistant stopped.";

/// Account for one-off CLI calls (titles, commit messages) that have no chat.
static ONE_OFF: RwLock<Option<AccountEnv>> = RwLock::new(None);

pub(crate) fn one_off_env() -> AccountEnv {
    ONE_OFF.read().clone().unwrap_or_default()
}

fn session_key(session_id: &str) -> String {
    format!("session_account:{session_id}")
}

fn choice_key(session_id: &str) -> String {
    format!("session_choice:{session_id}")
}

/// The name of the model an ACP model option is set to. For "default" that is
/// the model behind it, which the adapter puts first in the description.
fn model_name(config: &Value) -> Option<String> {
    let option = crate::catalog::model_option(config)?;
    let current = option["currentValue"].as_str()?;
    let choice = crate::catalog::choices(option).into_iter().find(|c| c.value == current)?;
    let behind = choice.description.as_deref().and_then(|d| d.split(" · ").next()).map(str::trim).filter(|d| !d.is_empty());
    Some(if current == "default" { behind.map_or(choice.name, str::to_string) } else { choice.name })
}

/// Whether the agent's error says that the plan's usage is used up. Other
/// errors mention limits too: a busy server, a prompt or a request that is too
/// large.
fn is_plan_refusal(error: &anyhow::Error, rejected: bool) -> bool {
    let Some(agent) = error.chain().find_map(|e| e.downcast_ref::<AgentError>()) else { return false };
    let text = agent.to_string().to_lowercase();
    let said = ["hit your ", "reached your "].iter().any(|start| text.split_once(start).is_some_and(|(_, rest)| rest.contains("limit")))
        || text.contains("out of extra usage");
    agent.kind.as_deref().is_none_or(|kind| kind == "rate_limit") && !text.contains("not your usage limit") && (said || rejected)
}

fn list_key(provider: &str) -> String {
    format!("accounts:{provider}")
}

impl Accounts {
    pub fn new(store: Arc<Store>, data_dir: &Path) -> Self {
        let mut lists = HashMap::new();
        for p in PROVIDERS {
            let mut list: Vec<Account> =
                store.setting(&list_key(p.id)).ok().flatten().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
            if !list.iter().any(|a| a.id == OWN) {
                list.insert(0, Account { id: OWN.into(), ..Account::default() });
            }
            lists.insert(p.id, list);
        }
        let dir = if data_dir.is_absolute() { data_dir.to_path_buf() } else { std::env::current_dir().unwrap_or_default().join(data_dir) };
        Self {
            store,
            dir: dir.join("accounts"),
            cli: RwLock::default(),
            lists: Mutex::new(lists),
            pending: Mutex::default(),
            sessions: Mutex::default(),
            refused: Mutex::default(),
            models: Mutex::default(),
            rejected: Mutex::default(),
        }
    }

    /// Point a provider at another CLI and home directory (tests).
    pub fn set_cli(&self, id: &str, program: &str, home: &Path) -> Result<()> {
        self.cli.write().insert(provider(id)?.id, (program.into(), home.to_path_buf()));
        Ok(())
    }

    fn program(&self, p: &Provider) -> String {
        self.cli.read().get(p.id).map(|(program, _)| program.clone()).unwrap_or_else(|| p.program.into())
    }

    /// The user's own configuration directory, and the file with their MCP
    /// servers, which the CLI keeps next to its default directory.
    fn own_home(&self, p: &Provider) -> (PathBuf, PathBuf) {
        let custom = self
            .cli
            .read()
            .get(p.id)
            .map(|(_, home)| home.clone())
            .or_else(|| crate::env::login_env().get(p.home_env).filter(|v| !v.is_empty()).map(PathBuf::from));
        let user = dirs::home_dir().unwrap_or_default();
        let file = format!("{}.json", p.default_home);
        match custom {
            Some(dir) => (dir.clone(), dir.join(file)),
            None => (user.join(p.default_home), user.join(file)),
        }
    }

    fn home(&self, p: &Provider, id: &str) -> PathBuf {
        self.dir.join(p.id).join(id)
    }

    fn env(&self, p: &Provider, id: &str) -> AccountEnv {
        if id == OWN {
            return AccountEnv::default();
        }
        AccountEnv { set: Some((p.home_env, self.home(p, id))), unset: p.clear_env }
    }

    pub fn list(&self, id: &str) -> Result<Vec<Account>> {
        Ok(self.lists.lock().get(provider(id)?.id).cloned().unwrap_or_default())
    }

    fn update(&self, p: &Provider, change: impl FnOnce(&mut Vec<Account>)) -> Result<Vec<Account>> {
        let mut lists = self.lists.lock();
        let list = lists.entry(p.id).or_default();
        let mut next = list.clone();
        change(&mut next);
        if next != *list {
            self.store.set_setting(&list_key(p.id), &serde_json::to_string(&next)?)?;
            *list = next;
        }
        Ok(list.clone())
    }

    /// The first account in the user's order that is signed in and not at a
    /// limit; when all are, a chat stays where it is. Only the user's first
    /// choice may be something other than a subscription, so moving down the
    /// list never starts to cost money.
    fn choose(&self, p: &Provider, session_id: Option<&str>) -> String {
        let model = session_id.and_then(|id| self.choice(id)).and_then(|c| c.model);
        let current = session_id.and_then(|id| self.account_of(id));
        let now = crate::store::now();
        let lists = self.lists.lock();
        let list = lists.get(p.id).map(Vec::as_slice).unwrap_or_default();
        let usable: Vec<&Account> = list
            .iter()
            .enumerate()
            .filter(|(i, a)| if *i == 0 { a.signed_in != Some(false) } else { a.signed_in == Some(true) && a.subscription })
            .map(|(_, a)| a)
            .collect();
        let refused = self.refused.lock();
        let free = |a: &&&Account| {
            let refused = session_id
                .and_then(|id| refused.get(&(id.to_string(), a.id.clone())))
                .is_some_and(|r| r.model == model && r.hold.until > now);
            let runs = session_id.map(|id| self.runs_on(id, &a.id, model.as_deref()));
            !refused && a.limits.hold(runs.as_deref(), false, now).is_none()
        };
        usable
            .iter()
            .find(free)
            .or_else(|| usable.iter().find(|a| Some(&a.id) == current.as_ref()))
            .or(usable.first())
            .copied()
            .or(list.first())
            .map_or_else(|| OWN.into(), |a| a.id.clone())
    }

    /// What the user chose for a chat, also while it runs on a stand-in.
    fn choice(&self, session_id: &str) -> Option<Choice> {
        let kept = self.store.setting(&choice_key(session_id)).ok().flatten().and_then(|s| serde_json::from_str(&s).ok());
        kept.or_else(|| self.store.session(session_id).ok().map(|s| Choice { model: s.model, effort: s.effort }))
    }

    /// The model a chat runs on with this account, as far as it is known.
    fn runs_on(&self, session_id: &str, account: &str, model: Option<&str>) -> String {
        let model = model.unwrap_or("default");
        let behind = || self.models.lock().get(&(session_id.to_string(), account.to_string())).cloned();
        if model == "default" { behind().unwrap_or_else(|| model.into()) } else { model.into() }
    }

    /// The account a chat used last, also before a restart.
    fn account_of(&self, session_id: &str) -> Option<String> {
        let live = self.sessions.lock().get(session_id).cloned();
        live.or_else(|| self.store.setting(&session_key(session_id)).ok().flatten())
    }

    /// Forward events to the UI, keeping the limits agents report on the way.
    pub(crate) fn watch(self: &Arc<Self>, sink: crate::Sink) -> crate::Sink {
        let accounts = self.clone();
        Arc::new(move |event| {
            let changed = accounts.observe(&event);
            sink(event);
            if let Some(changed) = changed {
                sink(changed);
            }
        })
    }

    fn observe(&self, event: &Event) -> Option<Event> {
        if let Event::SessionConfig { session_id, config_options } = event {
            let id = self.sessions.lock().get(session_id).cloned()?;
            self.models.lock().insert((session_id.clone(), id), model_name(config_options)?);
            return None;
        }
        let Event::SessionUpdate { session_id, update } = event else { return None };
        let info = update["_meta"].get("_claude/rateLimit")?;
        let id = self.sessions.lock().get(session_id).cloned()?;
        if info["status"] == "rejected" {
            self.rejected.lock().insert(session_id.clone());
        }
        let p = provider("claude").ok()?;
        let accounts = self
            .update(p, |list| {
                if let Some(a) = list.iter_mut().find(|a| a.id == id) {
                    a.limits.observe(info, crate::store::now());
                }
            })
            .ok()?;
        Some(Event::Accounts { provider: p.id.into(), accounts })
    }

    async fn read_limits(&self, p: &Provider, id: &str) -> Option<Limits> {
        limits::read(&self.program(p), &self.env(p, id)).await
    }

    fn hold(&self, p: &Provider, id: &str, model: Option<&str>) -> Option<Hold> {
        self.list(p.id).ok()?.iter().find(|a| a.id == id)?.limits.hold(model, true, crate::store::now())
    }

    async fn status(&self, p: &Provider, id: &str) -> Option<Account> {
        let out = self.run(p, id, p.status).await.ok()?;
        parse_status(id, &out.stdout)
    }

    async fn run(&self, p: &Provider, id: &str, args: &[&str]) -> Result<std::process::Output> {
        let program = self.program(p);
        let mut cmd = crate::env::tokio_command(&program);
        self.env(p, id).apply(&mut cmd);
        cmd.args(args).stdin(Stdio::null()).kill_on_drop(true);
        tokio::time::timeout(Duration::from_secs(20), cmd.output())
            .await
            .map_err(|_| anyhow!("`{program}` took too long to answer"))?
            .with_context(|| format!("could not run `{program}`"))
    }

    /// Create or repair an account's directory: private, with the user's own
    /// conversations and preferences linked in.
    fn prepare(&self, p: &Provider, id: &str) -> Result<()> {
        if id == OWN {
            return Ok(());
        }
        let home = self.home(p, id);
        create_private_dir(&home)?;
        let (own, servers) = self.own_home(p);
        std::fs::create_dir_all(own.join("projects"))?;
        for name in p.shared {
            let (target, link) = (own.join(name), home.join(name));
            if target.exists() && link.symlink_metadata().is_err() {
                symlink(&target, &link)?;
            }
        }
        if let Err(e) = copy_mcp_servers(&servers, &home.join(format!("{}.json", p.default_home))) {
            log::warn!("could not share MCP servers with an account: {e:#}");
        }
        Ok(())
    }

    /// Let the CLI drop the login, confirm it did, then delete the directory.
    /// Links in it are removed, never followed.
    async fn discard(&self, p: &Provider, id: &str) -> Result<()> {
        ensure!(uuid::Uuid::parse_str(id).is_ok(), "not an added account");
        let home = self.home(p, id);
        if !home.exists() {
            return Ok(());
        }
        self.run(p, id, p.logout).await?;
        let after = self.status(p, id).await.ok_or_else(|| anyhow!("could not confirm the sign-out; try again"))?;
        ensure!(after.signed_in == Some(false), "the account is still signed in; try again");
        std::fs::remove_dir_all(&home)?;
        Ok(())
    }

    /// Sign-ins that never finished, e.g. because the app quit meanwhile.
    async fn discard_abandoned(&self, p: &Provider) {
        let Ok(entries) = std::fs::read_dir(self.dir.join(p.id)) else { return };
        for entry in entries.flatten() {
            let id = entry.file_name().to_string_lossy().into_owned();
            let known = self.pending.lock().contains(&id) || self.list(p.id).is_ok_and(|l| l.iter().any(|a| a.id == id));
            if !known && uuid::Uuid::parse_str(&id).is_ok() {
                if let Err(e) = self.discard(p, &id).await {
                    log::warn!("could not remove an unfinished sign-in: {e:#}");
                }
            }
        }
    }
}

fn parse_status(id: &str, stdout: &[u8]) -> Option<Account> {
    let v: Value = serde_json::from_slice(stdout).ok()?;
    let signed_in = v["loggedIn"].as_bool()?;
    let text = |key: &str| v[key].as_str().filter(|_| signed_in).map(str::to_string);
    Some(Account {
        id: id.into(),
        email: text("email"),
        organization: text("orgId"),
        plan: text("subscriptionType"),
        signed_in: Some(signed_in),
        // `oauth_token` is a subscription too: the token from `claude setup-token`.
        subscription: v["authMethod"] == "claude.ai" || v["authMethod"] == "oauth_token",
        limits: Limits::default(),
    })
}

/// The user's MCP servers live in the same file as the login's identity, so
/// that file can't be linked; copy only the servers.
fn copy_mcp_servers(from: &Path, to: &Path) -> Result<()> {
    let read = |path: &Path| -> Result<Value> {
        match std::fs::read(path) {
            Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(json!({})),
            Err(e) => Err(e.into()),
        }
    };
    let servers = |config: &Value| config.get("mcpServers").cloned().unwrap_or_else(|| json!({}));
    let wanted = servers(&read(from)?);
    let mut config = read(to)?;
    if servers(&config) == wanted {
        return Ok(());
    }
    config["mcpServers"] = wanted;
    let temp = to.with_extension("json.suneiro");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    std::io::Write::write_all(&mut options.open(&temp)?, &serde_json::to_vec_pretty(&config)?)?;
    std::fs::rename(&temp, to)?;
    Ok(())
}

fn create_private_dir(path: &Path) -> Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(path)?;
    Ok(())
}

#[cfg(unix)]
fn symlink(target: &Path, link: &Path) -> Result<()> {
    Ok(std::os::unix::fs::symlink(target, link)?)
}

#[cfg(not(unix))]
fn symlink(_: &Path, _: &Path) -> Result<()> {
    bail!("several accounts are not supported on this system yet")
}

fn quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', r"'\''"))
}

fn upgrade(core: &Mutex<Option<Weak<Core>>>) -> Option<Arc<Core>> {
    core.lock().as_ref().and_then(Weak::upgrade)
}

/// Pick the account a chat's agent process starts with. Returns its
/// environment and, when that is another account than before, the move to
/// finish with `arrived` once the agent is ready.
pub(crate) fn start(core: &Mutex<Option<Weak<Core>>>, session_id: &str, agent_id: &str) -> Result<(AccountEnv, Option<Move>)> {
    let (Ok(p), Some(core)) = (provider(agent_id), upgrade(core)) else { return Ok((AccountEnv::default(), None)) };
    let accounts = &core.accounts;
    let id = accounts.choose(p, Some(session_id));
    accounts.prepare(p, &id)?;
    accounts.rejected.lock().remove(session_id);
    let before = accounts.store.setting(&session_key(session_id))?;
    let moving = match before {
        Some(from) if from != id => {
            // Saved before the agent starts, because it reports its own default.
            let choice = accounts.choice(session_id).unwrap_or_default();
            accounts.store.set_setting(&choice_key(session_id), &serde_json::to_string(&choice)?)?;
            Some(Move { from, choice })
        }
        Some(_) => None,
        None => {
            accounts.store.set_setting(&session_key(session_id), &id)?;
            None
        }
    };
    accounts.sessions.lock().insert(session_id.into(), id.clone());
    core.emitter.emit(Event::SessionAccount { session_id: session_id.into(), account_id: id.clone() });
    Ok((accounts.env(p, &id), moving))
}

/// The chat's agent is ready on another account: say so in the conversation,
/// with the limit that caused it and the model if that changed.
pub(crate) fn arrived(core: &Mutex<Option<Weak<Core>>>, session_id: &str, agent_id: &str, moved: Move) -> Result<()> {
    let (Ok(p), Some(core)) = (provider(agent_id), upgrade(core)) else { return Ok(()) };
    let accounts = &core.accounts;
    let Some(id) = accounts.sessions.lock().get(session_id).cloned() else { return Ok(()) };
    let list = accounts.list(p.id)?;
    let label = |id: &str| list.iter().find(|a| a.id == id).map(Account::label);
    let Move { from, choice } = moved;

    let now_on = accounts.store.session(session_id)?.model;
    let kept = choice.model.is_none() || choice.model == now_on;
    if kept {
        accounts.store.set_setting(&choice_key(session_id), "")?;
    }
    let name = |account: &str| accounts.models.lock().get(&(session_id.to_string(), account.to_string())).cloned();
    // After an app restart the old name is unknown; the chosen id still tells.
    let before = name(&from).or_else(|| choice.model.clone().filter(|m| !kept && m != "default"));
    let (model_from, model_to) = match (before, name(&id).or(now_on)) {
        (Some(before), Some(after)) if before != after => (Some(before), Some(after)),
        _ => (None, None),
    };

    let hold = accounts.refused.lock().get(&(session_id.to_string(), from.clone())).filter(|r| r.model == choice.model).map(|r| r.hold.clone());
    let ran = accounts.runs_on(session_id, &from, choice.model.as_deref());
    let open = || list.iter().find(|a| a.id == from)?.limits.hold(Some(&ran), false, crate::store::now());
    let hold = hold.filter(|h| h.until > crate::store::now()).or_else(open);
    accounts.store.set_setting(&session_key(session_id), &id)?;
    core.emitter.emit(Event::AccountSwitched {
        session_id: session_id.into(),
        from: label(&from),
        to: label(&id).unwrap_or_default(),
        limit: hold.as_ref().map(|h| h.label.clone()),
        resets_at: hold.map(|h| h.until),
        model_from,
        model_to,
        ts: crate::store::now(),
    });
    Ok(())
}

/// The user picked an effort: that is the choice from now on.
pub(crate) fn chose(store: &Store, session_id: &str, config: &Value, config_id: &str, value: &Value) -> Result<()> {
    let key = choice_key(session_id);
    let Some(mut kept) = store.setting(&key)?.and_then(|s| serde_json::from_str::<Choice>(&s).ok()) else { return Ok(()) };
    let is = |option: Option<&Value>| option.is_some_and(|o| o["id"] == config_id);
    if is(crate::catalog::effort_option(config)) {
        kept.effort = value.as_str().map(str::to_string);
        store.set_setting(&key, &serde_json::to_string(&kept)?)?;
    }
    Ok(())
}

/// The user picked a model, so nothing else waits to come back. Returns what did.
pub(crate) fn picked(store: &Store, session_id: &str) -> Result<Option<String>> {
    let kept = store.setting(&choice_key(session_id))?.filter(|kept| !kept.is_empty());
    if kept.is_some() {
        store.set_setting(&choice_key(session_id), "")?;
    }
    Ok(kept)
}

pub(crate) fn unpicked(store: &Store, session_id: &str, kept: Option<String>) -> Result<()> {
    kept.map_or(Ok(()), |kept| store.set_setting(&choice_key(session_id), &kept))
}

/// Another agent takes over the chat: what it reports isn't about this account.
pub(crate) fn left(core: &Mutex<Option<Weak<Core>>>, session_id: &str) {
    if let Some(core) = upgrade(core) {
        core.accounts.sessions.lock().remove(session_id);
    }
}

/// Before a turn: whether the chat's running process belongs to an account
/// that was signed out or is no longer the one to use.
pub(crate) fn should_move(core: &Mutex<Option<Weak<Core>>>, session_id: &str, agent_id: &str) -> bool {
    let (Ok(p), Some(core)) = (provider(agent_id), upgrade(core)) else { return false };
    core.accounts.rejected.lock().remove(session_id);
    let current = core.accounts.sessions.lock().get(session_id).cloned();
    current.is_some_and(|current| current != core.accounts.choose(p, Some(session_id)))
}

/// After a failed turn: whether the account is at a limit and another one can
/// take over. The agent has to say so, and the provider's own numbers have to
/// confirm which limit it is and until when.
pub(crate) async fn should_continue(core: &Mutex<Option<Weak<Core>>>, session_id: &str, agent_id: &str, now_on: Option<String>, result: &Result<Value>) -> bool {
    let Err(error) = result else { return false };
    let (Ok(p), Some(core)) = (provider(agent_id), upgrade(core)) else { return false };
    let accounts = &core.accounts;
    let rejected = accounts.rejected.lock().contains(session_id);
    if !is_plan_refusal(error, rejected) || accounts.list(p.id).map_or(0, |l| l.len()) < 2 {
        return false;
    }
    let Some(id) = accounts.sessions.lock().get(session_id).cloned() else { return false };
    let runs = accounts.runs_on(session_id, &id, now_on.as_deref());
    let mut hold = accounts.hold(p, &id, Some(&runs));
    if hold.is_none() {
        let fresh = accounts.read_limits(p, &id).await;
        if let Some(fresh) = fresh {
            if let Ok(list) = accounts.update(p, |list| {
                if let Some(a) = list.iter_mut().find(|a| a.id == id) {
                    a.limits.replace(fresh);
                }
            }) {
                core.accounts_changed(p, list);
            }
        }
        hold = accounts.hold(p, &id, Some(&runs));
    }
    let Some(hold) = hold else { return false };
    let model = accounts.choice(session_id).and_then(|c| c.model);
    accounts.refused.lock().insert((session_id.to_string(), id.clone()), Refusal { model, hold });
    accounts.choose(p, Some(session_id)) != id
}

/// Stop a chat's agent process without reporting it as a crash; the next
/// connect resumes the same conversation.
pub(crate) async fn disconnect(transport: &Mutex<Option<Arc<AcpConnection>>>, conn: &tokio::sync::Mutex<Option<Arc<AcpConnection>>>) {
    let mut conn = conn.lock().await;
    transport.lock().take();
    if let Some(conn) = conn.take() {
        conn.kill();
    }
}

impl Core {
    /// The account each started chat uses, by session id.
    pub fn session_accounts(&self) -> HashMap<String, String> {
        self.accounts.sessions.lock().clone()
    }

    fn accounts_changed(&self, p: &Provider, accounts: Vec<Account>) -> Vec<Account> {
        *ONE_OFF.write() = Some(self.accounts.env(p, &self.accounts.choose(p, None)));
        self.emitter.emit(Event::Accounts { provider: p.id.into(), accounts: accounts.clone() });
        accounts
    }

    /// Ask the provider's CLI who is signed in and what the limits are, for
    /// every account.
    pub async fn refresh_accounts(&self, id: &str) -> Result<Vec<Account>> {
        let p = provider(id)?;
        self.accounts.discard_abandoned(p).await;
        let mut checks = tokio::task::JoinSet::new();
        for account in self.accounts.list(id)? {
            let accounts = self.accounts.clone();
            checks.spawn(async move {
                let status = accounts.status(p, &account.id).await?;
                let limits = if status.signed_in == Some(true) { accounts.read_limits(p, &account.id).await } else { Some(Limits::default()) };
                Some((status, limits))
            });
        }
        let found: Vec<(Account, Option<Limits>)> = checks.join_all().await.into_iter().flatten().collect();
        let accounts = self.accounts.update(p, |list| {
            for (new, limits) in found {
                let Some(old) = list.iter_mut().find(|a| a.id == new.id) else { continue };
                // Keep the label of a login that expired, so it can be told apart.
                let label = (old.email.take(), old.organization.take());
                let known = std::mem::take(&mut old.limits);
                // The same directory can be signed in to another account.
                let same = label.0 == new.email && label.1 == new.organization;
                *old = new;
                if same {
                    old.limits = known;
                }
                // No answer keeps the last known numbers with their time.
                if let Some(limits) = limits {
                    old.limits.replace(limits);
                }
                if old.signed_in == Some(false) && old.id != OWN {
                    (old.email, old.organization) = label;
                }
            }
        })?;
        Ok(self.accounts_changed(p, accounts))
    }

    /// Prepare a sign-in: a new account, or `existing` when its login expired.
    pub fn begin_sign_in(&self, id: &str, existing: Option<&str>) -> Result<SignIn> {
        let p = provider(id)?;
        let account = match existing {
            Some(existing) => {
                ensure!(self.accounts.list(id)?.iter().any(|a| a.id == existing), "that account was removed");
                existing.to_string()
            }
            None => uuid::Uuid::new_v4().to_string(),
        };
        let program = quote(&self.accounts.program(p));
        if account == OWN {
            return Ok(SignIn { id: account, command: format!("{program} {}", p.login) });
        }
        self.accounts.prepare(p, &account)?;
        self.accounts.pending.lock().push(account.clone());
        let unset: String = p.clear_env.iter().map(|key| format!("-u {key} ")).collect();
        let home = quote(&self.accounts.home(p, &account).to_string_lossy());
        Ok(SignIn { id: account, command: format!("env {unset}{}={home} {program} {}", p.home_env, p.login) })
    }

    /// The sign-in terminal closed: keep the account if the login worked.
    pub async fn finish_sign_in(&self, id: &str, account: &str) -> Result<Vec<Account>> {
        let p = provider(id)?;
        if self.accounts.list(id)?.iter().any(|a| a.id == account) {
            self.accounts.pending.lock().retain(|a| a != account);
            return self.refresh_accounts(id).await;
        }
        ensure!(self.accounts.pending.lock().iter().any(|a| a == account), "that sign-in is no longer open");
        let status = self.accounts.status(p, account).await;
        let problem = match &status {
            Some(a) if a.signed_in != Some(true) => Some("The sign-in was not completed, so no account was added.".to_string()),
            Some(a) if !a.subscription => Some("This login is not a subscription, so it was not added.".to_string()),
            Some(a) => self
                .accounts
                .list(id)?
                .iter()
                .find(|b| b.signed_in == Some(true) && b.email.is_some() && b.email == a.email && b.organization == a.organization)
                .map(|b| format!("{} is already in the list.", b.label())),
            None => Some("Claude Code did not answer, so the account was not added.".to_string()),
        };
        if let Some(problem) = problem {
            let discarded = self.accounts.discard(p, account).await;
            self.accounts.pending.lock().retain(|a| a != account);
            discarded?;
            bail!(problem);
        }
        let accounts = self.accounts.update(p, |list| list.extend(status))?;
        self.accounts.pending.lock().retain(|a| a != account);
        self.accounts_changed(p, accounts);
        self.refresh_accounts(id).await
    }

    /// Save the user's order. `ids` must name every account exactly once.
    pub fn order_accounts(&self, id: &str, ids: &[String]) -> Result<Vec<Account>> {
        let p = provider(id)?;
        let list = self.accounts.list(id)?;
        let unique: std::collections::HashSet<&String> = ids.iter().collect();
        ensure!(
            ids.len() == list.len() && unique.len() == ids.len() && list.iter().all(|a| unique.contains(&a.id)),
            "the accounts changed meanwhile; try again"
        );
        let accounts = self.accounts.update(p, |list| list.sort_by_key(|a| ids.iter().position(|id| *id == a.id)))?;
        Ok(self.accounts_changed(p, accounts))
    }

    /// Sign an account out through its CLI and forget it. The user's own CLI
    /// login stays in the list as "not signed in".
    pub async fn sign_out_account(&self, id: &str, account: &str) -> Result<Vec<Account>> {
        let p = provider(id)?;
        ensure!(self.accounts.list(id)?.iter().any(|a| a.id == account), "that account was already removed");
        let busy = self.session_accounts().iter().any(|(s, a)| a == account && self.agents.is_running(s));
        ensure!(!busy, "A chat is working on this account. Stop it or wait until it is done.");
        if account == OWN {
            self.accounts.run(p, account, p.logout).await?;
            return self.refresh_accounts(id).await;
        }
        self.accounts.discard(p, account).await?;
        let accounts = self.accounts.update(p, |list| list.retain(|a| a.id != account))?;
        Ok(self.accounts_changed(p, accounts))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_reads_labels_and_tells_a_subscription_from_an_api_key() {
        let a = parse_status("x", br#"{"loggedIn":true,"authMethod":"claude.ai","email":"a@b.c","orgId":"o","subscriptionType":"max"}"#).unwrap();
        assert_eq!((a.email.as_deref(), a.plan.as_deref(), a.signed_in, a.subscription), (Some("a@b.c"), Some("max"), Some(true), true));
        assert!(!parse_status("x", br#"{"loggedIn":true,"authMethod":"api_key"}"#).unwrap().subscription);
        assert!(parse_status("x", br#"{"loggedIn":true,"authMethod":"oauth_token"}"#).unwrap().subscription, "a setup token is a subscription");
        let out = parse_status("x", br#"{"loggedIn":false,"authMethod":"none","email":"stale@b.c"}"#).unwrap();
        assert_eq!((out.signed_in, out.email), (Some(false), None));
        assert!(parse_status("x", b"not json").is_none(), "no answer is not a sign-out");
    }

    #[test]
    fn mcp_servers_are_copied_without_touching_the_identity() {
        let dir = tempfile::tempdir().unwrap();
        let (from, to) = (dir.path().join("own.json"), dir.path().join("account.json"));
        std::fs::write(&from, r#"{"oauthAccount":{"email":"own"},"mcpServers":{"docs":{"command":"x"}}}"#).unwrap();
        std::fs::write(&to, r#"{"oauthAccount":{"email":"second"},"keep":1}"#).unwrap();
        copy_mcp_servers(&from, &to).unwrap();
        let v: Value = serde_json::from_slice(&std::fs::read(&to).unwrap()).unwrap();
        assert_eq!(v["oauthAccount"]["email"], "second");
        assert_eq!(v["mcpServers"]["docs"]["command"], "x");
        assert_eq!(v["keep"], 1);
    }

    #[test]
    fn paths_are_quoted_for_the_sign_in_shell() {
        assert_eq!(quote("/a b/it's"), r"'/a b/it'\''s'");
    }
}
