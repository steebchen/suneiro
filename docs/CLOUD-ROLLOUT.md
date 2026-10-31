# Phantom staging rollout

Status: **in progress, not live**. This records actual operations, not a claim that all cloud features are complete.

## Created through Ploy CLI

- Dedicated project: `00028U2Li9kVGU1PNNny` (`phantom-staging`).
- Operator organization: `NaZkmBZEzefI8FmPFBQT`; unrelated organizations were not changed.
- Dedicated PloyGit repository: `00028U2Li7oXKFXmiyhY`, default branch `staging`.
- Target URL: https://phantom-staging-799.meetploy.app — **not healthy/deployed yet**.
- Four initial configuration/secrets entries were applied via CLI standard input. Values were round-trip checked and backed up in the OS credential store; no values are written in this document or command arguments.
- Nonsecret `PHANTOM_PLOY_AI_BASE_URL=https://api.meetploy.com/ai` was subsequently provisioned automatically from the actual CLI-verified public issuer. Managed `env.AI.delegate`/`revoke` supplies credentials; its response remains exactly token/grant ID/expiry and does not invent a public URL field. Handler-private `PLOY_AI_URL` must not reach a guest.
- Initial operator API access was rebound before admission to the canonical verified native owner and public GitHub repository ID. This is an explicit binding, not a cross-account read relaxation; future users start with no authorized repositories.
- A reviewed immutable snapshot of the initial explicit Phantom deliverables was uploaded only to the new Ploy-owned repository. Deployment source commit: `b38b6f4c39788678b0392ae00d1bd3561f45dafb`; tree: `b03425bd8a82968f2d4d25f1506184b14c6ccb67`. Local Phantom staged changes and unrelated files were preserved.
- Admissions/agent availability remain disabled until the actual runtime recipe, identity and inference paths pass hosted verification.

## Current deployment blocker

The single source push triggered the platform's own build/retry chain. All three attempts failed **before source processing** while the existing Boat runtime initialized its launch environment:

```text
boat writeFile failed: ... TimeoutError: The operation was aborted due to timeout
```

Latest failed deployment: `00028U2wR8IiVt7XNhW7`; correlated sandbox request: `f8b1c5b6-c856-4469-a906-d068d6907a21`. The other two request IDs were `38780b71-ecd2-49b3-b504-fb03045677e5` and `d352a309-ddb5-493c-939c-48a3f397fd19`.

All three PR 643 Ploy previews later passed, so these failures are **not evidence of a platform-wide provider outage**. After the baseline rollout, the one authorized same-source health retry failed before checkout/build at `2026-10-31T19:32:17.788Z`: deployment `00028U8NU4aZcdzZxFWz`, request `38ab854d-a9b2-48e0-82bf-b0e8b5928a48`. No Phantom TypeScript/build failure or model inference was observed. Read-only diagnosis reproduced a pre-provider contract mismatch: Boat hashes include `sha256:` while the creation-attempt reservation accepts only 64 hexadecimal characters. The focused correction is PR 646, head `50a2b712b5c40916356cbc7b96b747f7de5581cd`: the producer now returns bare 64-character hexadecimal hashes, without relaxing the reservation validator. Three actual Boat/core composition regressions failed before the fix and pass after it; 252 focused tests, the full 70-task build and all 25 GitHub checks passed. The external Ploy previews still use broken live code and failed before allocation; this circular failure is documented, not reported as green. PR 646 merged normally as `40e20981d595e253e0b481d3448eadd4dd24514f`; no branch-rule/check overrides were used. Infrastructure PR 1680 was held before auto-merge because the plan again contained two dashboard normalizations. Read-only comparison proved the 623-line plan section identical to the previously approved plan after normalizing etags, with no query, filter, threshold or widget-content changes. The user explicitly approved these two updates for this release only. PR 1680 then merged normally as `95f60ce68fedd4c3293eb9b52bb2ceb2fcbd7650`, with only three image-update files and all four required checks passing. The normal deployment must still prove the actual apply scope and Ready services before the controlled health retry. A separate read-only budget audit found that the existing organization selects `xlarge` builds (16 vCPU, 32 GB RAM, 251 GB disk), with no supported project-level size or TTL override. The production build timeout is 60 minutes; derived allocation TTL is 4,200 seconds before potential idle-reuse extension, not the 600-second native-proof budget. Actual global idle settings were not attested through the CLI. The user explicitly accepted keeping the existing builder settings after this disclosure; no per-project limit feature or organization/global changes are requested. One controlled health retry remains gated on the hash fix actually reaching Ready services. This acceptance concerns the existing deployment builder, not additional native-proof machines or indefinite snapshot storage. Do not repeatedly push source, replace global templates or relax validation to bypass the failure.

