import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { api } from "../lib/api.ts";
import { setTransport, transport, UnsupportedCommand } from "../lib/transport.ts";
import { tauriTransport } from "../lib/tauriTransport.ts";
import { PhantomWebTransport, readSse } from "../lib/web/phantomTransport.ts";
import { WebAuth } from "../lib/web/webAuth.ts";
import { applyEvents, emptyTranscript } from "../lib/transcript.ts";
import { FAKE_KEY, FAKE_REPO, REVISION, fakePhantom, fakeResolver } from "./fakePhantom.ts";

const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

function web(options) {
  const phantom = fakePhantom(options);
  const auth = new WebAuth({ endpoint: phantom.endpoint, redirectUri: "https://app.test/", fetch: phantom.fetch });
  let n = 0;
  const t = new PhantomWebTransport({ endpoint: phantom.endpoint, auth, fetch: phantom.fetch, resolveRevision: fakeResolver, reconnectMs: 5, uuid: () => `10000000-0000-4000-8000-${String(++n).padStart(12, "0")}` });
  const events = [];
  void t.subscribe((batch) => events.push(...batch));
  return { phantom, auth, t, events };
}

async function signedIn(options) {
  const env = web(options);
  await env.t.invoke("cloud_connect_key", { apiKey: FAKE_KEY });
  return env;
}

const unwrap = (events, sessionId) => events.filter((e) => e.type === "cloudEvent" && e.sessionId === sessionId).map((e) => ({ ...e.event, cloudSeq: e.seq }));

test("both transports implement the same Transport interface", () => {
  const { t } = web();
  for (const candidate of [tauriTransport, t]) {
    assert.ok(["tauri", "web"].includes(candidate.kind));
    for (const method of ["invoke", "subscribe", "stream"]) assert.equal(typeof candidate[method], "function", `${candidate.kind}.${method}`);
  }
  assert.equal(transport(), tauriTransport, "desktop default is the Tauri transport");
});

test("the web cloud subset uses the desktop command names and argument shapes", () => {
  const { t } = web();
  const tauri = source("../../src-tauri/src/lib.rs");
  const list = tauri.slice(tauri.indexOf("generate_handler!["), tauri.indexOf("])", tauri.indexOf("generate_handler![")));
  const desktop = new Set([...list.matchAll(/([a-z_]+),/g)].map((m) => m[1]));
  const apiSource = source("../lib/api.ts");
  // The one deliberate exception: the private-repository picker reads the cloud's ref lookup
  // (full SHAs, whether the list was cut short). The desktop lists refs with git instead.
  // And billing: the desktop has no hosted pages to come back from.
  const webOnly = new Set(["private_repository_refs", "cloud_billing_checkout", "cloud_billing_portal", "cloud_keep_drafts"]);
  // Root's links carry cloud task ids, which the web app has to look up.
  webOnly.add("find_task");
  // The desktop archives cloud tasks; deleting one, and what the tab still holds of it, is the web's.
  webOnly.add("delete_cloud_chat").add("discard_attachments");
  // A sent message that was back in the composer is read again instead of being kept in the browser.
  webOnly.add("cloud_sent_message").add("cloud_message_sent");
  // The Mac's Root has its own model setting, and no chat in the cloud to delete.
  webOnly.add("set_root_model").add("set_root_always_allow").add("delete_root_chat");
  // What the cloud's Root remembers is the cloud's, too.
  // Schedules are the web app's page.
  for (const command of ["cloud_schedules", "root_memories", "add_root_memory", "change_root_memory", "remove_root_memory", "clear_root_memory", "root_claude", "connect_root_claude", "disconnect_root_claude"]) webOnly.add(command);
  // The messages that wait in the cloud (`features.messageQueue`): the Mac app keeps its own.
  for (const command of ["queue_message", "queue_change", "queue_editing", "queue_lookup", "queue_refresh"]) webOnly.add(command);
  // The Mac app shows tasks with several repositories, but only the web app creates them.
  webOnly.add("add_task_repository").add("remove_task_repository");
  // The desktop knows its sign-in without asking the cloud.
  webOnly.add("cloud_resume");
  // The Mac's core keeps no drafts for the way back from GitHub.
  webOnly.add("cloud_end_connection");
  // The web app leaves for the hosted pages; the Mac app waits for the browser's answer (`cloud_begin_sign_in`).
  for (const command of ["cloud_sign_in", "cloud_sign_up", "cloud_forgot_password_url", "cloud_connect_key"]) {
    assert.ok(!desktop.has(command), command);
    webOnly.add(command);
  }
  for (const command of ["cloud_begin_sign_in", "cloud_finish_sign_in", "cloud_cancel_sign_in"]) assert.ok(desktop.has(command), command);
  assert.ok(!desktop.has("cloud_resend_verification"));
  for (const command of Object.keys(t.handlers)) {
    if (!webOnly.has(command)) assert.ok(desktop.has(command), `${command} is a Tauri command`);
    assert.ok(apiSource.includes(`"${command}"`), `${command} is called from api.ts`);
  }
});

