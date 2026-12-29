# Optional cloud tasks

[Current staging rollout](CLOUD-ROLLOUT.md) · [Implementation history, verification and remaining release gates](CLOUD-STATUS.md).

Suneiro's local execution remains account-free. Cloud execution is an opt-in backend: the desktop speaks to **Phantom**, which owns the task and runs its ACP agent in a **Ploy sandbox**. Quitting the desktop, losing its network connection or signing out does not cancel an accepted cloud task.

This source integration does not provision or announce a public hosted service. An operator must deploy/configure Phantom and the corresponding Ploy capabilities before cloud tasks are available. The app does not silently fall back to local execution or a different paid credential.

## Ownership

```text
Suneiro core                         Phantom                          Ploy
native auth / OS vault     ->   scoped HTTP API and SDK      ->  identity and delegated AI
workspace backend dispatch     commands / ordered events        isolated sandboxes
sequence-bound cache            detached ACP supervisor          database / object storage
chat, questions, review    <-   status / replay / results    <-  generic platform services
```

Phantom is developed separately in `/Users/steebchen/projects/phantom`. Suneiro accounts live on the Phantom deployment itself: Ploy Auth serves sign-up and sign-in on hosted pages at `/_ploy/auth` on its origin, and Phantom maps each account to its own tenant. A scoped bearer/API key remains available for operators. Billing can be added later without changing task ownership.

An API key is bound server-side to a tenant, capabilities and authorized repositories. A caller never chooses its tenant by posting a user ID. Desktop credentials must not be a shared operator-wide key.

## Connecting