Read-only Cloud Logging queries were scoped to those requests/new project in GCP project `polar-lights-llc`. The workstation's default GCP project is unrelated; no global gcloud or Kubernetes context was changed. Provider filesystem absolute paths are explicitly supported by the installed SDK, so changing path syntax or merely increasing timeouts is not a demonstrated fix.

The original launch flow persisted the provider handle only after launch-environment writes. PR 643 added durable creation receipts and provisioning-handle tracking with lost-acknowledgement tests. The new failure occurs before provider creation and does not demonstrate that this receipt path ran; readiness must not be inferred merely because a VM is running.

## Runtime recipe decision

The live Ploy sandbox backend is **Boat on GKE Autopilot**, not a Docker daemon. Boat's current official SDK/API does not import OCI images or Dockerfiles. Therefore the local digest-pinned Docker image cannot be falsely marked as the deployed Boat image.

The selected supported path is a separate, project-scoped **Boat-native setup recipe and immutable snapshot**, with:

- Explicit `sourceKind=boat-setup`, reviewed setup-script hash, exact CLI versions and runtime-bundle hash.
- A unique provider snapshot identity and recorded build provenance; no mutable global template replacement.
- `noEnv` stock-machine creation and no product/provider secrets during setup verification.
- Actual root/private-state, UID/GID 10001, cleared groups, NoNewPrivs and descendant-stop verification before enabling tasks.
- A bounded first experiment in the new staging project, at most one machine and ten minutes, with owned-resource cleanup.

Docker image support remains valid for Docker-backed deployments and local tests; it is not evidence of Boat OCI import support.

## Shared-platform release authorization and isolation

The user explicitly approved a dedicated Ploy PR, passing checks/review, merge and scoped rollout of relevant cloud changes and additive migrations. This does not authorize unrelated changes, force operations, verification bypasses or replacing existing sandbox defaults.

The integration worktree is `/tmp/ploy-cloud-foundations`, branch `feat/cloud-foundations`, initially based on current upstream `89f58d0248ce9dbeeed061ef1bdb31ff4ce6f9f0`. Existing unrelated organization-limit/admin edits in the old shared checkout are excluded. Migrations are regenerated against the fresh upstream schema rather than depending on untracked local migration history.

The existing Ploy release path is main-branch image builds followed by an image-update PR in the infrastructure repository. Any unrelated Terraform/configuration drift must remain outside this rollout. The live native OAuth endpoint was absent during the initial inspection; CLI registration/image/AI-management operations still require actual route and owner proof after the scoped platform release.

## Verified source and release review

