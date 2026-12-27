# AGENTS.md

Guidance for AI coding agents (and humans) working in this repository. `CLAUDE.md` is a symlink to this file, so edit this one.

## Project

Suneiro is a desktop app that runs coding agents (Claude Code, Codex, OpenCode) in parallel. Each task gets its own git worktree, and the app handles chat, diff review, PRs and terminals. It's similar to conductor.build.

- **Goals:** a fast, efficient, chat-first UI; macOS first, but keep Linux and Windows possible; open source with paid add-ons later. Keep built-in agents, related chats, ordinary model selection, user-filled questions and human diff/PR review. Do not add agent profiles, context-handoff builders, custom reviewers or advanced workflow consoles.
- **Local agents run on the user's own logins** (Claude subscription, ChatGPT, OpenCode auth). Local CLI credentials never upload implicitly. Optional cloud tasks run through Phantom on Ploy; connecting a cloud account/provider is separate explicit consent. Desktop cloud credentials live only in the OS credential store, never settings, SQLite, frontend storage or logs. Provider subscription support must use an approved official flow; API keys are not described as subscriptions. Exception, by the owner's decision of 25 Dec 2026: the Root prototype may send a user's own Claude plan token to the cloud API, for accounts the cloud allows. This claims no approval by Anthropic.
- **One protocol for all agents:** every agent speaks the Agent Client Protocol (ACP) over stdio. Claude and Codex run through adapters (`@agentclientprotocol/claude-agent-acp`, `@agentclientprotocol/codex-acp`); OpenCode is native (`opencode acp`).
- **Runtime reliability:** ACP startup/session establishment requests time out after 60s, control requests after 30s, and writes after 10s; `session/prompt` has no turn-duration limit. Cancellation allows 5s for graceful completion before killing the connection. Timeout/disconnect never replays a prompt or replaces a saved conversation with a new one. Drain ordered incoming notifications before recording turn usage. Fault coverage: `cargo test -p suneiro-core --test acp_transport --test runtime_reliability`.
- **A message sent "now" without live steering** (`steer_with`) stops the turn and goes out in its place. `hand_over` in `agent.rs` is the only place that decides between it and a user's Stop: before it the Stop takes the message back (`TakenBack`; it was never in the chat, and the app lists it as not sent), after it the Stop stops the message's own turn. The turn it replaced ends with `forMessage`, which is no Stop: only a Stop by the user or a failed turn holds waiting messages. Tests: `cargo test -p suneiro-core --test stop_takes_back`, `src/dev/desktop-queue.test.mjs`.

## Layout