1. Deploy Phantom following that repository's instructions and configure its authorized repositories, capabilities, resource limits, storage and runner image. Finish the Ploy platform changes required by the enabled capabilities; building local source does not upgrade the hosted platform.
2. In Suneiro Settings, open Cloud. The endpoint defaults to production, `https://api.cloud.suneiro.com`. For development, override it under Advanced connection settings or at build time with `SUNEIRO_CLOUD_ENDPOINT`; staging is `https://cloud.suneiro.com`. Accounts belong to one deployment: a staging account does not sign in to production. Public discovery (`/.well-known/phantom`) must advertise `authentication.ployAuth.path = "/_ploy/auth"` and, for signing in, `authentication.desktop` with exactly the addresses below.
3. **Sign in** or **Create an account**: both open the browser, and no email or password is typed into the app ([below](#signing-in-through-the-browser)). The login is kept in the OS credential store. Sign-up is open to anyone; there is no waitlist or invitation. Nothing runs until the account has a paid plan (there is no free plan): new cloud work is refused with 402 `plan_required` and the app shows the plan picker. Each plan has limits (concurrent tasks, turns per UTC day, sandbox minutes per billing period, seconds per turn); over one, Phantom answers 402 `plan_limit_reached` and the app says which limit was reached and when it resets, with an upgrade prompt. An unverified email is refused with 403 `email_verification_required` until the Ploy link is opened and the user signs in again. The switch is staged: it takes effect per deployment once Phantom runs with `access.mode=plan` and plan enforcement on. A deployment in invite mode refuses new tasks with 403 `cloud_invite_required`, which the app handles.
4. For a private development/service deployment, use a tenant-scoped Phantom key instead. The key entry clears after submission. Both authentication paths store desktop credentials only in the OS credential store. Rotating refresh tokens are consumed locally before the refresh request; an uncertain refresh response requires signing in again rather than replaying an old refresh token.
5. Create a task and choose **Cloud**. Available agents/models come from the server, not from installed local CLIs. If cloud is disconnected or no suitable agent is enabled, the creation action stays unavailable with an explanation.

HTTPS is required except literal loopback HTTP development endpoints. Redirects are not followed for authenticated service requests. Endpoint/account identity is bound to cached task links: reconnect the original account to operate on an older task. Signing out may retain local read-only history but cannot authorize requests.

### Signing in through the browser

`cloud/browser_sign_in.rs` (RFC 8252 with PKCE):

1. `cloud_begin_sign_in` reads discovery, opens a port on `127.0.0.1` and returns the page `/v1/desktop-auth/authorize` with a challenge and a state. The app opens it in the system browser.
2. The browser comes back to `http://127.0.0.1:<port>/callback`. Only a `GET` with this host and the right state counts; anything else is refused and doesn't end the wait. The first valid answer closes the port.
3. `cloud_finish_sign_in` trades the code for a login at `/v1/desktop-auth/token`, once: a lost answer is never sent again. Then the main window comes to the front.

One sign-in waits at a time, for at most 15 minutes. Cancel, leaving the page, signing out, another deployment, a key or a second sign-in ends it. If its answer still arrives, nothing is kept and the new login is revoked, as when the keychain refuses it. Refresh and sign-out stay at `/_ploy/auth`. The address, state, code and tokens never go into a log or an error. Tests: `cloud/browser_sign_in_tests.rs`, `dev/cloud-first.test.mjs`.

### Moving from staging to production

Builds up to v0.12.0 used staging by default. The first start of a newer build (`cloud/endpoint.rs`) does this once and records it in the `cloud_default_endpoint` setting:

- A missing or saved staging endpoint becomes the production default. Any other saved endpoint stays as it is.
- The staging session is deleted from the OS credential store without contacting either deployment.
- Everybody who used an account on staging gets a note: signed in, signed out, or refused (a production account tried in v0.12.0). It says that accounts from the earlier version don't work here and asks them to sign in with their app.suneiro.com account or create one. It stays in Settings → Cloud until they sign in, and in the sidebar until then or **Got it**. The sign is the `cloud_auth_namespace` setting, whatever its value, or a cached Cloud chat. A new install, or one that never tried an account, gets no note.
- Cached staging chats stay in SQLite but leave every list, including the paired phone's and pending questions. `cloud_accounts` records which endpoint an account was seen on; the `cloud_hidden` view hides tasks of all others. Changing the endpoint later follows the same rule, and going back shows that deployment's chats again.
- Local agents, chats and repositories are untouched. An endpoint saved after the move, staging included, is kept.

There are no credentials in `Settings`, localStorage, transcript rows or the committed repository. The local-only default does not contact Phantom or access the cloud credential vault. Native credential-store errors fail closed rather than writing a plaintext fallback.

## Source and task boundaries

- Start from an authorized repository and a pushed, immutable commit. The initial Phantom source transport verifies public GitHub repositories anonymously; private or inaccessible sources are rejected before task acceptance, not read using the maintainer's credentials. Private-repository support needs a separately authorized, repository-scoped broker and is not implemented by copying desktop `gh` credentials. Cloud does not have unsaved local changes, ignored secrets or unpushed commits. Source upload must be a separate explicit capability; until then commit/push first.
- Each cloud task owns an isolated checkout and one primary conversation. Follow-up turns reuse that conversation. A new independent checkout is a new task, not another chat pretending to share the first task's files.
- Cloud workspaces use an opaque `phantom://` location. It is not a local path and cannot be opened as a local terminal/editor checkout.
- Local git, scripts, PTYs, checkpoints and legacy reviewers must never receive a cloud location. Unsupported cloud actions are disabled or fail explicitly before starting a local process.
- Repository authorization belongs on the server. An existing desktop `gh` login or maintainer access is not permission to expose the same repository to every cloud account.
- Provider connections are separate consent. Local Claude/ChatGPT/OpenCode login files never upload automatically. API keys are not described as subscriptions; only provider-approved subscription flows may be advertised.

## Initial supported scope

| Capability | Current status |
| --- | --- |
| Local/Cloud task choice, replay, pending questions and reconnect | Implemented; cloud needs a configured deployment. |
| Default Ploy AI | Task-scoped renewable gateway integration; requires the upgraded Ploy broker and funded operator project. |
| User provider connections | One encrypted API-key connection per agent family; not Claude/ChatGPT subscriptions or imported local logins. |
| Machine size | Where the server sends `machineSizes`: a default for new tasks in the settings (`cloud_set_machine_size`, `PATCH /v1/settings`) and a pick for one task before it starts (`cloud_pick_machine`, kept as `cloud_size:<session>`). `cloud/machine.rs` checks only the form of an ID; which machines exist is the server's to say, and a server without the list never gets the field (*The task's machine* in `docs/WEB.md`). |
| Source | Authorized public GitHub repository at a pushed SHA. Private-source/publishing code remains gated on scoped broker configuration, explicit repository consent and hosted proof; source upload is unavailable. |
| Desktop remote review | Cloud file list and diffs; the last saved changes, with a patch to copy, while the agent works or when the current files can't be shown (*Saved diff* in `docs/WEB.md`); unsupported local mutation, editor and terminal actions are disabled. |
| Desktop images, live steering and checkpoint restore | Not advertised by this initial cloud backend. |
| Archive | Archived chats are hidden and can be read and restored. Where the cloud says so (`limits.archiveDeleteAfterDays`), it deletes them for good after that time, and the app then removes everything it has of them. State and dates are the cloud's alone (`cloud/archive.rs`; *The archive* in `docs/WEB.md`). |
| Host-loss resource recovery | Explicit desktop preview/confirmation/status is implemented but unavailable until the server advertises proven private-attempt, deletion and same-session guarantees. This is not Git checkpoint restoration. |
| Webhooks | Signed delivery requires the safe DNS-pinned Node transport. The Ploy worker does not advertise it without a supported safe egress transport; polling/SSE remain available. |
| Public account/signup rollout | Open sign-up behind the plan gate: anyone can create a Ploy Auth account; new cloud tasks need a verified email (403 `email_verification_required`) and a paid plan (402 `plan_required`, no free plan). Staged: applies per deployment when Phantom runs with `access.mode=plan` and plan enforcement on; production is not switched yet and may still answer 403 `cloud_invite_required`. |

These are real capability limits, not alternate names for completed subscription support or a public hosted launch.

## Durable command and event contract

Phantom's server-side task/command/event state is authoritative. Desktop SQLite is a durable, rebuildable cache. Responses and event batches are size-bounded; local cache compaction is not implemented, so operators must account for retained transcript disk usage and server retention.

Mutations have durable idempotency keys and are not automatically retried after a network failure or 401. After an uncertain acknowledgement, reconnect and query the persisted operation; do not create a replacement prompt under another key. Cloud task creation is lazy until the first prompt, so opening an empty task need not allocate a running sandbox.

**Sending a message** (`cloud/send.rs`): `Core::send_prompt` takes the message's key (`operation`), which is its `Idempotency-Key` each time it is tried. It is accepted (`Ok`), or the error is a `cloud::Unsent`: `Refused` (the cloud's definite answer, or it never left the app; the desktop puts it back in the text box or the queue) or `Unclear` (it may have arrived). A try of an unclear message first asks `/v1/operations/{key}`, and then sends the stored request again, byte for byte; a key never carries another text. After an unclear answer only the cloud's own refusal ends the doubt: a 404 for the key can overtake the request, and the app's own trouble says nothing. The chat shows the message with **Try again**, and only that click sends it. `Event::MessageLookup` says what is known by key: `checking`, `missing`, `found`, and `unsure` with the message itself, when a chat is opened after a restart. It isn't stored in the transcript. No other message goes out before this one is settled, so the desktop has no *Edit* there, unlike the web, with one exception.