- App cloud-only commit: `835836eac6eded0c6cebf04f458c934766c0b2ec`; tree `702e4e2cc824869528aedf0ad3e79bac9b6dde2b`. A separate temporary worktree validated the exact staged tree with Rust workspace tests, warning-free Clippy, TypeScript, 45 cloud/chat UI tests and Vite build. Unrelated analytics working changes were excluded and preserved. The normal commit/hook path succeeded; the earlier pre-commit PATH blocker is no longer current. No app push/release was made.
- Ploy baseline PR: https://github.com/meetploy/ploy/pull/643. Initial head `8bb8c7214e05311507b07a70e2d8c07aa896b6bf`, based on newer main `eecbef7b`, had 1,849 focused tests, 23 affected builds and the full 70-task local build passing. Container builds, e2e, migrations/generation and Ploy previews passed remotely; CI lint memory/concurrency and a test-only database guard required corrections rather than verification bypasses.
- Independent review held merge for two real defects: client-consent/revocation lock inversion (three actual PostgreSQL deadlocks reproduced), and lost provider-create acknowledgement without a stable SDK idempotency key. The native lock fix has deterministic PostgreSQL red/green coverage. The provider fix persists creation-attempt metadata and allocation receipts, reuses a same-body SDK key after uncertainty, and refuses drift/expired uncertainty rather than creating another machine. The fixes passed focused review; new head `7dcf34ce05f4ba1fba958a817bb181131ce78538` passed all 26 remote checks and the full local 3,718-test suite before schema execution.
- The provider fix adds a separate nullable `sandbox.creation_attempt` JSONB migration after the original eight-table migration. Reviewed migration folder names must not be destructively rewritten by auto-fix automation.
- Infrastructure image-update automation enables auto-merge. Schema must be applied with the **official tracked Drizzle migrator** and expected-folder/hash verification before newer consumers run. Do not execute generated SQL separately and fabricate migration history. Schema-first execution completed at `2026-10-31T18:02:50Z` through the unchanged official Drizzle migrator in immutable current API image `sha256:44e991be1a58c3187d57e7dd78d5c510558cf3fe9fe292416b44ff955cf80727`. One Job (`ploy-cloud-schema-7dcf34ce`) applied only the two reviewed folders after read-only pending-name/hash verification. Official tracker hashes match `8faf736b4ec2c9e87a22bcbaa9b262ad8dab5a0823792553d9ff880040de6b00` and `675a12e935db7492b7844e2a62c69cc154d6050b3558487f5887a2e0a51547d8`; read-only postchecks confirmed all eight tables and both nullable sandbox columns. No customer rows or existing sandbox defaults were changed. PR 643 subsequently merged as `06b4151c9b5f2d92748d672acb5bcec8271cf86e`. Before the controlled retry, read-only checks confirmed the baseline API, sandbox, worker, internal, database, broker and both handler shards Ready and Updated. A previously observed two-dashboard normalization was disclosed and explicitly accepted by the user; it does not authorize broader infrastructure changes.
- Runtime observation must use the new non-waking inspection facade. Legacy `getProcess` or raw marker `exec` can auto-resume a stopped VM and are not acceptable cleanup/termination evidence.

## Remaining work for this rollout

1. Verify and release the focused Boat creation-hash contract fix, then re-establish a controlled retry gate. The baseline PR, schema-first migration and service rollout are complete; do not rerun migrations or fabricate tracker rows.
2. Verify the new project can build/deploy; do not repeatedly push the same source or replay uncertain operations as a workaround.
3. Register the native recipe and perform the actual hosted isolation/process proof.
4. Provision scoped access and native browser login using the returned namespaced client ID.
5. Enable managed Ploy AI, discover actual supported inexpensive model IDs and run bounded non-flagship inference tests.
6. Finish repository consent/brokering, public tenant onboarding, related snapshots, reviewed publishing, approved provider-login flows and remaining runtime capabilities; enable only those proven end to end. Broker PR 644 (three new tables) and private-execution PR 645 (four new tables plus nullable `sandbox.protected_lease`) require separate explicit production-schema approval. Neither migration, merge nor feature enablement is authorized by baseline continuation. Independent review of PR 645 reproduced a cleanup blocker: accepted asynchronous provider deletion plus failed operation polling and a missing VM could incorrectly be reported as confirmed profile erasure. The source fix at `fab760163f9c6e250c11ef40547b6435c1c973dd` retains durable, scope-bound operation receipts and requires matching completed erasure before releasing the slot. The independent full-service probe now passes across fresh instances, all 26 exact-head CI checks passed, and independent scoped source-security approval was recorded. This is not combined migration or production approval. Missing compute alone is not proof of storage erasure. The two feature branches also have sibling migration snapshots: combine and validate the unapplied graph, regenerate only the second unapplied migration, test a fresh local PostgreSQL database and refresh manifests before requesting production-schema approval.

See [implementation history](CLOUD-STATUS.md) and [cloud architecture and capability contract](CLOUD.md). This file must be updated with actual deployment URLs, release commits/PRs and verification results as the rollout advances; never substitute fixture success for hosted proof.