```
crates/core/              Rust core, UI-agnostic (no Tauri dependency)
  src/acp.rs              JSON-RPC/ACP client over agent stdio
  src/agent.rs            Agent sessions: spawn, resume, prompt, permissions,
                          plan/auto-accept mode mapping, auto titles
  src/git.rs              git CLI wrappers: worktrees, changed files, diffs
  src/forge.rs            GitHub via the `gh` CLI (PR list/create/merge, PR details
                          and images for the PR tab); `Core` polls `gh pr list`
                          once per repo and emits WorkspacePr
  src/pty.rs              Terminals (portable-pty)
  src/events.rs           `Event`: everything the core reports to the UI
  src/store.rs            SQLite (WAL); batched, chunk-merged transcript log
  src/storage.rs          Data-dir resolution; reuses legacy Runner data in place
  src/setup.rs            Agent detection (installed / signed in) + Settings
  src/title.rs            Quick heuristic titles + Haiku summaries via `claude -p`
  src/catalog.rs          Per-agent model/effort catalog, discovered from ACP
                          configOptions (short discovery session or live sessions)
  src/opencode.rs         Native OpenCode readiness and advertised-control validation;
                          deterministic fixtures and opt-in smoke: docs/OPENCODE.md
  src/root.rs, root/      Root chat: one per user above all projects; its tools, notes from
                          chats and what it may do without asking (docs/ROOT.md)
  src/verification.rs     Internal revision-bound checks and workspace locks (no desktop setup UI)
  src/review.rs           Legacy restricted-session safety and guarded core integration
  src/workspace.rs        Repo config (suneiro.json / runner.json / conductor.json merged with
                          per-repo app settings), script env, workspace naming
  src/accounts.rs         Several logins per provider: order, sign-in, choice per chat
  src/recent.rs           "Recents" for Add repository, from Claude/Codex history
  src/conductor.rs        Read-only Conductor import: worktree scan, immutable DB reads,
                          chat transcripts (docs/conductor-import.md). Never write to
                          ~/conductor or Conductor's app data

  src/attachments.rs      Images attached to prompts, copied into the data dir
  src/usage.rs            Cost of usage rows: agent-reported, or estimated from
                          tokens with built-in catalog prices (models.dev list prices)
  src/env.rs              Login-shell env capture (GUI apps lack the user's PATH)
  src/lib.rs              `Core`: the API the app calls (workspace lifecycle:
                          create -> archive (worktree removed, branch kept) -> restore;
                          `activity()` = running agents / busy workspaces)
  tests/                  Integration tests with a scripted fake ACP agent
                          (fake_agent.mjs), workspace lifecycle, GitHub e2e
  examples/               detect.rs, e2e.rs, catalog.rs, preset.rs, ask.rs, steer.rs,
                          usage.rs, image.rs (real agents), recent.rs, title.rs, pr.rs
apps/desktop/src-tauri/   Thin Tauri 2 layer: commands + one batched event channel;
                          src/updater.rs = update check, install on confirm;
                          src/error_reports.rs = PostHog error tracking; release symbol uploads: scripts/posthog-symbols.mjs
apps/desktop/src/         React 19 UI
  lib/api.ts              Typed wrappers for every command + event types, via the transport
  lib/transport.ts        Transport seam: tauriTransport (desktop) / web/phantomTransport.ts (web)
  lib/platform.ts         Native shim (openUrl, dialogs, notifications, badge, menu/update, drops):
                          platformDesktop.ts / web/platformWeb.ts. No component imports @tauri-apps/*
  lib/phantomEvents.ts    TS port of cloud/cache.rs event normalization (web); keep in sync
  lib/web/                Web build: Phantom transport, PKCE sign-in, GitHub revisions, boot (docs/WEB.md)
  lib/store.ts            zustand store; handleEvents folds core events per frame
  lib/transcript.ts       Pure reducer: ACP updates -> transcript items
  lib/questions.ts        Normalizes agent question schemas for QuestionCard
  lib/mentions.ts         @-mention file lookup in the composer
  lib/diff.ts, highlight.ts  Line diffs + highlight.js for edit previews and diffs
  lib/models.tsx          Agent names/icons, model label formatting
  lib/reorder.ts, resize.ts  Pointer drag-to-reorder and panel resizing
  components/             Sidebar, Home (all workspaces, archive/restore),
                          WorkspaceView (chat tabs), Chat, ToolCallCard,
                          QuestionCard, ChangesPanel, TerminalPanel, PrActions,
                          PrView, SyncBadge, CommandPalette (⌘K), Shortcuts,
                          AddRepoMenu (folder / clone / recents),
                          NewWorkspaceDialog (from branch or PR), Insights
                          (cost/tokens), UpdateToast, Settings, ModelSettings,
                          RepoSettings, ...
  dev/mock.ts             Fake backend for running the UI in a plain browser
scripts/                  bump.mjs (`pnpm bump`), generate-icons.mjs (`pnpm icons`)
apps/desktop/DESIGN.md    Brand palette and UI design rules
apps/desktop/PRODUCT.md   Product purpose, users and tone
docs/                     RELEASING.md, README screenshots
.github/workflows/        release.yml (signed, notarized releases on `v*` tags),
                          nightly.yml (daily minor release if main has new commits)
```

## Agent testing costs

- For local Claude, Codex, OpenCode and other real-agent smoke or integration tests, explicitly select a lightweight, inexpensive model. Never inherit an expensive flagship/default model merely for testing.
- Suitable examples are Sonnet 5, Gemini 3.8 Flash or GPT 6 Luna **when actually available**. Discover supported model IDs from the current CLI/provider catalog and choose an equivalent low-cost model if those examples are unavailable; do not hard-code assumed model names.
- Never silently fall back to a costly flagship. Ask the user first if an expensive model is genuinely required or no suitable low-cost model is available.
- Prefer deterministic fake-agent fixtures when real inference is unnecessary. This policy applies to local, sandbox and end-to-end agent tests; it does not change the product's user-selected model defaults.
- Isolated integration tests must bind and verify every actual database/cache configuration variable before importing clients. Container readiness alone does not bind the test process. In Ploy, `REDIS_URL` does not select the cache: explicitly pin `EDGE_REDIS_*`, `REDIS_*` and `REDIS_STREAMS_*` host/port/password families as well as `DATABASE_URL`; never fall through to inherited/shared development targets.

## Commands

```sh
pnpm install
pnpm dev                                   # run the app (Tauri + Vite, hot reload)
cargo test --workspace                     # Rust tests
cargo clippy --workspace --all-targets     # must stay warning-free
pnpm typecheck                             # TypeScript
pnpm --filter desktop test                 # Chat/cloud store and UI contract tests (tsx)
pnpm build                                 # Suneiro.app + .dmg
pnpm bump 0.2.0                            # set the version everywhere; then tag v0.2.0 to release (docs/RELEASING.md)
pnpm --filter desktop dev                  # UI only; open http://localhost:1420 (uses dev/mock.ts)
pnpm --filter desktop build --mode web     # web app (cloud tasks only) in apps/desktop/dist-web (docs/WEB.md)
pnpm --filter desktop build:web:production # app.suneiro.com build (api.cloud.suneiro.com); root ploy.yaml deploys it (docs/WEB.md)
cargo run -p suneiro-core --example detect  # what agent CLIs/logins Suneiro sees
cargo run -p suneiro-core --example claude_smoke -- --check  # read-only Claude/Node/npx diagnostics; --catalog checks actual ACP startup; --run opts into billed fixture turns (docs/claude.md)
cargo run -p suneiro-core --example e2e -- <repo> claude   # real end-to-end run
# Real GitHub PR/checks e2e (opens, merges and closes PRs on a private fixture repo whose CI fails if a `FAIL` file exists):
SUNEIRO_E2E_GH_REPO=steebchen/runner-e2e-test cargo test -p suneiro-core --test github_e2e -- --ignored --nocapture
```