**A paused task.** Where the cloud keeps a task's files after its end (`pauseState`), the chat says why it stopped and offers *Continue*, and any message from the text box goes on with it: a paid turn, sent only while the task is still paused and never with `whenBusy` (`cloud/pause.rs`; *Paused at the time limit, and Continue* in `docs/WEB.md`).

**Messages that wait.** Where the cloud keeps them (`features.messageQueue`), a follow-up says `whenBusy: "queue"`, unless the task is paused, and `cloud/queue.rs` has the list and what the user does with it: *Messages that wait* in `docs/WEB.md`.

**Giving a message up.** The core stores no image bytes, only their hashes, so a task's first message can't be sent again once one of its images was changed or deleted in the app's folder (a follow-up's images were uploaded before it). `Unsent::Unclear.image_lost` says so, and only then the chat shows *Edit* (`Core::cloud_give_up`). It asks the cloud for the key once more and gives up only on a 404 for an account that still has the repository, and at least 90 seconds after the last try (`ARRIVES_WITHIN_MS`), when its request can't be on its way any more. Otherwise nothing changes and the chat says why. Given up, the command is `given_up`: never sent again, and nothing waits for it. The text goes back to the text box with those images that are still as they were. Should the message arrive after all, the core finds it by its key when the chat is opened, on a refresh and before the next first message goes out: its task becomes the chat's (`cloud_take_late`), and that next message is not sent but goes back to the text box. If the chat has a task, another agent or is archived by then, the late task gets a chat of its own, like one from another device. A refresh or an app start asks once for each such message, before it reads the list, and goes on with the list when the cloud can't say. Nobody asks for a message of an archived chat, or once its late task is known to have a chat of its own (the answer is stored with the message). Tests: `cloud/send_tests.rs`, `src/dev/local-send.test.mjs`.

