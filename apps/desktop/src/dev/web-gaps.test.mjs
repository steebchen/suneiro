import assert from "node:assert/strict";
import test from "node:test";
import { PhantomWebTransport } from "../lib/web/phantomTransport.ts";
import { WebAuth } from "../lib/web/webAuth.ts";
import { filePatch } from "../lib/web/cloudOps.ts";
import { reviewedCloudRequest, parseCloudReview } from "../lib/cloudReview.ts";
import { BROKER_ORIGIN, FAKE_DIFF, FAKE_KEY, FAKE_REPO, PRIVATE_REPO, REVISION, fakePhantom, fakeResolver } from "./fakePhantom.ts";

// The web app's parity with the desktop cloud features: review/diffs/file mentions,
// private repositories through browser consent, related chats and push/PR.
/** `wrap` lets a test sit between the transport and the fake Phantom (drop replies, tamper with results). */
async function signedIn(options, resolveRevision = fakeResolver, wrap = (fetch) => fetch) {
  const phantom = fakePhantom(options);
  const auth = new WebAuth({ endpoint: phantom.endpoint, redirectUri: "https://app.test/", fetch: phantom.fetch });
  let n = 0;
  const t = new PhantomWebTransport({ endpoint: phantom.endpoint, auth, fetch: wrap(phantom.fetch), resolveRevision, reconnectMs: 5, uuid: () => `10000000-0000-4000-8000-${String(++n).padStart(12, "0")}` });
  const events = [];
  await t.subscribe((batch) => events.push(...batch));
  await t.invoke("cloud_connect_key", { apiKey: FAKE_KEY });
  return { phantom, t, events };
}

async function startedTask(env, repoId = FAKE_REPO.id, extra = {}) {
  const ws = await env.t.invoke("create_cloud_workspace", { repoId, branch: null, pr: null, ...extra });
  const [session] = await env.t.invoke("list_sessions", { workspaceId: ws.id });
  await env.t.invoke("send_prompt", { sessionId: session.id, text: "Greet politely", images: [] });
  const taskId = [...env.phantom.tasks.keys()].at(-1);
  return { ws, session, taskId };
}

test("changes: the review lists changed files with stats, diffs split per file, mentions index the live tree", async () => {
  const env = await signedIn();
  try {
    const { ws } = await startedTask(env);
    assert.deepEqual(await env.t.invoke("changed_files", { workspaceId: ws.id }), [], "passive reads never start a review");
    const review = parseCloudReview(await env.t.invoke("cloud_workspace_state", { workspaceId: ws.id }));
    assert.deepEqual(review.files.map((f) => [f.path, f.additions, f.deletions]), [["src/hello.ts", 2, 1], ["src/hello.test.ts", 3, 0]]);
    assert.equal(review.diff, FAKE_DIFF);
    assert.deepEqual((await env.t.invoke("changed_files", { workspaceId: ws.id })).map((f) => f.path), ["src/hello.ts", "src/hello.test.ts"]);
    const patch = await env.t.invoke("file_diff", { workspaceId: ws.id, path: "src/hello.test.ts" });
    assert.match(patch, /^diff --git a\/src\/hello\.test\.ts/);
    assert.doesNotMatch(patch, /hello\.ts b\/src\/hello\.ts/);
    const files = await env.t.invoke("list_files", { workspaceId: ws.id });
    assert.deepEqual(files, ["README.md", "package.json", "src/hello.test.ts", "src/hello.ts", "src/index.ts"]);
    assert.ok(!env.phantom.requests.some((r) => r.path.includes("node_modules")), "dependency folders are not indexed");
    assert.ok(env.phantom.requests.filter((r) => r.path.includes("/files?")).every((r) => r.method === "GET"), "the file index only reads");
  } finally {
    env.t.close();
  }
});

test("the @-mention index holds its cap even when one listing is huge", async () => {
  const huge = Array.from({ length: 20001 }, (_, i) => ({ name: `f${i}.ts`, path: `f${i}.ts`, type: "file" }));
  const env = await signedIn(undefined, fakeResolver, (fetch) => async (input, init) => {
    if (new URL(String(input)).pathname.endsWith("/files")) return Response.json({ files: [...huge, { name: "src", path: "src", type: "directory" }] });
    return fetch(input, init);
  });
  try {
    const { ws } = await startedTask(env);
    await env.t.invoke("cloud_workspace_state", { workspaceId: ws.id });
    const files = await env.t.invoke("list_files", { workspaceId: ws.id });
    assert.equal(files.length, 5000, "never more than MAX_INDEX_FILES paths");
    assert.ok(files.includes("src/hello.ts") && files.includes("src/hello.test.ts"), "reviewed files are always offered");
  } finally {
    env.t.close();
  }
});

