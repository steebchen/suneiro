# Cloud implementation handoff — 2026-10-30

**Working local/private-beta implementation, not completion of the entire cloud product or a public rollout.** No production configuration or resources were changed. No real-provider prompt, subscription login or model charge was exercised.

## Implemented

- Suneiro Local/Cloud task creation, capability-driven models, Ploy native PKCE callback, OS-vault desktop credentials, explicit provider API-key connections, cloud file/diff reads and reconnect-safe chat/questions.
- Core task-boundary dispatch: opaque cloud locations never fall through to local ACP, git, setup scripts, terminals, legacy reviewers or local delegation. Local use remains account-free.
- Durable remote cursor/cache and read-only offline hydration; device connection loss is distinct from authoritative task failure. Pending questions and notification deduplication survive a desktop restart.
- Phantom API-key-first API, SDK and generated OpenAPI, tenant/resource authorization, optional Ploy identity adapter, durable commands/events/questions, detached ACP supervisor, reconciliation, cancellation, results and guarded workspace operations.
- One encrypted, explicit API-key connection per agent family. These are not subscription connections.
- Renewable task-scoped Ploy AI integration, immutable command receipts, process fencing, private supervisor journal, UID separation, notification draining and original per-turn usage accounting.
- Upstream Ploy native public-client OAuth, atomic code redemption/rotating refresh, deterministic detached process IDs, workflow acknowledgement safety, delegated AI credentials/limits/revocation and operator-approved per-project Docker image policy.
- Bounded-beta service storage with admission/log limits and reserved terminal/control capacity. This is not an unbounded normalized event store.

## Verified locally

| Area | Evidence |
| --- | --- |
| Suneiro Rust | `cargo test --workspace`, `cargo clippy --workspace --all-targets -- -D warnings` passed. Test fixtures used a command-scoped `commit.gpgsign=false` after the user's GPG process hit a memory-allocation error; no user/global git configuration was changed. |
| Suneiro TypeScript/UI | `pnpm typecheck`, `pnpm --filter desktop test` (20 tests), Vite build and actual browser mock smoke passed. Existing Vite CSS-highlight/chunk-size warnings remain. |
| Cloud-specific Rust | 17 cloud tests plus dispatch/notification/admission guards cover lost acknowledgements, PKCE, refresh serialization/no replay, SQLite restart, offline questions, immutable cursors, ownership and no-local-process fallback. |
| Phantom | Typecheck, lint and build passed; `PHANTOM_TEST_IMAGE=phantom-agent:local pnpm test`: 175 passed, none failed/skipped. |
| Real Docker + Ploy | Actual upstream SandboxManager/DockerRuntime: one runner after lost start acknowledgement, API disk recreation, second-client answer, one prompt/result, pinned public checkout, artifacts, UID isolation and descendant cleanup passed. Official Claude/Codex/OpenCode ACP initialize passed, without real session/prompt/provider requests. |
| Actual Ploy workerd | Production worker bundle, `env.vars`, authorized 200/unauthorized 401, DB reads and ARTIFACTS put/get/delete passed. Sandbox/cron/provider execution was not exercised by this worker-only smoke. |
| Upstream Ploy | Foundations lane reports 839 affected tests/46 suites and 19 affected builds passed; full root build remains blocked by pre-existing unrelated organization-limit types. See its manifest for exact scope. |
| Website | Matching local/cloud credential copy, lint/typecheck and Next production build passed with Node 24. Only `src/app/page.tsx` was committed (`c409930`); pre-existing README/marketing changes were not included. |

Docker and worker fixtures cleaned only their own containers, volumes, processes and temporary data. The Docker smoke used a compatible default-capability profile, not Ploy's all-capabilities-dropped `harden: true`; production minimum-capability isolation is still a release gate.

## Remaining scope / release blockers

1. **Remote rollout:** apply reviewed Ploy schema/code/config changes, register the native client, create/configure the isolated Phantom project and image policy, configure tenant/repository grants and funded AI, then run hosted staging tests/soak. These production/shared-platform changes require approval; local tests are not a hosted rollout.
2. **Subscriptions:** provider-approved subscription custody/login for Claude, Codex and OpenCode is not implemented. Existing API keys must not be relabeled as subscriptions or collected through unofficial login/token-scraping flows.
3. **Private repositories and publishing:** a user/repository-scoped source credential broker and push/PR authorization are not implemented. Initial source verification is anonymous public GitHub at an immutable commit; inaccessible/private sources fail before acceptance.
4. **Full cloud desktop parity:** images, active-turn steering, remote terminal and desktop checkpoint restoration are not advertised by this initial backend. Phantom's guarded workspace API is broader than the desktop integration.
5. **Safe worker webhooks:** Node delivery is signed and DNS-pinned; workerd registration/delivery stays disabled until a safe transport exists. Polling/SSE and durable questions are available independently.
6. **Infrastructure/provider proof:** billed provider/gateway conformance, full off-device checkout/CLI-state recovery, native OS-keychain live exercise and a hosted staging soak remain unverified.
7. **Open sign-up behind the plan gate (staged):** the desktop handles Phantom's `plan` access mode (anyone can sign up, no waitlist/invitation; new work needs a verified email, 403 `email_verification_required`, and a paid plan, 402 `plan_required`; no free plan). It takes effect per deployment when Phantom runs with `access.mode=plan` and plan enforcement on. Production is not switched yet; 403 `cloud_invite_required` stays handled for deployments still in invite mode.
8. **Public-service scale:** normalized append-only storage, larger retention/recovery policies and self-service repository onboarding remain beyond the bounded, allowlisted beta.

## Repositories and next entry points

- App: `docs/CLOUD.md`, `crates/core/src/backend.rs`, `crates/core/src/cloud/` and cloud UI components.
- Phantom: `/Users/steebchen/projects/phantom/README.md`, `docs/VERIFICATION.md`, `docs/API.md`, `docs/OPERATIONS.md`, `docs/STAGING-SMOKE.md`, `docs/WORKER-SMOKE.md`, `packages/protocol/src/index.ts` and `docs/openapi.json`.
- Ploy: `/Users/steebchen/projects/ploy/ploy/docs/upstream-foundations.md`, `docs/native-oauth.md`, `docs/sandbox-project-policies.md` and AI delegation docs.
- Suneiro app changes are staged but **not committed**: the automatic pre-commit command cannot find `cargo`, even though explicit-PATH checks pass. No checks were bypassed. Phantom's explicit deliverable files are staged, excluding pre-existing tracked `.empryo` state. Ploy changes remain uncommitted. No pushes were made.

Continue unfinished code in the visible Phantom/Ploy project lanes. Do not turn unsupported capability flags on, reuse broad Ploy/maintainer credentials or change production defaults simply to make a demo launch.
