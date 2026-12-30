# Suneiro

<img src="apps/desktop/public/suneiro-mark.svg" alt="Suneiro" width="72" height="72" />

Run Claude Code, Codex and OpenCode in parallel workspaces, review their changes and ship PRs from one desktop app. Each local workspace has its own git checkout; chats within that workspace share its files.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/workspace-dark.png" />
  <img src="docs/screenshots/workspace-light.png" alt="A Suneiro workspace: the agent chat on the left, the diff of its changes on the right" />
</picture>

Local tasks use the agent CLIs you already have and the subscriptions you're already signed in to (Claude Pro/Max, ChatGPT), without uploading those logins. Local execution remains free and account-free. Optional cloud tasks connect explicitly to [Suneiro Cloud](docs/CLOUD.md); desktop cloud tokens stay in the OS credential store. A public hosted cloud service is not provisioned by this repository.

## Features

- **Workspaces**: every task gets its own git worktree and branch, created from the latest upstream base branch. The branch is renamed after the task (`suneiro/fix-login-bug`) until it's pushed. Start from scratch, from an existing branch, or from a pull request (⇧⌘N).
- **Optional cloud backend**: choose Local or Cloud for a new task. With Suneiro Cloud, cloud work and pending questions live on the server and do not stop when the desktop disconnects. Available agents/models and remote review actions follow server capabilities; local terminals and editor paths are never substituted for cloud execution. [Setup and safety contract](docs/CLOUD.md).
- **Agents over ACP**: Claude Code, Codex and OpenCode share one interface through the [Agent Client Protocol](https://agentclientprotocol.com). Available models, tools and controls depend on the connected agent and its version. Live steering follows negotiated capabilities; otherwise “Send now” interrupts the current turn. Image input also depends on the selected model.
- **Chat**: attach screenshots (paste, pick or drop), `@`-mention files, `/` commands, queue or steer follow-ups, recall earlier prompts with ↑, find in chat (⌘F), and restore the workspace's files to how they were before any message (checkpoints, with undo).
- **Related chats**: persistent parent, child and sibling conversations, collapsible trees, breadcrumbs and descendant activity. Related chats can use different workspaces in the same repository; shared-workspace chats share files. Nesting defaults to four levels and can be configured.
- **Agent questions**: answer the agent's questions directly in chat. Pick options, add a note or type an answer, then submit when ready. Questions are never answered automatically.
- **Work together through chat**: ask an agent to start a related task where its adapter supports the local delegation tools, or open a child chat yourself. Results appear as compact chat updates with a link to the conversation. Isolated agent tasks start from a committed revision; chats in one workspace share files. [Delegation and limitations](docs/delegation.md).
- **Review**: inspect syntax-highlighted diffs, mark files viewed, send line comments back to the agent and discard individual file changes. The sidebar shows each workspace's `+/−` lines.
- **Stay in sync**: see when the base branch moved on and merge it in with one click; conflicts can be handed to the agent.
- **Ship**: create a PR (with an AI-written title and description if you like), push with generated commit messages, view CI checks, "fix failing checks", merge, and archive merged workspaces.
- **Terminals**: per-workspace shells and a one-click `run` script, with clickable links and an "open" button for the dev server it starts. Each workspace gets its own `SUNEIRO_PORT` range.
- **Settings**: detects installed agents and their login status, installs or signs in through an embedded terminal; per-repository setup/run/archive scripts and files to copy; default models, branch prefix, workspaces folder, editor and theme. ⌘/ lists all shortcuts.

## Requirements

- macOS (Linux and Windows are planned; the core is platform-neutral)
- Rust 1.85+, Node 22+, pnpm
- `git`, and optionally `gh`, signed in with `gh auth login` (to list and clone your GitHub repositories, private ones too, and for PRs)
- At least one agent: `claude`, `codex` or `opencode`. The Claude and Codex ACP adapters run via `npx`.

## Development

```sh
pnpm install
pnpm dev           # Tauri app with hot reload
pnpm test          # Rust tests (core, including a scripted ACP agent)
pnpm typecheck
pnpm --filter desktop test # Chat/cloud state and UI contract tests
pnpm build         # Suneiro.app + .dmg in target/release/bundle
```

UI-only work: run `pnpm --filter desktop dev` and open http://localhost:1420. In a plain browser, a fake backend (`src/dev/mock.ts`) streams scripted agent output. It is only loaded in dev mode. `PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs node scripts/chat-first-smoke.mjs` checks the chat interface, explicit question submission, related-chat results and desktop layouts against that mock.

Real end-to-end smoke test against your installed agents:

```sh
cargo run -p suneiro-core --example detect                 # what Suneiro sees
cargo run -p suneiro-core --example e2e -- /path/to/repo claude
```

Agent-specific verification and limitations: [Claude](docs/claude.md), [Codex](docs/codex.md), [OpenCode](docs/OPENCODE.md). Live tests use your installed CLI and existing login; account limits still apply. ACP timeouts never automatically replay a prompt or replace a saved conversation.

## Repository config: `suneiro.json`

Optional, committed at the repo root:

```json
{
  "scripts": {
    "setup": "pnpm install",
    "run": "pnpm dev",
    "archive": "docker compose down"
  },
  "copy": [".env", ".env.local"]
}
```

`setup` runs in each new worktree (output appears in the Setup tab). `archive` runs when a workspace is archived, for example to stop its services; the workspace's folder stays as it is, with uncommitted and ignored files, and restoring shows it again. 30 days after archiving, Suneiro deletes a workspace that it made itself, unless it holds work that isn't in the main branch ([docs/ARCHIVE.md](docs/ARCHIVE.md)). `copy` brings gitignored files over from the main checkout. Scripts and workspace terminals get `SUNEIRO_ROOT_PATH`, `SUNEIRO_WORKSPACE_NAME`, `SUNEIRO_WORKSPACE_PATH` and `SUNEIRO_PORT` (the first of 10 ports reserved for the workspace, so dev servers of parallel workspaces don't collide).

Configuration is read from `suneiro.json`, then legacy `runner.json`, then `conductor.json` (first readable, valid file wins), then Conductor's `.conductor/settings.toml` (with `.conductor/settings.local.toml` overriding it per script). `RUNNER_*` and `CONDUCTOR_*` remain aliases for the `SUNEIRO_*` script variables. The same settings can also be made per repository in Settings → Repositories; a committed file takes precedence per script.

## Importing from Conductor

When Conductor is installed, Suneiro offers **Import from Conductor** (first-run hint, Add repository menu, ⌘K, Settings → Import). It lists the worktrees in `~/conductor/workspaces`, grouped by repository, with branch, title, chat count and last activity from Conductor's database. Imported workspaces point at the existing worktree: no new checkout, no branch change, uncommitted work stays. Repository scripts from Conductor's database are copied into Settings → Repositories when the repo has none; `conductor.json` and `.conductor/settings.toml` are read as they are. Up to 20 recent chats per workspace come along as history (agents start a new conversation when you continue). Importing again skips what is already in Suneiro.

Conductor's data is only ever read: its database is opened read-only and `immutable`, worktrees are inspected through their files without running git, and archiving an imported workspace in Suneiro only hides it, leaving the worktree in place. Details and limits: [docs/conductor-import.md](docs/conductor-import.md).

## Error reports

Release builds send error reports to the Suneiro developers through [PostHog Error Tracking](https://posthog.com/error-tracking): Rust panics, uncaught UI errors and webview crashes, with the stack trace, app version and OS. Reports are anonymous (no account or install ID, no IP-based location), mask your home folder, and never include prompts, chats, code or files. Turn them off in Settings → Privacy. Details: [docs/ERROR_REPORTS.md](docs/ERROR_REPORTS.md).

## Upgrading from Runner

Suneiro reuses an existing Runner database and attachments in place, keeping saved repositories, sessions, settings and workspace paths. New installations use `com.suneiro.desktop` / `suneiro.sqlite`, with workspaces under `~/suneiro/workspaces` and a `suneiro/` branch prefix. Existing custom settings are preserved. Checkpoint refs and archive keys retain their internal legacy namespace for compatibility.

## Brand assets

The source mark is `apps/desktop/public/suneiro-mark.svg`. Run `pnpm icons` after editing it to regenerate the app icon and all desktop bundle formats. Light mode uses white and neutral gray surfaces with ink-blue accents, alongside a matching dark theme; see [DESIGN.md](apps/desktop/DESIGN.md).

## Architecture

```
apps/desktop/src          React 19 UI (zustand, TanStack Virtual, xterm.js)
apps/desktop/src-tauri    Thin Tauri 2 bindings: commands + event channel
crates/core               Everything else, UI-agnostic:
  acp.rs                  JSON-RPC/ACP client over agent stdio
  agent.rs                Local sessions: spawn, resume, prompt, permissions, config
  backend.rs / cloud/     Task dispatch, cloud HTTP client, native auth, sequenced cache
  git.rs / forge.rs       git worktrees & diffs / GitHub via `gh`
  pty.rs                  Terminals (portable-pty)
  store.rs                SQLite (WAL), batched append-only transcript log
  setup.rs                Agent detection + settings
```

Performance notes:

- Core events are buffered and flushed to the UI once per frame over a single Tauri channel.
- Each session's transcript is folded incrementally, and only changed rows re-render.
- The transcript and diff are virtualized.
- Terminals live outside React, so switching workspaces never recreates them.
- Streamed chunks are merged before they're written to SQLite.

## Keyboard

| | |
|---|---|
| ⌘K | Command palette |
| ⌘N | New task |
| ⌘T / ⌘W | New chat / close chat |
| ⌘⇧[ / ⌘⇧] | Previous / next chat |
| ⌘1–9 | Go to task |
| ⌘O | Open workspace in editor |
| ⇧⌘O | Add repository |
| ⌘, | Settings |
| Enter / ⇧Enter | Send (queues while the agent works) / newline |
| ⌘Enter / Ctrl+Enter | Send now instead of after this turn, where that is offered |
| @ | Mention a file |
| Esc | Stop agent |
| ⇧Tab | Toggle plan mode / auto-accept |

## License

Apache-2.0

## Releases and updates

Suneiro updates itself in the background and applies the new version on the next restart. How releases are built, signed and published: [docs/RELEASING.md](docs/RELEASING.md).
