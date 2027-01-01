# MCP servers

Suneiro keeps its own list of MCP servers. Every task can use them, whatever agent it runs on. An agent's own MCP
configuration stays as it is: Suneiro shows it and never changes it. There are two lists, one on the Mac and one in
Suneiro Cloud. They are separate and nothing is copied between them.

## Where each list is

| | Mac | Cloud |
|---|---|---|
| List | SQLite, `settings` key `mcp_servers` (`crates/core/src/mcp.rs`) | the account's state in the cloud API |
| Address and values | OS keychain, service `com.suneiro.desktop.mcp`, one entry per server; an edit makes a new one, and the old one goes once the list is stored | the same state, encrypted with the key that seals provider keys |
| Used by | every new or resumed task on this Mac | every cloud task of the account |
| Managed in | Settings of the Mac app | Settings of the cloud app |

The list holds only what the page shows: name, kind, the host or the program, the names of the headers or variables, and
whether it is on.

## Secrets

- **Write-only.** A token can be in a header, an environment value, a URL or an argument. So the whole address (URL or
  command line) and every value are secret. No command or route returns them. To edit, a field left empty keeps what is saved.
- **Not sent elsewhere by an edit.** With a new host or program, saved values have to be entered again.
- **Never logged** and never in an event, an error report or a chat. An agent's configuration file that can't be read is
  named without the parser's message, which can quote the file.
- **Not in what an agent sends or prints** (`crates/core/src/hidden.rs`). An agent can quote a server's entry at any time,
  for example in a warning about a slow start. So the app replaces these with `[hidden]` where it reads the agent's output,
  before it is shown, stored or given to the chat that delegated the task:
  - in errors, the agent's last output and every tool that failed: the address after the host, all arguments and all values;
  - in untyped text, including assistant replies, mask whole configured private literals. Headers and unknown environment settings are private regardless of length. Recognized NODE_ENV modes and numeric RETRIES remain readable in ordinary text. Neither server names nor message IDs choose the filter. ACP can carry a warning and an ordinary reply in identical frames; only the matching literal is masked, never the whole reply.

  A model that read a value itself and writes it
  in small pieces is not covered.
- **Never given to the model.** On the Mac the agent's own process gets the values, as with its own servers, because it
  makes the connection. It runs as the user, so this is no barrier against a command that looks for them. In the cloud the
  agent doesn't get them at all: it connects to a relay in the task's supervisor, which adds the address and headers.

## Kinds of server

- **Mac: remote (Streamable HTTP) and local command.** All three agents take both through ACP. SSE is left out: it is
  deprecated, and Codex doesn't take it. Remote needs HTTPS, except on this machine, and no `#` part.
- **Cloud: remote only.** A local command would run beside the agent with its secrets in reach, and needs programs the
  machine may not have. Only public addresses, which the relay checks when it connects.
- **Cloud tasks that run on the account's own provider key** have no relay and so no MCP servers. None are offered today.
- Sign-in with OAuth is not part of this: remote servers take a token in a header.

## How tasks get them

`Agents::connect` adds the servers that are on to `mcpServers` of `session/new`, `session/resume` and `session/load`. Agents
read them only at startup, so on the Mac after a change the next message restarts an idle chat's agent and resumes its conversation with the same model. In the cloud the task's supervisor asks for the list when the agent starts and before every turn: a server that is off or removed is
gone with the next turn, a new one comes with new tasks and after a pause. Model discovery, titles, restricted reviewers and Root don't get them. Names are unique, and `suneiro…` is reserved.
Where an agent has a server of the same name itself, the agent decides which of the two it uses.

## The agents' own servers (Mac)

Read from files for display. Nothing is started and no network is used. An entry
that the agent couldn't use (each has its own form), or a command that is more than a program, is left out. Only name, host or program, and on/off leave the core.

| Agent | The user's | A repository's |
|---|---|---|
| Claude Code | `.claude.json` (`CLAUDE_CONFIG_DIR`, else home), also its entries per project | `.mcp.json` |
| Codex | `config.toml` (`CODEX_HOME`, else `~/.codex`) | `.codex/config.toml` |
| OpenCode | `opencode.json`, `opencode.jsonc`, `config.json` in `~/.config/opencode` | `opencode.json`, `opencode.jsonc` |

Another agent needs one more row in `HARNESSES`. Servers from plugins or an account's connectors aren't in these files,
and the page says so.

## The page

A section *MCP servers* in Settings, built like the agent cards: one row per server with name, host or program, switch,
*Edit* and *Remove*; *Add server* opens a form in place. On the Mac, *From your agents* follows, per agent and read-only.
The cloud app shows only its own list and the form without the choice of a kind.

## Checks

`cargo test -p suneiro-core mcp` covers storage, secrets, the agents' files and the restart after a change. Real agents, both
kinds of server, and the removal: `cargo run -p suneiro-core --example mcp -- <repo> claude|codex|opencode`.