test("workspace commands are revision-bound, confirmed and never resent", async () => {
  const env = await signedIn();
  try {
    const { ws, taskId } = await startedTask(env);
    await assert.rejects(env.t.invoke("cloud_workspace_operation", { workspaceId: ws.id, request: { operation: "commit", message: "x" } }), /expected revision/);
    await assert.rejects(env.t.invoke("cloud_workspace_operation", { workspaceId: ws.id, request: { operation: "review", branch: "main" } }), /Publish parameters/);
    await assert.rejects(env.t.invoke("cloud_workspace_operation", { workspaceId: ws.id, request: { operation: "read", path: "../etc/passwd" } }), /repository-relative/);
    const review = parseCloudReview(await env.t.invoke("cloud_workspace_state", { workspaceId: ws.id }));
    const commit = await env.t.invoke("cloud_workspace_operation", { workspaceId: ws.id, request: reviewedCloudRequest(review, "commit", { message: "Greet politely" }, true) });
    assert.equal(commit.commit, "d".repeat(40));
    const posted = env.phantom.requests.filter((r) => r.path === `/v1/tasks/${taskId}/workspace`);
    assert.equal(new Set(posted.map((r) => r.headers["idempotency-key"])).size, posted.length, "one Idempotency-Key per command");
  } finally {
    env.t.close();
  }
});

test("push and PR publish only the task's own branch and accept only this repository's PR URL", async () => {
  const env = await signedIn();
  try {
    const { ws, taskId } = await startedTask(env);
    const review = parseCloudReview(await env.t.invoke("cloud_workspace_state", { workspaceId: ws.id }));
    // The public fixture repository has read permission only: publishing is refused before any request.
    await assert.rejects(env.t.invoke("cloud_workspace_operation", { workspaceId: ws.id, request: reviewedCloudRequest(review, "push", {}, true) }), /publish permission/);
    assert.ok(!env.phantom.requests.some((r) => r.body?.operation === "push"), "nothing was submitted");
    env.phantom.repositories[0] = { ...FAKE_REPO, permissions: ["read", "publish"] };
    await env.t.invoke("cloud_refresh");
    await assert.rejects(env.t.invoke("cloud_workspace_operation", { workspaceId: ws.id, request: { ...reviewedCloudRequest(review, "push", {}, true), branch: "main" } }), /own branch/);
    const pushed = await env.t.invoke("cloud_workspace_operation", { workspaceId: ws.id, request: reviewedCloudRequest(review, "push", {}, true) });
    assert.equal(pushed.branch, `phantom/task-${taskId}`);
    const pr = await env.t.invoke("cloud_workspace_operation", { workspaceId: ws.id, request: reviewedCloudRequest(review, "pr", { message: "Greet politely", base: "main" }, true) });
    assert.equal(pr.url, "https://github.com/octo/hello/pull/7");
    const sent = env.phantom.requests.filter((r) => r.path.endsWith("/workspace") && ["push", "pr"].includes(r.body.operation));
    assert.deepEqual(sent.map((r) => r.body.branch), [`phantom/task-${taskId}`, `phantom/task-${taskId}`]);
    assert.ok(sent.every((r) => !JSON.stringify(r).match(/token|ghs_|github_pat/i)), "no credential travels from the browser");
  } finally {
    env.t.close();
  }
});

test("private repositories: browser consent through the cloud broker, explicit start commit, no GitHub lookups", async () => {
  const resolver = async () => {
    throw new Error("the web app must not look up private repositories on GitHub");
  };
  const env = await signedIn(undefined, resolver);
  try {
    const started = await env.t.invoke("cloud_begin_repository_connection", { permissions: ["read", "publish"], ttlSeconds: null });
    const url = new URL(started.consentUrl);
    assert.equal(url.origin, BROKER_ORIGIN);
    assert.equal(url.pathname, `/repository-broker/consent/${started.consentId}`);
    assert.equal((await env.t.invoke("cloud_repository_access", { repoId: FAKE_REPO.id })).pendingConnection.status, "pending");
    assert.ok(!JSON.stringify((await env.t.invoke("cloud_repository_access", { repoId: FAKE_REPO.id })).pendingConnection).includes("consentUrl"), "the one-time ticket URL is not kept");
    assert.equal((await env.t.invoke("cloud_repository_connection", { consentId: started.consentId })).status, "pending");
    env.phantom.approve(started.consentId);
    const active = await env.t.invoke("cloud_repository_connection", { consentId: started.consentId });
    assert.equal(active.selection.repository.id, PRIVATE_REPO.id);
    const repos = await env.t.invoke("list_repos");
    assert.deepEqual(repos.find((r) => r.id === PRIVATE_REPO.id), { id: PRIVATE_REPO.id, name: "octo/secret", path: "https://github.com/octo/secret", defaultBranch: "main", visibility: "private" });
    await assert.rejects(env.t.invoke("create_cloud_workspace", { repoId: PRIVATE_REPO.id, branch: null, pr: null }), /commit SHA/);
    await assert.rejects(env.t.invoke("create_cloud_workspace", { repoId: PRIVATE_REPO.id, branch: null, pr: 3 }), /PR head commit/);
    const sha = "a".repeat(40);
    const { ws } = await startedTask(env, PRIVATE_REPO.id, { revision: sha, branch: "develop" });
    assert.equal(ws.baseBranch, "develop");
    const create = env.phantom.requests.find((r) => r.method === "POST" && r.path === "/v1/tasks" && r.body.source.repositoryId === PRIVATE_REPO.id);
    assert.deepEqual(create.body.source, { repositoryId: PRIVATE_REPO.id, revision: sha });
  } finally {
    env.t.close();
  }
});