`SessionState.phase` is the cloud's `status`, the `step` of a start and `late` (`launch_uncertain`: the cloud looks again by itself, so it is no error). A step is passed on as it is; the UI decides what to say of one it doesn't know (`lib/cloudStatus.ts`, shared with the web). Local sessions have no `phase`.

The cloud cache commits normalized events and their remote cursor atomically before UI delivery. Transport health is reported separately through `CloudConnection`, so a disconnected reader does not turn a still-running server task into a failed turn. `Event::CloudEvent` carries the session ID, remote sequence and normalized event. History includes `cloudSeq`; the UI merges only newer live events across a history request instead of overwriting streamed output. Duplicate deliveries are harmless; sequence gaps are errors/resync conditions, not permission to skip output.

Two events are news of their own kind (`normalize` in `cloud/cache.rs`; `docs/WEB.md`, *Failed tasks*): `error` with `files_after_pause` is `filesAfterPause`, and never a failed task, because its turn goes on; `interrupted` with `start_failed` is a `turnEnd` with its cause (`failure`), whose words the state after it shares. Rows that an older version stored for them are read the new way.

Pending questions and permissions, session state/configuration, usage and results are cloud state, not ephemeral desktop callbacks. Explicit answers reference the pending request/version. They survive reconnection and can be submitted by another authorized client. The end of a turn (`turn_completed`, `turn_failed`, `cancelled`, `interrupted`) closes what that turn had asked, also in the stored projection; a question of another turn stays open. Questions are never auto-answered by Suneiro.

A `usage` event becomes one stored row per finished turn, counted like a local turn: `inputTokens`; `cachedReadTokens` + `cachedWriteTokens` (the older `cachedTokens` only when both are missing); `outputTokens` + `thoughtTokens`; and `cost` when its currency is USD, else the older `costUsd`. Without a reported cost in dollars it is estimated from the price list, as for local agents. Rows are not recounted: those stored before the app read the newer names stay too low. Tests: `cloud/tests.rs`.

The runner is a detached, pinned ACP supervisor, not an HTTP request kept open by the desktop. Ploy scheduling reconciles desired/observed state. A workflow retry is not permission to replay a prompt. A lost runner or host can interrupt a turn; the service must show that outcome and preserve acknowledged history rather than claiming exactly-once shell execution.

Signing out and app shutdown detach event readers only. Cancellation is a separate durable server action. A desktop restart therefore does not wait for cloud-only turns through the updater's local `Activity` calculation. Shared admission observation still accounts for known active cloud turns when deciding whether to admit more local/cloud work.

## Explicit resource recovery

Reconnecting observes the saved conversation and operation state; it never requests a new sandbox, replays a prompt or renews an allocation. When the backend advertises verified recovery, a compact chat notice can preview published backups and explicitly confirm one immutable generation/sequence/revision/content-hash selection. It is separate from archive visibility and reviewed Git checkpoint restore.