test("api.ts goes through the installed transport; the Tauri transport forwards unchanged", async () => {
  const original = globalThis.window;
  const calls = [];
  globalThis.window = { __TAURI_INTERNALS__: { invoke: async (command, args) => (calls.push({ command, args }), null) } };
  try {
    await api.sendPrompt("s1", "hi", ["a.png"]);
    await api.cancelPrompt("s1");
    assert.deepEqual(calls, [
      { command: "send_prompt", args: { sessionId: "s1", text: "hi", images: ["a.png"] } },
      { command: "cancel_prompt", args: { sessionId: "s1" } },
    ]);
    const { t } = await signedIn();
    setTransport(t);
    assert.deepEqual((await api.listRepos()).map((r) => r.id), [FAKE_REPO.id]);
    assert.equal(calls.length, 2, "web calls never reach Tauri");
    await assert.rejects(api.createWorkspace("repo"), UnsupportedCommand);
    await assert.rejects(api.terminalOpen("w", "t", 80, 24, null, () => {}, () => {}), /terminals/);
  } finally {
    setTransport(tauriTransport);
    globalThis.window = original;
  }
});

test("signed out: reads are empty and the account is not connected", async () => {
  const { t } = web();
  assert.equal((await t.invoke("cloud_account")).connected, false);
  assert.deepEqual(await t.invoke("list_workspaces"), []);
  await assert.rejects(t.invoke("cloud_capabilities"), /Sign in/);
});

test("capabilities hide features the web does not implement", async () => {
  const { t } = await signedIn();
  const caps = await t.invoke("cloud_capabilities");
  assert.equal(caps.features.recovery, false);
  for (const shared of ["relatedTasks", "workspaceReview", "workspaceCommands", "repositoryConnections", "privateRepositories"]) assert.equal(caps.features[shared], true, `${shared} passes through`);
  assert.equal(caps.features.steering, true);
  assert.deepEqual((await t.invoke("list_agents")).map((a) => a.id), ["claude", "codex"]);
});

test("draft -> first prompt creates the task, replays history and continues over SSE", async () => {
  const { t, phantom, events } = await signedIn();
  try {
    const ws = await t.invoke("create_cloud_workspace", { repoId: FAKE_REPO.id, branch: null, pr: null });
    assert.match(ws.path, /^phantom:\/\//);
    const [session] = await t.invoke("list_sessions", { workspaceId: ws.id });
    assert.equal(session.agentId, "claude");
    assert.deepEqual(await t.invoke("session_events", { sessionId: session.id }), []);
    await t.invoke("connect_session", { sessionId: session.id });
    assert.ok(events.some((e) => e.type === "sessionState" && e.sessionId === session.id && e.state === "idle"));
    await t.invoke("configure_cloud_session", { sessionId: session.id, agentId: "codex", model: "gpt-cheap", effort: null });
    await t.invoke("send_prompt", { sessionId: session.id, text: "Add tests", images: [] });
    const create = phantom.requests.find((r) => r.method === "POST" && r.path === "/v1/tasks");
    assert.deepEqual(create.body, { source: { repositoryId: FAKE_REPO.id, revision: REVISION }, agent: { family: "codex", plan: false, model: "gpt-cheap" }, prompt: "Add tests" });
    await assert.rejects(t.invoke("configure_cloud_session", { sessionId: session.id, agentId: "claude", model: null, effort: null }), /already started/);
    const history = await t.invoke("session_events", { sessionId: session.id });
    // The sixth is the saved diff's `artifact` event, which only counts (`changesStored`) and which the transcript leaves out.
    assert.deepEqual(history.map((e) => e.cloudSeq), [1, 2, 3, 4, 5, 6]);
    assert.deepEqual(history.at(-1), { type: "changesStored", sessionId: session.id, cloudSeq: 6 });
    assert.deepEqual(applyEvents(emptyTranscript(), history).items, applyEvents(emptyTranscript(), history.slice(0, -1)).items);
    assert.match(JSON.stringify(applyEvents(emptyTranscript(), history)), /Done: Add tests/);
    assert.equal((await t.invoke("cloud_saved_changes", { workspaceId: ws.id })).base, REVISION);
    await t.invoke("send_prompt", { sessionId: session.id, text: "And docs", images: [] });
    const live = unwrap(events, session.id);
    assert.ok(live.some((e) => e.type === "userMessage" && e.text === "And docs"));
    assert.deepEqual([...new Set(live.map((e) => e.cloudSeq))].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], "every sequence number arrives, none twice after dedup");
    const writes = phantom.requests.filter((r) => r.method !== "GET");
    assert.ok(writes.every((r) => r.headers["idempotency-key"]));
    assert.equal(new Set(writes.map((r) => r.headers["idempotency-key"])).size, writes.length, "one key per write");
    assert.ok(phantom.requests.some((r) => r.headers.accept === "text/event-stream"), "live events use SSE");
  } finally {
    t.close();
  }
});