test("a private task whose pasted commit fails at launch explains what to do", async () => {
  const wrong = "e".repeat(40);
  const env = await signedIn({ launchFails: (body) => body.source.revision === wrong });
  try {
    env.phantom.repositories.push({ ...PRIVATE_REPO });
    await env.t.invoke("cloud_refresh");
    const { ws, session } = await startedTask(env, PRIVATE_REPO.id, { revision: wrong });
    const errors = env.events.filter((e) => e.type === "sessionState" && e.sessionId === session.id && e.state === "error").map((e) => e.error);
    assert.ok(errors.length > 0, "the failed launch reaches the chat");
    for (const error of errors) assert.match(error, /could not start this task from commit eeeeeeeeeeee of octo\/secret.*archive this task and start a new one/);
    const history = await env.t.invoke("session_events", { sessionId: session.id });
    assert.ok(history.some((e) => e.type === "sessionState" && /could not start this task from commit/.test(e.error ?? "")), "replayed history explains it too");
    assert.equal(ws.repoId, PRIVATE_REPO.id);
    // A task that ran is never relabelled as a launch failure.
    const ok = await startedTask(env, PRIVATE_REPO.id, { revision: "a".repeat(40) });
    assert.ok(!env.events.some((e) => e.type === "sessionState" && e.sessionId === ok.session.id && /could not start/.test(e.error ?? "")));
  } finally {
    env.t.close();
  }
});

test("private repository consent needs the signed-in account owner", async () => {
  const env = await signedIn({ nativeOwner: false });
  await assert.rejects(env.t.invoke("cloud_begin_repository_connection", { permissions: ["read"], ttlSeconds: null }), /account owner/);
  assert.ok(!env.phantom.requests.some((r) => r.path === "/v1/repositories/connect"));
});

test("related chats: a child is a new task from a frozen snapshot of the source's committed HEAD, rebuilt after reload", async () => {
  const env = await signedIn();
  try {
    const { session, taskId } = await startedTask(env);
    const child = await env.t.invoke("create_related_cloud_workspace", { parentSessionId: session.id, relation: "child", agentId: null, model: null, effort: null });
    const [childSession] = await env.t.invoke("list_sessions", { workspaceId: child.id });
    assert.equal(childSession.parentSessionId, session.id);
    const ops = env.phantom.requests.filter((r) => r.path === `/v1/tasks/${taskId}/workspace`).map((r) => r.body.operation);
    assert.deepEqual(ops, ["list", "source_snapshot"]);
    await env.t.invoke("send_prompt", { sessionId: childSession.id, text: "Write docs", images: [] });
    const create = env.phantom.requests.filter((r) => r.method === "POST" && r.path === "/v1/tasks").at(-1);
    assert.equal(create.body.parentTaskId, taskId);
    assert.match(create.body.sourceSnapshotId, /^[0-9a-f-]{36}$/);
    assert.equal(create.body.source.revision, REVISION);
    const grandchild = await env.t.invoke("create_related_cloud_workspace", { parentSessionId: childSession.id, relation: "child", agentId: null, model: null, effort: null });
    assert.ok(grandchild.id);
    env.t.close();

    const t2 = new PhantomWebTransport({ endpoint: env.phantom.endpoint, auth: new WebAuth({ endpoint: env.phantom.endpoint, redirectUri: "https://app.test/", fetch: env.phantom.fetch }), fetch: env.phantom.fetch, resolveRevision: fakeResolver });
    await t2.invoke("cloud_connect_key", { apiKey: FAKE_KEY });
    await t2.invoke("list_workspaces");
    const childTask = [...env.phantom.tasks.keys()].at(-1);
    const [reloaded] = await t2.invoke("list_sessions", { workspaceId: childTask });
    assert.equal(reloaded.parentSessionId, taskId, "the hierarchy comes back from the task's parentTaskId");
    t2.close();
  } finally {
    env.t.close();
  }
});

test("filePatch picks quoted and new-file sections", () => {
  assert.match(filePatch(FAKE_DIFF, "src/hello.ts"), /Greets by name/);
  assert.equal(filePatch(FAKE_DIFF, "missing.ts"), "");
});