## Architecture rules

- **Keep logic in `crates/core`.** The Tauri crate maps commands and forwards events, nothing more. Core must not depend on Tauri, so a CLI, headless daemon or remote runner can reuse it.
- **Shell out to `git` and `gh`** rather than using libgit2 or the GitHub API. That way the user's config and credentials apply.
- **Every spawned process uses `env::tokio_command` / `env::std_command`**, so it gets the user's login-shell PATH.
- **Events are the only way the UI learns about changes.** Core emits `Event`s; transcript events are persisted and replayed by the same reducer (`transcript.ts`). Add new UI-visible state as an `Event` variant plus a `CoreEvent` type in `api.ts`.
- **Optional cloud execution:** `cloud.rs` and `cloud/{auth,http,cache,endpoint}.rs` implement the Phantom HTTP backend, Suneiro accounts (email/password through the deployment's Ploy Auth at `/_ploy/auth`, token transport), OS-vault credentials and a sequence-bound SQLite cache. `backend.rs` dispatches session operations. Phantom is developed in `/Users/steebchen/projects/phantom`; users sign up on the deployment (production `https://api.cloud.suneiro.com`, the default; staging `https://cloud.suneiro.com` only through a build-time `SUNEIRO_CLOUD_ENDPOINT` or Advanced connection settings) with Ploy Auth; scoped bearer keys remain for operators. Cloud workspaces use opaque `phantom://` locations; `Workspace::is_cloud`, `Core::ws_path` and the local ACP guard prevent local git/scripts/PTY fallthrough. One cloud task owns its primary conversation; extra independent chats require another task/checkout. Accounts and cached cloud chats belong to one endpoint: the `cloud_hidden` view keeps tasks of any other deployment out of every list, and `cloud/endpoint.rs` moves staging installs to production once. Unsupported remote capabilities must be disabled explicitly, never replaced with local execution. `CloudEvent` wraps a normalized event plus its committed remote sequence, and cloud history retains `cloudSeq` so replay/live updates cannot overwrite each other. `CloudConnection` reports device transport health separately from authoritative task status. `SessionState.phase` (cloud only) carries the status, start step and `late` for the shared status line; `launch_uncertain` is no error. A message keeps one key over all its tries (`cloud/send.rs`): `send_prompt` ends accepted, `Unsent::Refused` or `Unsent::Unclear`, and an unclear one stays in the chat until the cloud says what came of it or the user clicks Try again; only a first message whose image was changed or deleted can be given up (`cloud_give_up`, state `given_up`), after the cloud was asked. Cloud questions remain valid through local inbox recovery; observe normalized events for notification deduplication without appending another transcript copy. Closing/signing out of desktop detaches readers, not tasks; do not include cloud-only work in updater activity that measures work a desktop restart interrupts. Source uploads, provider modes and production availability must not be claimed unless the server actually advertises them. See `docs/CLOUD.md`; deterministic dispatch safety: `cargo test -p suneiro-core --test backend_dispatch`.
- **Cloud-first desktop:** first launch (`Welcome.tsx`) leads with Suneiro Cloud sign-in/sign-up and offers working on your Mac as the second choice; local work never requires a sign-in. New tasks choose **Cloud** ("Runs in Suneiro Cloud") or **This Mac** ("Runs on your Mac") in one place (`TaskLocationPicker`), remember the last choice per device, and default to Cloud only when the app knows this account can start a Cloud task now: signed in, an entitled plan, no invite refusal, and the repository reachable (`cloudReadiness` in `lib/taskLocation.ts`, `useCloudReadiness` in `lib/cloudReadiness.ts`). Otherwise they default to This Mac and show why under the Cloud option; both new-task dialogs block Cloud in the same cases (`canStart`). A refused invite (`cloud_invite_required`) blocks Cloud until sign-out or an account switch: a later successful capabilities read can't lift it, because Phantom answers capabilities for API-key accounts it still refuses tasks, and the web reuses the capabilities read at session start. Plan reads and refusals carry the plan store's `epoch` (bumped on sign-out or an account switch), so a result or refusal for the previous account is dropped. A plan over one of its limits (`plan_limit_reached`) is still entitled: it neither blocks nor changes the default, and only the refused turn shows `PlanLimitNotice`, because limits reset and the cloud is the authority on usage. Onboarding only names clients that are live (`CLOUD_CLIENTS`, flags `VITE_SUNEIRO_WEB_LIVE` / `VITE_SUNEIRO_IPHONE_LIVE`). Every task row says where it runs (`LocationTag`); the sidebar footer shows the Cloud account and plan. Use these same terms on web and iOS. Browser preview of a first launch: `?fresh` in `dev/mock.ts`; tests: `src/dev/cloud-first.test.mjs`.
- **Cloud plans:** there is no free cloud plan and no waitlist: in Phantom's `plan` access mode anyone can sign up, but nothing runs until the account has a paid plan, and an unverified email is refused with 403 `email_verification_required`. This is staged per deployment (`access.mode=plan` plus plan enforcement); production is not switched yet, so 403 `cloud_invite_required` stays handled (neutral copy). Phantom refuses new cloud work without an active/trialing entitlement with 402 `plan_required` (an admission rejection in `cloud/http.rs`) and advertises the user's plan as capabilities `plan`. `lib/plans.ts` mirrors the accounts-service catalog (`suneiro-waitlist/src/plans.ts`; placeholder prices), names the limits Phantom's production gives today (change them only together with production; no static minutes per month) and holds the small plan store; `components/Paywall.tsx` renders the plan cards in a refused cloud chat (`PlanRequiredNotice`) and in Cloud settings (`CloudPlan`). "Choose plan" only opens `suneiro.com/pricing?plan=<id>`; the app never handles payments. An entitled plan over one of its limits (`dailyTurns`, `monthlySandboxMinutes`, `maxConcurrentTasks`) gets 402 `plan_limit_reached`: `cloud/http.rs` (`plan_limit_message`) turns only validated `error.details` into which limit it is and when it frees, the chat shows `PlanLimitNotice` (reason, plus the plans on sale that raise the limit; none for turns, which every plan has alike and Phantom counts over the last 24 hours) and Cloud settings shows capabilities `plan.usage`.
- **Fresh cloud launch scope:** keep initial task launch separate from optional same-session recovery. Prefer the existing SDK-owned 0700 staging → Root-owned 0600 configuration → confirmed staging cleanup before the non-root agent starts, once its actual image/UID/sudo/proc/logging boundaries are verified. Plaintext staging alone is not evidence of agent exposure and does not justify a bespoke configuration-encryption protocol. Failed or unknown delivery taints the instance: do not launch, reuse or automatically resend; confirm cleanup on the original instance. Software descriptions and local fixtures never replace hosted isolation/deletion proof or enable availability.
- **Cloud resource recovery:** `cloud/recovery.rs` owns explicit preview/confirm/status operations, separate from transport reconnect, archive restore and Git checkpoints. Bind confirmation to the displayed native preview nonce and task/conversation/source/deadline before receipt insertion or POST; a mutable preview cache cannot substitute another allocation. Keep the server HTTP body to its four CAS pins. Persist the private recovery command/context before POST; reconcile lost acknowledgements with GET only, never auto-resume from connect/prompt, create a replacement conversation or renew the allocation deadline. `CloudRecoveryState` is metadata, not a synthetic user message or turn end. Hold desktop-unsent work through recovery until an actually accepted explicit send durably acknowledges that operation; legitimate restored/idle `requiresExplicitSend=false` metadata must not rehold an acknowledged operation or release unrelated/cold-window holds. Availability stays false until the server proves private attempt leases, confirmed deletion and hosted same-session recovery. Deterministic coverage: `cloud/recovery_tests.rs` and `src/dev/cloud-recovery.test.mjs`.
- **Web app (cloud only):** `vite build --mode web` (`IS_WEB`) runs the same UI against Phantom through `PhantomWebTransport`, which implements the cloud subset of the Tauri commands with the core's rules (one chat per task, gap-free replay + SSE, `expectedVersion` answers, one Idempotency-Key per write, never resend an uncertain prompt by itself: the user's own second send keeps its key). Mirror event-mapping changes in `cloud/cache.rs`/`emit_snapshot` in `lib/phantomEvents.ts`. Review/diffs/mentions, revision-bound workspace commands, push/PR (task branch only), private repositories through browser broker consent (branch/PR picker from the owner-only ref lookup, or an explicit start commit; no GitHub token in the browser), related tasks from source snapshots and plan status mirror the core's checks in `lib/web/cloudOps.ts`. Cloud chats live only in the cloud API: list, order, titles, renames and history come from Phantom, and the browser stores nothing of them, only unsent text (sessionStorage, over a reload and while the user is on a hosted page) and view settings. What is open shows in the address (`/tasks/<task id>`, `/new`, `/tasks`): only `lib/web/address.ts` writes it, from the store, and only a task's ID goes into it. A sent message stays in the chat until its event is there (`outgoing`, matched by its Idempotency-Key, never by its words); a refused or unconfirmed one keeps its place and its key, and nothing goes past it by itself (`lib/web/sendProblem.ts`). Messages that wait for the turn's end: with `features.messageQueue` the cloud's list is the only one and the app sends nothing at the end of a turn (`lib/web/queueActions.ts`); without it they are the page's, and held after a Stop until the user sends them. Never build "stop and send" from `cancel` and `messages` in a cloud chat. The status line comes only from what the cloud reports (`lib/cloudStatus.ts`), never from a timer. A sent message back in a composer is not unsent text: put it there with `actions.recallSent` and store only `storable()` (`lib/sentDraft.ts`). Keep `lib/web/chatSync.ts`, the read-only states (`readOnlyReason`: repository lost, archived) and the saved diff working against a Phantom without those fields (`legacy` in `fakePhantom.ts`). What the app says is what Phantom reports: *Auto* and *May ask* only for a mode the agent reported, and no Plan for cloud Codex (`lib/web/agentMode.ts`), limits only as enforced, no guessed default branch, a finished turn is never turned into a failure, and a task that has ended takes no message (`hasEnded` in `lib/taskFailure.ts`; `idle` alone says nothing). In Cloud chats (web and desktop, told apart by `cloudSeq` in the reducer, never in local ones) a permission question hides Codex's internal parts only on an exact match and never a part of the command (`lib/permission.ts`), and a step shows its recorded output (`lib/commandResult.ts`). Native-only features are hidden with `IS_WEB`; tokens never go to `localStorage`. A page works for one account ID: a token of another one is refused and the page loads again (`lib/web/accountChange.ts`), and a sign-out counts only once Phantom confirms it. See `docs/WEB.md`; tests: `src/dev/{phantom-events,transport-contract,web-render,web-gaps,web-cloud-chats,web-cloud-truth,web-send-status,web-queue,web-message-queue,web-two-queues,web-sent-drafts,web-task-screen,web-two-browsers,web-sign-out,web-account-change,web-task-url}.test.mjs`; browser run against the fake: `src/dev/fakePhantomServer.mjs`.
- **Web account and billing:** `lib/web/billing.ts`, `WebBilling.tsx` and `WebAccountPage.tsx` (web build only). The plan Phantom reports is the only proof of payment, never a return URL. Show no price, amount or limit the API did not send, and no subscribe/manage button while `features.billing` is off. Unsent drafts survive the hosted pages in sessionStorage. The desktop keeps `Paywall.tsx`. See `docs/WEB.md`; checks: `src/dev/web-billing.test.mjs`.
- **A waiting question (web):** `lib/web/waiting.ts` holds the one list of open questions; the tab's title and icon, `WaitingLine` and the notifications (`lib/web/notifications.ts`, once per question and browser) come only from it. The browser's permission prompt opens only at the user's click on *Turn on*. The time left is the task's own `deadline`, never the one in the question's event and never a guess. Whether a question is open is decided only in `EventLog` (`isOpen`/`settle` in `lib/phantomEvents.ts`): while its turn runs and nothing has closed it. See *A question that waits* in `docs/WEB.md`; tests: `src/dev/{web-question-waiting,web-ended-question}.test.mjs`.
- **Agent differences live in the core.** The UI renders ACP `configOptions` generically. Agent-specific mapping (e.g. plan vs. bypass modes) goes in `agent.rs`, with unit tests.
- **Chats:** a workspace always keeps at least one chat; the last tab has no close button and `closeSession` (also ⌘W) ignores it. Core/SQLite enforce this too. `Session.parentSessionId` persists the separate tab hierarchy; legacy chats are roots. `Core::create_child_session` / `create_sibling_session` atomically validate same-repository relationships (including cross-workspace children) against `Settings.max_tab_depth` (default 4, range 1..8; roots = depth 0). Detach keeps the subtree; closing a parent detaches immediate children to roots, never deletes descendants. `SessionAdded`, `SessionHierarchyChanged`, and `SessionRemoved` keep clients synchronized. `Store::subtree_session_ids` includes the root and descendants across workspaces. Horizontal, capped-width scrollable chat tabs are the default; each selected ancestor adds a child-tab row. Settings → Related chats can restore the vertical tree (`Settings.chat_tab_layout`). Both layouts roll up status/unread with narrow row subscriptions; tree collapse state is a per-device convenience. The right changes/terminal panel starts collapsed and is opened with the header toggle. Model/agent changes preserve the parent and never replace an empty chat that has children. See `docs/tab-hierarchy.md` for the contract and reproducible browser smoke.
- **Models:** for local workspaces, the picker (`ModelPicker.tsx`) shows the user's loadout (`Settings.loadout`, first entry = default for new workspaces) and searches all Claude/Codex models plus the OpenCode models chosen in settings. New chats (+ in the tab bar, ⌘T) open directly with that default; the model is changed in the composer. Picking another agent's model opens a new chat, which replaces the current chat if it's empty. New sessions get model/effort via `Core::create_session(.., model, effort)`, applied on connect. A cloud task's model is its own (`CloudModel.tsx`): a choice only when the cloud offers more than one and only before the task exists, always through `configure_cloud_session`; never send with another model than the one shown, and never switch it for the user (docs/WEB.md, `src/dev/{web,desktop}-cloud-model.test.mjs`).
- **Accounts:** `accounts.rs` keeps several Claude logins in the user's order, each in its own `CLAUDE_CONFIG_DIR`. The CLI owns sign-in, storage and refresh; never read or store a token, and never pick anything but a subscription as a replacement. A turn that fails at a confirmed plan limit continues on the next account in the same conversation, without resending the prompt; limits (`accounts/limits.rs`) are only what Claude Code reports. See `docs/ACCOUNTS.md`.
- **Questions:** Suneiro advertises `elicitation.form`, so agents ask structured questions over ACP `elicitation/create` (Claude's AskUserQuestion, Codex's request_user_input). Questions are never auto-answered. `lib/questions.ts` normalizes both schema styles, `QuestionCard.tsx` walks the user through them, and the answer goes back as `{action: accept|decline|cancel, content}`. Real-agent check: `cargo run -p suneiro-core --example ask -- <repo> claude|codex`.
- **Menus and shortcuts:** app-level shortcuts are native menu items (`install_menu` in the Tauri crate) that emit a `menu` event; `runCommand` in `App.tsx` handles them, and the same ids are used for the in-page fallbacks.
- **Updates and releases:** a pushed `v*` tag builds, signs, notarizes and publishes a GitHub release (`.github/workflows/release.yml`, setup in `docs/RELEASING.md`). Each release also uploads the installer as `Suneiro.dmg`, so `releases/latest/download/Suneiro.dmg` is a stable download link. `nightly.yml` releases the next minor version daily when `main` has new commits. Release builds poll its `latest.json` at launch and every few hours (`updater.rs`, `tauri-plugin-updater`) and report a newer version as an `update` event. One found right at launch installs and restarts by itself if it's ready within 20s and nothing has started (the toast offers "Not now"); otherwise nothing is installed until the user confirms in `UpdateToast.tsx`: Dismiss, Restart now, or Restart when idle (downloads, then waits until `Core::activity()` reports no agent mid-turn and no workspace being set up or archived, then installs and restarts). Updater artifacts are only built with `tauri.release.conf.json`, so local builds need no keys.
- **Error reports:** release builds send Rust panics (posthog-rs panic hook), uncaught webview errors/unhandled rejections (`lib/errorReports.ts` → `report_error`) and macOS webview process crashes to PostHog Error Tracking (`error_reports.rs`). `Settings.error_reports` (default on, Settings → Privacy) is read before Tauri starts via `setup::saved_settings` (no DB creation/migration) and is checked again in `before_send` for every event, so turning it off applies immediately. Events are personless with GeoIP off, the home folder is masked as `~`, and nothing from prompts, transcripts, files or credentials is attached; never add such context. Debug builds stay silent unless `SUNEIRO_ERROR_REPORTS=1`. See `docs/ERROR_REPORTS.md`.
- **Usage and cost:** every finished turn stores a `usage` row (tokens, model, cost). Claude/OpenCode report a running cost total per agent process, so a turn's cost is the difference between reports; the first report after a reconnect is compared with what's already recorded, because resumed sessions continue their old total. Codex reports tokens only; estimates are computed at read time from the built-in price catalog in `usage.rs` (`CATALOG`, OpenAI list prices from models.dev; there is no user pricing setting), so catalog updates apply retroactively and models missing from it stay unpriced. On the web the amount says "no extra charge" only where the task itself reports the included model (`credentialSource` `ploy_ai`, `planPays` in `cloudConnection`), never because of a plan, a sign-in or a stored key; the Mac's core doesn't pass this on. Real check: `cargo run -p suneiro-core --example usage -- <repo> claude|codex`.
- **Images:** pasted, picked or dropped images are stored by `attachments.rs` in the app data dir; prompts carry their paths (`Agents::prompt_with`) and send ACP image blocks when the agent advertises `promptCapabilities.image` (otherwise file links). `UserMessage` events keep the paths so history shows thumbnails. Real check: `cargo run -p suneiro-core --example image -- <repo> claude|codex`.
- **Branch names:** workspaces start on `<prefix><city>`; once the first task gets its (Haiku or heuristic) title, `Agents::name_branch` renames the branch to `<prefix><slug>` unless it was pushed (upstream set or the branch exists on origin) or `Settings.rename_branches` is off, and emits `WorkspaceBranch`.
- **Checkpoints:** before each prompt the agent layer snapshots the worktree (`git::checkpoint`: a commit of all non-ignored files, parent = HEAD, kept under `refs/runner/checkpoints/<session>/`) and emits a persisted `Checkpoint` event. `Core::restore_checkpoint` puts HEAD and files back (after taking an undo checkpoint) and queues a note for the workspace's agents with their next prompt.
- **Legacy operation safety:** core verification/review guards remain for persisted restricted sessions and internal callers, not as desktop setup workflows. Existing restricted sessions still deny permission requests and cannot elevate config or use delegation tools. Checks hold workspace locks, bind results to revision/content, block conflicting prompts/restores and count toward activity. Keep these protections and their tests; do not expose custom reviewer/check-preset/integration consoles. See `docs/VERIFICATION.md`.
- **Permissions:** sessions auto-accept every permission request by default. Plan mode (Shift+Tab in the composer) forwards requests to the user. Agent permission pickers are hidden in the UI.



