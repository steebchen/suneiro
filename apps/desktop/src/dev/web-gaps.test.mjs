import assert from "node:assert/strict";
import test from "node:test";
import { PhantomWebTransport } from "../lib/web/phantomTransport.ts";
import { WebAuth } from "../lib/web/webAuth.ts";
import { filePatch } from "../lib/web/cloudOps.ts";
import { reviewedCloudRequest, parseCloudReview } from "../lib/cloudReview.ts";
import { BROKER_ORIGIN, FAKE_BRANCHES, FAKE_DIFF, FAKE_KEY, FAKE_REPO, PRIVATE_REPO, REVISION, fakePhantom, fakeResolver } from "./fakePhantom.ts";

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

test("workspace commands are validated, revision-bound and use one Idempotency-Key each", async () => {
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

test("a workspace command whose reply is lost is not resent", async () => {
  let drop = null;
  const env = await signedIn(undefined, fakeResolver, (fetch) => async (input, init = {}) => {
    const response = await fetch(input, init);
    const path = new URL(String(input)).pathname;
    if (drop === "ack" && init.method === "POST" && path.endsWith("/workspace")) throw new TypeError("network lost after send");
    if (drop === "observe" && (init.method ?? "GET") === "GET" && path.includes("/commands/")) throw new TypeError("network lost while observing");
    return response;
  });
  try {
    const { ws, taskId } = await startedTask(env);
    const review = parseCloudReview(await env.t.invoke("cloud_workspace_state", { workspaceId: ws.id }));
    const commits = () => env.phantom.requests.filter((r) => r.method === "POST" && r.path === `/v1/tasks/${taskId}/workspace` && r.body.operation === "commit");
    drop = "ack";
    await assert.rejects(env.t.invoke("cloud_workspace_operation", { workspaceId: ws.id, request: reviewedCloudRequest(review, "commit", { message: "once" }, true) }), /network lost after send/);
    assert.equal(commits().length, 1, "the command reached the cloud once and was not sent again");
    drop = "observe";
    await assert.rejects(env.t.invoke("cloud_workspace_operation", { workspaceId: ws.id, request: reviewedCloudRequest(review, "commit", { message: "twice" }, true) }), /durably accepted; observation failed, no mutation was replayed/);
    assert.equal(commits().length, 2, "a lost observation never resubmits the command");
    assert.notEqual(commits()[0].headers["idempotency-key"], undefined);
  } finally {
    env.t.close();
  }
});

test("a tampered PR link is refused", async () => {
  let url = null;
  const env = await signedIn(undefined, fakeResolver, (fetch) => async (input, init = {}) => {
    const response = await fetch(input, init);
    if (url && new URL(String(input)).pathname.includes("/commands/")) {
      const body = await response.json();
      if (body.command?.payload?.operation === "pr") body.command.result.result.url = url;
      return Response.json(body);
    }
    return response;
  });
  try {
    env.phantom.repositories[0] = { ...FAKE_REPO, permissions: ["read", "publish"] };
    const { ws } = await startedTask(env);
    const review = parseCloudReview(await env.t.invoke("cloud_workspace_state", { workspaceId: ws.id }));
    const pr = () => env.t.invoke("cloud_workspace_operation", { workspaceId: ws.id, request: reviewedCloudRequest(review, "pr", { message: "Greet", base: "main" }, true) });
    for (const tampered of [
      "https://github.com/evil/hello/pull/7",
      "https://github.com.evil.test/octo/hello/pull/7",
      "http://github.com/octo/hello/pull/7",
      "https://user@github.com/octo/hello/pull/7",
      "https://github.com/octo/hello/pull/7?next=https://evil.test",
      "https://github.com/octo/hello/pull/7#x",
      "https://github.com/octo/hello/pull/8",
      "https://github.com/octo/hello/issues/7",
      "javascript:alert(1)",
    ]) {
      url = tampered;
      await assert.rejects(pr(), /not bound to this repository/, tampered);
    }
    url = null;
    assert.equal((await pr()).url, "https://github.com/octo/hello/pull/7");
  } finally {
    env.t.close();
  }
});

test("a tampered repository consent link is refused and never kept", async () => {
  let rewrite = null;
  const env = await signedIn(undefined, fakeResolver, (fetch) => async (input, init = {}) => {
    const response = await fetch(input, init);
    if (rewrite && init.method === "POST" && new URL(String(input)).pathname === "/v1/repositories/connect") {
      const body = await response.json();
      return Response.json({ ...body, ...rewrite(body) }, { status: 201 });
    }
    return response;
  });
  try {
    const ticket = "A".repeat(43);
    for (const [name, change] of [
      ["other origin", (b) => ({ consentUrl: b.consentUrl.replace(BROKER_ORIGIN, "https://evil.test") })],
      ["look-alike host", (b) => ({ consentUrl: b.consentUrl.replace("broker.test", "broker.test.evil.test") })],
      ["plain http", (b) => ({ consentUrl: b.consentUrl.replace("https:", "http:") })],
      ["user info", (b) => ({ consentUrl: b.consentUrl.replace("https://", "https://user@") })],
      ["other path", (b) => ({ consentUrl: b.consentUrl.replace("/consent/", "/other/") })],
      ["other consent id", (b) => ({ consentUrl: `${BROKER_ORIGIN}/repository-broker/consent/00000000-0000-4000-8000-000000000999?ticket=${ticket}` })],
      ["extra parameter", (b) => ({ consentUrl: `${b.consentUrl}&next=https://evil.test` })],
      ["fragment", (b) => ({ consentUrl: `${b.consentUrl}#x` })],
      ["short ticket", (b) => ({ consentUrl: b.consentUrl.replace(ticket, "short") })],
      ["javascript", () => ({ consentUrl: "javascript:alert(1)" })],
      ["expired ticket", () => ({ expiresAt: Date.now() - 1000 })],
      ["long-lived ticket", () => ({ expiresAt: Date.now() + 86_400_000 })],
    ]) {
      rewrite = change;
      await assert.rejects(env.t.invoke("cloud_begin_repository_connection", { permissions: ["read"], ttlSeconds: null }), /consent URL|browser ticket/i, name);
      const pending = (await env.t.invoke("cloud_repository_access", { repoId: FAKE_REPO.id })).pendingConnection;
      assert.ok(!pending || (pending.status === "unconfirmed" && !("consentUrl" in pending)), `${name}: nothing usable is kept`);
    }
    rewrite = null;
    const ok = await env.t.invoke("cloud_begin_repository_connection", { permissions: ["read"], ttlSeconds: null });
    assert.equal(new URL(ok.consentUrl).origin, BROKER_ORIGIN);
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
    await assert.rejects(env.t.invoke("create_cloud_workspace", { repoId: PRIVATE_REPO.id, branch: null, pr: 3, revision: "a".repeat(40) }), /not both/);
    await assert.rejects(env.t.invoke("create_cloud_workspace", { repoId: PRIVATE_REPO.id, branch: null, pr: null, revision: "nope" }), /commit SHA/);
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

test("private repositories: branches and pull requests come from the cloud's ref lookup, names and SHAs only", async () => {
  const resolver = async () => {
    throw new Error("the web app must not look up private repositories on GitHub");
  };
  const env = await signedIn(undefined, resolver);
  try {
    env.phantom.repositories.push({ ...PRIVATE_REPO });
    await env.t.invoke("cloud_refresh");
    const lookups = () => env.phantom.requests.filter((r) => r.path.startsWith(`/v1/repositories/${PRIVATE_REPO.id}/refs`));
    const branches = await env.t.invoke("list_branches", { repoId: PRIVATE_REPO.id });
    assert.equal(branches[0].name, "main", "the default branch comes first");
    assert.match(branches[0].subject, /^default · 111111111111/);
    assert.equal(branches.length, FAKE_BRANCHES.length, "pages are followed up to the bound");
    assert.deepEqual(lookups().map((r) => r.path), [`/v1/repositories/${PRIVATE_REPO.id}/refs?kind=branches&page=1`, `/v1/repositories/${PRIVATE_REPO.id}/refs?kind=branches&page=2`]);
    const prs = await env.t.invoke("open_prs", { repoId: PRIVATE_REPO.id });
    assert.deepEqual(prs.map((p) => [p.number, p.headRefName, p.baseRefName, p.isDraft]), [[12, "feature/login-redesign", "main", false], [15, "fix/flaky-checkout-test", "develop", true]]);
    assert.deepEqual(await env.t.invoke("list_branches", { repoId: FAKE_REPO.id }), [], "public repositories keep the GitHub path");

    const created = async (args) => {
      const before = env.phantom.requests.length;
      await startedTask(env, PRIVATE_REPO.id, args);
      return env.phantom.requests.slice(before).find((r) => r.method === "POST" && r.path === "/v1/tasks").body.source;
    };
    const before = lookups().length;
    assert.deepEqual(await created({ branch: "develop" }), { repositoryId: PRIVATE_REPO.id, revision: "2".repeat(40) });
    assert.deepEqual(await created({ pr: 12 }), { repositoryId: PRIVATE_REPO.id, revision: "3".repeat(40) });
    assert.deepEqual(await created({}), { repositoryId: PRIVATE_REPO.id, revision: "1".repeat(40) }, "no choice starts from the default branch");
    assert.equal(lookups().length, before, "a fresh lookup from the dialog is reused, not repeated");
    await assert.rejects(env.t.invoke("create_cloud_workspace", { repoId: PRIVATE_REPO.id, branch: null, pr: 99 }), /#99 is not open/);
    await assert.rejects(env.t.invoke("create_cloud_workspace", { repoId: PRIVATE_REPO.id, branch: "gone", pr: null }), /gone was not found/);
    assert.ok(!env.phantom.requests.some((r) => JSON.stringify(r).match(/ghs_|github_pat|token=/)), "no GitHub credential is ever involved");
  } finally {
    env.t.close();
  }
});

test("a tampered ref lookup is refused and without the lookup the commit SHA still works", async () => {
  const env = await signedIn(undefined, fakeResolver, (fetch) => async (input, init = {}) => {
    const response = await fetch(input, init);
    if (new URL(String(input)).pathname.endsWith("/refs") && response.ok) {
      const body = await response.json();
      return Response.json({ ...body, repositoryId: "github_1", refs: [{ name: "main", sha: "not-a-sha" }] });
    }
    return response;
  });
  try {
    env.phantom.repositories.push({ ...PRIVATE_REPO });
    await env.t.invoke("cloud_refresh");
    await assert.rejects(env.t.invoke("list_branches", { repoId: PRIVATE_REPO.id }), /another repository or page/);
  } finally {
    env.t.close();
  }
  const off = await signedIn({ refs: false });
  try {
    off.phantom.repositories.push({ ...PRIVATE_REPO });
    await off.t.invoke("cloud_refresh");
    await assert.rejects(off.t.invoke("list_branches", { repoId: PRIVATE_REPO.id }), /start from a commit SHA/);
    const { ws } = await startedTask(off, PRIVATE_REPO.id, { revision: "a".repeat(40) });
    assert.equal(ws.branch, "aaaaaaaaaaaa");
  } finally {
    off.t.close();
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