Native confirmation carries the frozen displayed preview nonce and task/conversation/source/deadline. Core rejects replaced, missing or stale preview proof before inserting a receipt or POST; these native-only fields do not expand the server’s four-CAS-pin HTTP body. Core persists the private idempotency key and identity/CAS context before the recovery POST. An unknown acknowledgement is reconciled through read-only status; `stopping` or `reserved` is not ready, and `uncertain` stays blocked for authoritative resolution. Local session/task/conversation identity, original source pin, deadline, completed turns and usage remain unchanged. Recovery metadata cannot synthesize a user message, turn end, new session or question answer. Old live-review caches become stale until trusted restored data is available.

Desktop-unsent follow-ups remain held after restoration until the user explicitly sends and that send is accepted. Previously accepted but definitely undispatched server work may continue under its original record; the desktop never recreates it. Native acknowledged restored/idle metadata with `requiresExplicitSend=false` is valid, but it cannot release unrelated or unseen-operation holds. The feature remains unavailable without actual backend allocation/deletion and hosted same-session proof; source integration and browser mocks are not that proof.

## Security boundaries

- Accounts use the deployment's own Ploy Auth: sign-in in the browser, with a short-lived JWT access token and a rotating refresh token. Phantom checks every request through its `PLOY_AUTH` binding, so a revoked session stops working at once. No embedded desktop client secret.
- The Ploy Auth user ID, not a matching email address, identifies a cloud account. Server memberships and resource capabilities authorize tasks.
- The supervisor receives only task-scoped credentials. The operator's project AI token, sandbox control credentials and cross-tenant secrets must never enter an untrusted checkout.
- Long tasks need renewable task-limited inference access. A short-lived delegated gateway token cannot simply be injected once and assumed to last forever.
- Fencing blocks stale control-plane writes but does not by itself stop shell side effects. The service must confirm the old runner stopped before launching a replacement mutator.
- Cloud inference, subscription hosting, source snapshots, remote terminal and publishing are independently negotiated capabilities. Never advertise an unavailable combination based solely on a TypeScript type or a provider's technical login support.
- Cloud push/PR (`CloudPullRequest`, one button for commit, push and PR; rules in [WEB.md](WEB.md#pull-requests), the Mac's sending and watching in `cloud/publish.rs`) needs `gitPublish`, the `git:publish` scope and a repository whose signed permissions include `publish`. Every command is an explicit, reviewed-revision/content-bound confirmation; nothing publishes silently. The button exists only when the task itself says `publish.available` with the branch `suneiro/task-<remote task id>`. The destination is never user-chosen: without a branch in the request Phantom fills in the one it generates (`phantom/task-<remote task id>`, in later versions `suneiro/task-<remote task id>`), and `cloud/workspace.rs` rejects any other branch (or a PR base equal to it) before sending; Phantom enforces the same rule server-side, because selected-repository GitHub tokens are not branch-scoped. A PR sends a typed `title` and `base`; push the task branch first.

## Verification

From the Suneiro repository:

```sh
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
pnpm typecheck
pnpm --filter desktop test
cargo test -p suneiro-core --test backend_dispatch
cargo test -p suneiro-core cloud::
```

`backend_dispatch` covers no-local-ACP/PTY/git fallthrough, restricted-session safety, shared admission observation and remote envelope serialization. Cloud module fixtures inject an in-memory vault and a scripted HTTP server; they must not require a real account, native keychain entry or billable model call.

The browser mock exposes deterministic cloud account, capability, task and question fixtures. It is a development backend, not a hosted deployment or real-provider verification. Real platform/agent smoke tests must be separately opted into with bounded resources and accurately report which hosted Ploy version, provider auth mode and CLI/adapter versions were exercised.

Before public availability, run staging disconnect/restart/cancellation/lease-loss tests, tenant isolation, provider expiry/revocation, event replay/live overlap, quota/outbox cleanup and artifact restore tests. Provider terms and gateway protocol conformance are release gates; free local use must remain functional throughout a cloud outage.