- **Codex compatibility:** `codex.rs` owns safe CLI login labels, legacy `model[effort]` presets, read-only plan sandbox mapping, and reported-model attribution. Apply model before reasoning effort and reject unsupported choices instead of silently substituting. Codex plan uses both `mode=read-only` and `collaboration_mode=plan`; ordinary auto-accept retains full access. See `docs/codex.md` for deterministic fixtures, real-smoke command, observed adapter/CLI versions, and explicit live-verification limits.

- **Chat-first product:** use normal chat and the model picker to work with built-in agents. `QuestionCard` keeps agent-authored questions in the conversation and submits only the user's explicit answers. Agent-created task results use compact related-chat updates, not task-launch/configuration forms. Retired feature settings are opaque compatibility data: preserve SQLite rows without exposing profile/context-handoff commands. `Agents::prompt_brief` remains for literal delegation prompts without implicit `@path` expansion.


- **Admission and notifications:** `supervision.rs` retains atomic turn admission, original usage rows, task-report reconciliation and durable best-effort notification deduplication. Questions, errors and activity stay visible in chat, tab status and existing notifications; there is no separate Inbox/resource configuration console. Preserve saved pause/spend controls rather than silently bypassing them, and provide explicit contextual recovery when they would block new replies. No exact dollar-cap guarantee. See `docs/SUPERVISION.md`.