test("existing tasks are listed; answers carry the pending request version", async () => {
  const env = await signedIn();
  const draft = await env.t.invoke("create_cloud_workspace", { repoId: FAKE_REPO.id, branch: "dev", pr: null });
  assert.equal(draft.branch, "dev");
  const [draftSession] = await env.t.invoke("list_sessions", { workspaceId: draft.id });
  await env.t.invoke("send_prompt", { sessionId: draftSession.id, text: "Work", images: [] });
  env.t.close();
  const taskId = [...env.phantom.tasks.keys()][0];
  env.phantom.ask(taskId, "question", "q/1");
  env.phantom.ask(taskId, "permission", "p1");

  // A fresh tab rebuilds everything from Phantom.
  const t2 = new PhantomWebTransport({ endpoint: env.phantom.endpoint, auth: new WebAuth({ endpoint: env.phantom.endpoint, redirectUri: "https://app.test/", fetch: env.phantom.fetch }), fetch: env.phantom.fetch, resolveRevision: fakeResolver, reconnectMs: 5 });
  try {
    const seen = [];
    await t2.subscribe((b) => seen.push(...b));
    await t2.invoke("cloud_connect_key", { apiKey: FAKE_KEY });
    const [ws] = await t2.invoke("list_workspaces");
    assert.equal(ws.id, taskId);
    assert.equal(ws.title, "Work");
    const [session] = await t2.invoke("list_sessions", { workspaceId: ws.id });
    await t2.invoke("connect_session", { sessionId: session.id });
    assert.ok(seen.some((e) => e.type === "question" && e.requestId === "q/1"));
    assert.ok(seen.some((e) => e.type === "permissionRequest" && e.requestId === "p1"));
    await t2.invoke("answer_question", { sessionId: session.id, requestId: "q/1", response: { action: "accept", content: { choice: "a" } } });
    await assert.rejects(t2.invoke("respond_permission", { sessionId: session.id, requestId: "p1", optionId: "not-offered" }), /not offered/);
    await t2.invoke("respond_permission", { sessionId: session.id, requestId: "p1", optionId: "allow" });
    const answers = env.phantom.requests.filter((r) => r.path.endsWith("/answer"));
    assert.deepEqual(answers.map((r) => [r.path, r.body]), [
      [`/v1/tasks/${taskId}/questions/q%2F1/answer`, { expectedVersion: 3, response: { action: "accept", content: { choice: "a" } } }],
      [`/v1/tasks/${taskId}/permissions/p1/answer`, { expectedVersion: 2, response: { outcome: { outcome: "selected", optionId: "allow" } } }],
    ]);
    await assert.rejects(t2.invoke("answer_question", { sessionId: session.id, requestId: "q/1", response: { action: "cancel" } }), /no longer pending/);
    await t2.invoke("cancel_prompt", { sessionId: session.id });
    // The runner acknowledged it; nothing is archived during a turn.
    env.phantom.tasks.get(taskId).status = "idle";
    await t2.invoke("archive_workspace", { workspaceId: ws.id });
    assert.deepEqual(await t2.invoke("list_workspaces"), []);
    assert.equal((await t2.invoke("list_all_workspaces"))[0].status, "archived");
  } finally {
    t2.close();
  }
});

