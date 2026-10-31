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

Phantom is developed separately in `/Users/steebchen/projects/phantom`. Its initial API authentication is a scoped bearer/API key, not a second consumer signup/payment system. Its optional Ploy identity resolver maps a trusted native app identity to an explicitly authorized tenant. Future public authentication and billing can replace the authenticator without changing task ownership.

An API key is bound server-side to a tenant, capabilities and authorized repositories. A caller never chooses its tenant by posting a user ID. Desktop credentials must not be a shared operator-wide key.

## Connecting

1. Deploy Phantom following that repository's instructions and configure its authorized repositories, capabilities, resource limits, storage and runner image. Finish the Ploy platform changes required by the enabled capabilities; building local source does not upgrade the hosted platform.
2. In Suneiro Settings, open Cloud and configure the Phantom HTTPS endpoint. For account sign-in, also configure the Ploy issuer and register the `suneiro-desktop` native public client on that issuer.
3. Use **Sign in** to open the system browser. The desktop uses a loopback callback, random state and PKCE S256. The Ploy token is app-scoped and distinct from a general Ploy platform session.
4. For a private development/service deployment, use a tenant-scoped Phantom key instead. The key entry clears after submission. Both authentication paths store desktop credentials only in the OS credential store. Rotating native refresh credentials are consumed locally before exchange; an uncertain refresh response requires signing in again rather than replaying an old refresh token.
5. Create a task and choose **Cloud**. Available agents/models come from the server, not from installed local CLIs. If cloud is disconnected or no suitable agent is enabled, the creation action stays unavailable with an explanation.

HTTPS is required except literal loopback HTTP development endpoints. Redirects are not followed for authenticated service requests. Endpoint/account identity is bound to cached task links: reconnect the original account to operate on an older task. Signing out may retain local read-only history but cannot authorize requests.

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
| Source | Authorized public GitHub repository at a pushed SHA; private source broker and upload are not implemented. |
| Desktop remote review | Cloud file list and diffs; unsupported local mutation, editor and terminal actions are disabled. |
| Desktop images, live steering and checkpoint restore | Not advertised by this initial cloud backend. |
| Webhooks | Signed delivery requires the safe DNS-pinned Node transport. The Ploy worker does not advertise it without a supported safe egress transport; polling/SSE remain available. |
| Public account/signup rollout | Not provisioned; native identity/client and tenant/repository authorization must be configured separately. |

These are real capability limits, not alternate names for completed subscription support or a public hosted launch.

## Durable command and event contract

Phantom's server-side task/command/event state is authoritative. Desktop SQLite is a durable, rebuildable cache. Responses and event batches are size-bounded; local cache compaction is not implemented, so operators must account for retained transcript disk usage and server retention.

Mutations have durable idempotency keys and are not automatically retried after a network failure or 401. After an uncertain acknowledgement, reconnect and query the persisted operation; do not create a replacement prompt under another key. Cloud task creation is lazy until the first prompt, so opening an empty task need not allocate a running sandbox.

The cloud cache commits normalized events and their remote cursor atomically before UI delivery. Transport health is reported separately through `CloudConnection`, so a disconnected reader does not turn a still-running server task into a failed turn. `Event::CloudEvent` carries the session ID, remote sequence and normalized event. History includes `cloudSeq`; the UI merges only newer live events across a history request instead of overwriting streamed output. Duplicate deliveries are harmless; sequence gaps are errors/resync conditions, not permission to skip output.

Pending questions and permissions, session state/configuration, usage and results are cloud state, not ephemeral desktop callbacks. Explicit answers reference the pending request/version. They survive reconnection and can be submitted by another authorized client. Questions are never auto-answered by Suneiro.

The runner is a detached, pinned ACP supervisor, not an HTTP request kept open by the desktop. Ploy scheduling reconciles desired/observed state. A workflow retry is not permission to replay a prompt. A lost runner or host can interrupt a turn; the service must show that outcome and preserve acknowledged history rather than claiming exactly-once shell execution.

Signing out and app shutdown detach event readers only. Cancellation is a separate durable server action. A desktop restart therefore does not wait for cloud-only turns through the updater's local `Activity` calculation. Shared admission observation still accounts for known active cloud turns when deciding whether to admit more local/cloud work.

## Security boundaries

- Ploy native OAuth uses an opt-in public client, bounded callback policy, atomically redeemed code, rotating refresh tokens and audience/scope checks. No embedded desktop client secret or unrestricted CLI session token.
- A trusted issuer/subject mapping, not matching email addresses, identifies a cloud account. Server memberships and resource capabilities authorize tasks.
- The supervisor receives only task-scoped credentials. The operator's project AI token, sandbox control credentials and cross-tenant secrets must never enter an untrusted checkout.
- Long tasks need renewable task-limited inference access. A short-lived delegated gateway token cannot simply be injected once and assumed to last forever.
- Fencing blocks stale control-plane writes but does not by itself stop shell side effects. The service must confirm the old runner stopped before launching a replacement mutator.
- Cloud inference, subscription hosting, source snapshots, remote terminal and publishing are independently negotiated capabilities. Never advertise an unavailable combination based solely on a TypeScript type or a provider's technical login support.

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