- **Delegation:** `delegation.rs` persists scoped task launches, messages and immutable reports; `delegation_bridge.rs` exposes real stdio MCP tools through a private authenticated Unix socket (no TCP). Desktop handles `--suneiro-delegation-mcp` before Tauri starts. Default isolated checkout pins caller committed HEAD; shared files are opt-in. Frozen briefs use `Agents::prompt_brief` (no implicit @file context). Restart interrupts uncertain tasks, never replays a prompt; terminal reports reconcile by task ID. Users can open related chats manually when MCP/Unix support is unavailable; ordinary model selection and chat remain the interface. Contracts, limits and opt-in real-agent check: `docs/delegation.md`.

- **Root chat:** `root.rs` owns the one session with id `root` (`ROOT_ID`; its workspace and repo rows are hidden from `repos()`/`workspaces()`). Its agent gets only the `suneiro-root` MCP tools over the delegation bridge: never give it built-in tools, user MCP servers or a permission approval, because `policy::decide` is the only check. Text from chats is data. Every action is an Allow/Don't allow card unless the user's latest message is exactly that command (grammar in `root/policy.rs`); never widen this by guessing intent from words. Change the policy together with `tests/fixtures/root-policy.json`. Loop limits, message markers and what v1 leaves out (web): `docs/ROOT.md`; tests: `cargo test -p suneiro-core --test root_chat --test root_attacks`, `src/dev/root-chat.test.mjs`. In Suneiro Cloud Root is a separate chat that the cloud API stores and runs (contract: `docs/ROOT-CLOUD.md` in Phantom; client: this repository's `docs/ROOT-CLOUD.md`); the web app shows it, chooses its model from the list in `/v1/root` (`RootModel.tsx`) and deletes it, after which it is another chat with a new id. What a task told Root is a row of its own there (`note` events), also when Root doesn't answer; it is the task's text, never Markdown or HTML. What Root is writing (`draft` frames, `lib/web/rootDrafts.ts`) is never an event: only the stored rows count, and they replace it in one update. `usage` ends a step (one call of the model), not the turn. Never choose a model or send a message for the user when Root's model is gone. A deleted chat's text leaves Root's rows in the page as soon as the page knows, by the server's own rule (`lib/web/rootForget.ts`): change it only together with the server's. What Root remembers (`components/RootMemory.tsx`) belongs to the account and not to the chat; a removal never reuses a key. The user's own Claude for Root (`components/AiPlans.tsx`, `lib/web/rootClaude.ts`): the token or key is only in an uncontrolled password field until it is sent, never in React state, the store, storage, a URL, a log or an error; wherever a model of Root can be chosen it says who pays (`payerText`), and a payer the app doesn't know is never called included. Client tests: `src/dev/{root-cloud,web-root,web-root-drafts,web-root-forget,web-root-memory,web-root-claude}.test.mjs`. `root/policy.rs` and `dev/rootPolicy.ts` (the cloud's copy) must pass the same `root-policy.json`.

- **Chrome in a chat (computer use):** the user turns Chrome on in one chat (`Core::set_chrome`, never saved, one chat at a time) and shares one tab in our extension (`extensions/chrome`). `computer_use/bridge.rs` is the only path between that chat's agent and the tab: its private socket exists only while the switch is on, the agent's stdio MCP server (`--suneiro-computer-mcp`, four `suneiro_computer_*` tools for Claude, Codex and OpenCode alike) gets in once with a token passed over ACP, and the host Chrome starts is the same executable. Agents take tools only at startup, so the chat's agent restarts with the next message. Every action needs the user's approval in the extension, bound to the observed page; turning off, stopping the turn or closing the chat withdraws a waiting approval. Nothing is retried; page text is untrusted; no screenshots, scripts, clipboard or files. `env.rs` keeps `SUNEIRO_COMPUTER_*` out of every spawned process; Root, restricted and Cloud chats are refused. Release builds hide it until `EXTENSION_URL` is set, and UI and docs say Google Chrome on the Mac only. The macOS helper (`native/computer-use`, feature `native-helper`) is never part of the app. Real Chrome without a model: `node --test scripts/computer-smoke/check.mjs`; real agents (opt-in, billed): `scripts/computer-smoke/run.mjs`. Rules, limits and results: `docs/COMPUTER_USE.md`; CI: `.github/workflows/computer-use.yml`.

- **Mobile prototype:** `mobile.rs` and `mobile/{rpc,transport}.rs` provide opt-in in-process encrypted phone control; no socket on ordinary launch. The native iOS 26 app and Mac QR companion live in sibling `../suneiro-ios`. Observe both local and cloud emitter paths, preserve Core admission/dispatch, never expose credentials or unrestricted file APIs, and never replay uncertain mutations. Quick Tunnel relay is prototype-only; mobile cloud launch stays unavailable. Checks and fixture commands: `docs/MOBILE.md`.

- **Platform-specific code stays isolated** (e.g. `open -a` in the Tauri layer), so Linux and Windows remain additive.

## Brand and compatibility

- Product name: **Suneiro**. Rust packages: `suneiro-core` / `suneiro-desktop`; bundle identifier: `com.suneiro.desktop`.
- `storage.rs` reuses legacy Runner databases and attachment directories in place. Preserve old absolute paths, checkpoint refs (`refs/runner/`), archive keys and localStorage keys; these are compatibility identifiers, not visible branding.
- Config precedence: `suneiro.json`, `runner.json`, `conductor.json`. Scripts receive `SUNEIRO_*` plus `RUNNER_*` / `CONDUCTOR_*` aliases. Existing saved workspace roots and branch prefixes are preserved.
- Source logo: `apps/desktop/public/suneiro-mark.svg`; `pnpm icons` regenerates desktop icons. Brand palette and usage: `apps/desktop/DESIGN.md`.

## Website (`../suneiro-web`)

The landing page at suneiro.com lives in a sibling repo, `../suneiro-web` (`github.com/steebchen/suneiro-web`): Next.js 16 + Tailwind v4, deployed on Vercel from `main`. When a change is user-visible, ship both sides together: app change here, matching copy or visuals there, one commit per repo.

```
src/app/page.tsx              Landing page: hero, "how it works" steps, feature grid, download section
src/app/layout.tsx            Metadata (from lib/site.ts), fonts, theme
src/app/opengraph-image.tsx   Generated OG image
src/app/globals.css           Color tokens, mirrored from apps/desktop/src/styles.css
src/components/AppWindow.tsx  Static mock of the app UI (sidebar workspaces, chat, diff)
src/components/DownloadButton.tsx, Mark.tsx
src/lib/site.ts               Name, URL, title/description, downloadUrl
```

- **Commands:** `pnpm install`, `pnpm dev` (http://localhost:3000), `pnpm build`, `pnpm lint`. Its own `AGENTS.md` warns that Next.js 16 differs from older versions; read `node_modules/next/dist/docs/` before writing Next code there.
- **Keep in sync:**
  - New or changed features → the feature list and steps in `page.tsx`, and `AppWindow.tsx` if the main UI changes noticeably.
  - Product pitch or supported agents → `site.ts` description, `page.tsx` copy, the "What you need" requirements, and the README here.
  - Colors or logo → `globals.css` tokens, `Mark.tsx` and `src/app/icon.svg` (from `apps/desktop/public/suneiro-mark.svg`; palette in `apps/desktop/DESIGN.md`).
  - The download link is `site.downloadUrl` = `releases/latest/download/Suneiro.dmg`. Don't rename that asset in `release.yml`; if you have to, update the site in the same change.
- **Tone:** copy follows `apps/desktop/PRODUCT.md`. Describe only what the released app does.
- **Checks:** run `pnpm lint && pnpm build` in `../suneiro-web` before committing there.

## UI and performance

- Never re-render the whole transcript for a streamed chunk. The reducer replaces only the changed items; rows are memoized; long lists (transcript, diffs) are virtualized.
- Subscribe to the narrowest zustand slice possible (per session or per workspace).
- Agent output is untrusted. Markdown is sanitized with DOMPurify before it touches the DOM.
- Terminals live outside React (`TerminalPanel.tsx` registry) and use xterm's DOM renderer.
- Styling uses Tailwind v4 with the CSS color tokens in `styles.css`. Support light and dark themes (`data-theme` override or system).
- `localStorage` is only for per-device conveniences like panel widths. Anything durable goes through core/SQLite.
- Sidebar repo groups collapse (per device, `localStorage`) and reorder by dragging their header; the order is stored in `repos.position` via `Store::reorder_repos`.

## Working agreement

- **Always commit your work.** Make small, focused commits with clear messages as you complete each logical change. Don't leave finished work uncommitted.
- Before committing, run `cargo test --workspace`, `cargo clippy --workspace --all-targets` and `pnpm typecheck`, and fix what you broke.
- Add or update tests for core logic (see `crates/core/tests/agent_session.rs` and the unit tests in each module).
- Keep `dev/mock.ts` in sync when adding commands or events, so the UI stays runnable in a browser.
- Update this file when you change architecture, commands or conventions.