test("an uncertain create is never resent automatically, and by hand only under the same key", async () => {
  const env = web();
  const keys = [];
  const failing = async (input, init = {}) => {
    if ((init.method ?? "GET") === "POST" && new URL(String(input)).pathname === "/v1/tasks") {
      keys.push(init.headers["Idempotency-Key"]);
      throw new TypeError("network down");
    }
    return env.phantom.fetch(input, init);
  };
  const t = new PhantomWebTransport({ endpoint: env.phantom.endpoint, auth: env.auth, fetch: failing, resolveRevision: fakeResolver });
  env.auth.connectKey(FAKE_KEY, "key");
  const ws = await t.invoke("create_cloud_workspace", { repoId: FAKE_REPO.id, branch: null, pr: null });
  const [session] = await t.invoke("list_sessions", { workspaceId: ws.id });
  await assert.rejects(t.invoke("send_prompt", { sessionId: session.id, text: "once", images: [] }), /network down/);
  await assert.rejects(t.invoke("send_prompt", { sessionId: session.id, text: "twice", images: [] }), /hasn't confirmed your earlier message, so this one was not sent/);
  await t.invoke("connect_session", { sessionId: session.id });
  await t.invoke("cloud_refresh");
  assert.equal(keys.length, 1, "nothing is resent by itself, and nothing else is sent");
  await assert.rejects(t.invoke("send_prompt", { sessionId: session.id, text: "once", images: [] }), /network down/);
  assert.deepEqual(keys, [keys[0], keys[0]]);
  assert.equal(env.phantom.requests.filter((r) => r.method === "POST" && r.path === "/v1/tasks").length, 0);
});

test("a message without a clear answer is not steered into the turn it may have started", async () => {
  const { t, phantom } = await signedIn();
  try {
    const ws = await t.invoke("create_cloud_workspace", { repoId: FAKE_REPO.id, branch: null, pr: null });
    const [session] = await t.invoke("list_sessions", { workspaceId: ws.id });
    await t.invoke("send_prompt", { sessionId: session.id, text: "Add tests", images: [] });
    Object.assign(phantom.network, { lose: "answer", noLookup: true });
    await assert.rejects(t.invoke("send_prompt", { sessionId: session.id, text: "And docs", images: [] }), /Failed to fetch/);
    phantom.network.noLookup = false;
    const [task] = phantom.tasks.values();
    Object.assign(task, { status: "running", runtimeCapabilities: { images: true, steering: true, steeringMode: "session_steering" } });
    const outcome = await t.invoke("steer", { sessionId: session.id, text: "And docs", images: [] }).catch((e) => e.code);
    assert.ok(!phantom.requests.some((r) => r.path.endsWith("/steer")), "it is not sent a second way");
    assert.equal(outcome, "sent");
    assert.equal(task.events.filter((e) => e.type === "user_message" && e.payload.text === "And docs").length, 1);
  } finally {
    t.close();
  }
});

test("public repositories are added by owner/repo or URL; images upload when advertised", async () => {
  const { t, phantom } = await signedIn();
  const repo = await t.invoke("clone_repo", { spec: "https://github.com/octo/world" });
  assert.equal(repo.name, "octo/world");
  assert.deepEqual(phantom.requests.find((r) => r.path === "/v1/repositories/public").body, { url: "https://github.com/octo/world" });
  assert.equal((await t.invoke("clone_repo", { spec: "octo/world" })).id, repo.id, "known repositories are not registered twice");
  await assert.rejects(t.invoke("clone_repo", { spec: "../etc" }), /public GitHub repository/);
  const ws = await t.invoke("create_cloud_workspace", { repoId: repo.id, branch: null, pr: null });
  const [session] = await t.invoke("list_sessions", { workspaceId: ws.id });
  const image = await t.invoke("save_attachment", { mimeType: "image/png", data: "iVBORw0KGgo=" });
  assert.match(await t.invoke("attachment_data_url", { path: image }), /^data:image\/png;base64,/);
  try {
    await t.invoke("send_prompt", { sessionId: session.id, text: "see image", images: [image] });
    const create = phantom.requests.find((r) => r.method === "POST" && r.path === "/v1/tasks");
    assert.deepEqual(create.body.attachments, [{ name: "image-1.png", mimeType: "image/png", data: "iVBORw0KGgo=" }]);
  } finally {
    t.close();
  }
});

test("SSE frames split across chunks parse into events", async () => {
  const event = { schemaVersion: 1, id: "e1", taskId: "t", seq: 1, ts: "2026-12-01T00:00:00Z", type: "status", payload: { status: "idle" } };
  const text = `: keepalive\n\nid: 1\nevent: status\ndata: ${JSON.stringify(event)}\r\n\r\n`;
  const bytes = new TextEncoder().encode(text);
  const stream = new ReadableStream({
    start(c) {
      for (let i = 0; i < bytes.length; i += 7) c.enqueue(bytes.slice(i, i + 7));
      c.close();
    },
  });
  const out = [];
  for await (const e of readSse(stream)) out.push(e);
  assert.deepEqual(out, [event]);
});

test("browser sign-in uses PKCE, keeps tokens in memory and refreshes through the cookie endpoint", async () => {
  const requests = [];
  const store = new Map();
  let navigated = "";
  const fetcher = async (input, init = {}) => {
    const url = new URL(String(input));
    requests.push({ path: url.pathname, init });
    if (url.pathname === "/.well-known/phantom")
      return Response.json({ schemaVersion: 1, authentication: { mode: "bearer", web: { clientId: "suneiro-web", authorizePath: "/v1/web-auth/authorize", tokenPath: "/v1/web-auth/token", refreshPath: "/v1/web-auth/refresh", signOutPath: "/v1/web-auth/signout" } } });
    if (url.pathname === "/v1/web-auth/token") return Response.json({ accessToken: "access-1", expiresAt: Date.now() + 3600_000, subject: "user-1" });
    if (url.pathname === "/v1/web-auth/refresh") return Response.json({ accessToken: "access-2", expiresAt: Date.now() + 3600_000, subject: "user-1" });
    return new Response(null, { status: 204 });
  };
  const auth = new WebAuth({ endpoint: "https://phantom.test", redirectUri: "https://app.test/", fetch: fetcher, storage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) }, navigate: (u) => (navigated = u) });
  await auth.begin();
  const authorize = new URL(navigated);
  assert.equal(authorize.pathname, "/v1/web-auth/authorize");
  assert.equal(authorize.searchParams.get("code_challenge_method"), "S256");
  assert.equal(authorize.searchParams.get("redirect_uri"), "https://app.test/");
  const pending = JSON.parse([...store.values()][0]);
  const { pkceChallenge } = await import("../lib/web/webAuth.ts");
  assert.equal(authorize.searchParams.get("code_challenge"), await pkceChallenge(pending.verifier));
  await assert.rejects(auth.complete(new URL(`https://app.test/?code=c&state=wrong`)), /did not match/);
  await auth.begin();
  const state = new URL(navigated).searchParams.get("state");
  assert.equal(await auth.complete(new URL(`https://app.test/?code=c&state=${state}`)), true);
  const exchange = requests.find((r) => r.path === "/v1/web-auth/token");
  assert.equal(exchange.init.credentials, "include");
  assert.equal(JSON.parse(exchange.init.body).code_verifier.length >= 43, true);
  assert.equal(await auth.token(), "access-1");
  assert.equal(auth.account().subject, "user-1");
  assert.equal(store.size, 0, "the verifier is removed after use");
  assert.equal(await auth.unauthorized(), true);
  assert.equal(await auth.token(), "access-2");
  const refresh = requests.find((r) => r.path === "/v1/web-auth/refresh");
  assert.equal(refresh.init.headers["X-Phantom-Web"], "1");
  await auth.signOut();
  assert.equal(auth.account().connected, false);
  assert.ok(requests.some((r) => r.path === "/v1/web-auth/signout"));
  const web = source("../lib/web/webAuth.ts") + source("../lib/web/phantomTransport.ts") + source("../lib/web/boot.ts");
  assert.doesNotMatch(web.replace(/localStorage\b(?=[^\n]*theme)/g, ""), /localStorage\.setItem\([^)]*(token|access|refresh)/i);
});
