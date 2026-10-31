# Phantom staging rollout

Status: **in progress, not live**. This records actual operations, not a claim that all cloud features are complete.

## Created through Ploy CLI

- Dedicated project: `00028U2Li9kVGU1PNNny` (`phantom-staging`).
- Operator organization: `NaZkmBZEzefI8FmPFBQT`; unrelated organizations were not changed.
- Dedicated PloyGit repository: `00028U2Li7oXKFXmiyhY`, default branch `staging`.
- Target URL: https://phantom-staging-799.meetploy.app — **not healthy/deployed yet**.
- Four initial configuration/secrets entries were applied via CLI standard input. Values were round-trip checked and backed up in the OS credential store; no values are written in this document or command arguments.
- A reviewed immutable snapshot of the initial explicit Phantom deliverables was uploaded only to the new Ploy-owned repository. Deployment source commit: `b38b6f4c39788678b0392ae00d1bd3561f45dafb`; tree: `b03425bd8a82968f2d4d25f1506184b14c6ccb67`. Local Phantom staged changes and unrelated files were preserved.
- Admissions/agent availability remain disabled until the actual runtime recipe, identity and inference paths pass hosted verification.

## Current deployment blocker

The single source push triggered the platform's own build/retry chain. All three attempts failed **before source processing** while the existing Boat runtime initialized its launch environment:

```text
boat writeFile failed: ... TimeoutError: The operation was aborted due to timeout
```

Latest failed deployment: `00028U2wR8IiVt7XNhW7`; correlated sandbox request: `f8b1c5b6-c856-4469-a906-d068d6907a21`. The other two request IDs were `38780b71-ecd2-49b3-b504-fb03045677e5` and `d352a309-ddb5-493c-939c-48a3f397fd19`.

Read-only Cloud Logging queries were scoped to those requests/new project in GCP project `polar-lights-llc`. The workstation's default GCP project is unrelated; no global gcloud or Kubernetes context was changed. Provider filesystem absolute paths are explicitly supported by the installed SDK, so changing path syntax or merely increasing timeouts is not a demonstrated fix.

The existing launch flow also persists the provider handle only after launch-environment writes. A failed write can therefore lose the successfully created machine's handle. The upstream lane is adding durable provisioning-handle tracking and tests; readiness must not be inferred merely because the VM is running.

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

The existing Ploy release path is main-branch image builds followed by an image-update PR in the infrastructure repository. Any unrelated Terraform/configuration drift must remain outside this rollout. The live native OAuth endpoint was absent during inspection; CLI registration/image/AI-management operations require the scoped platform release before execution.

## Remaining work for this rollout

1. Complete, verify and ship the scoped native-client registry/consent, runtime recipe, AI management/managed binding and provisioning reliability changes.
2. Verify the new project can build/deploy; do not repeatedly push the same source or replay uncertain operations as a workaround.
3. Register the native recipe and perform the actual hosted isolation/process proof.
4. Provision scoped access and native browser login using the returned namespaced client ID.
5. Enable managed Ploy AI, discover actual supported inexpensive model IDs and run bounded non-flagship inference tests.
6. Finish repository consent/brokering, public tenant onboarding, related snapshots, reviewed publishing, approved provider-login flows and remaining runtime capabilities; enable only those proven end to end.

See [implementation history](CLOUD-STATUS.md) and [cloud architecture and capability contract](CLOUD.md). This file must be updated with actual deployment URLs, release commits/PRs and verification results as the rollout advances; never substitute fixture success for hosted proof.
