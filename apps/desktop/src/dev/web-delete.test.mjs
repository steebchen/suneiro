import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Window } from "happy-dom";
import { createServer } from "vite";

// Web: deleting a Cloud chat. The whole app in a real DOM (clicks, keys, focus), on the in-memory Phantom.
const root = fileURLToPath(new URL("../..", import.meta.url));
const vite = (mode) => createServer({ root, mode, logLevel: "silent", appType: "custom", server: { middlewareMode: true, hmr: false, watch: null } });
const server = await vite("web");
const win = new Window({ url: "https://app.test/", width: 390, height: 844 });
for (const name of ["document", "localStorage", "sessionStorage", "HTMLElement", "Element", "Node", "Event", "KeyboardEvent", "MouseEvent", "MutationObserver", "ResizeObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "innerWidth", "innerHeight"])
  Object.defineProperty(globalThis, name, { value: typeof win[name] === "function" && /^[a-z]/.test(name) ? win[name].bind(win) : win[name], configurable: true, writable: true });
globalThis.window = win;
globalThis.CSS ??= {};
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
win.document.hasFocus = () => true;
win.HTMLElement.prototype.scrollIntoView ??= () => {};
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
test.after(async () => {
  await server.close();
  await win.happyDOM.close();
});
const [{ setTransport }, { api }, { PhantomWebTransport }, { WebAuth }, { actions, useStore }, billing, consent, { useDeleteChat }, { isDeletedTask }, { workspaceFiles }, { App }, { setPlatform }, { webPlatform }, fake] = await Promise.all(
  ["/src/lib/transport.ts", "/src/lib/api.ts", "/src/lib/web/phantomTransport.ts", "/src/lib/web/webAuth.ts", "/src/lib/store.ts", "/src/lib/web/billing.ts", "/src/lib/web/consentReturn.ts", "/src/lib/web/deleteChat.ts", "/src/lib/retention.ts", "/src/lib/mentions.ts", "/src/App.tsx", "/src/lib/platform.ts", "/src/lib/web/platformWeb.ts", "/src/dev/fakePhantom.ts"].map((path) => server.ssrLoadModule(path)),
);
setPlatform(webPlatform);
billing.browser.assign = () => {};
const initial = useStore.getState();
const doc = win.document;
const s = () => useStore.getState();
const settle = (ms = 0) => act(() => new Promise((r) => setTimeout(r, ms)));
const until = async (what, done) => {
  for (let i = 0; i < 300; i++) {
    if (await done()) return;
    await settle(5);
  }
  assert.fail(`timed out: ${what}`);
};

/** The app, signed in on this phantom; the same phantom again is the page after a reload. */
async function open(phantom) {
  useStore.setState(initial, true);
  useDeleteChat.setState({ target: null });
  const auth = new WebAuth({ endpoint: phantom.endpoint, redirectUri: "https://app.test/", fetch: phantom.fetch, storage: sessionStorage, linkStorage: localStorage });
  const t = new PhantomWebTransport({ endpoint: phantom.endpoint, auth, fetch: (...args) => phantom.fetch(...args), resolveRevision: fake.fakeResolver, reconnectMs: 5, draftStorage: sessionStorage });
  setTransport(t);
  await auth.resume();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const app = createRoot(container);
  await act(async () => app.render(createElement(App)));
  await until("signed in", () => s().ready && s().cloudAccount?.connected && Object.keys(s().cloudFeatures).length > 0);
  return { t, close: async () => { await act(async () => app.unmount()); container.remove(); t.close(); } };
}
const phantom = (options = {}) => fake.fakePhantom({ session: { subject: "user_1" }, plan: fake.plan("active"), ...options });
/** A new chat with one message; it is the open one afterwards. */
async function chat(p, text = "Fix the login") {
  await act(() => actions.createWorkspace(fake.FAKE_REPO.id));
  const workspaceId = s().selectedWorkspace;
  const sessionId = s().selectedSession[workspaceId];
  if (text) {
    await act(() => actions.send(sessionId, text));
    await until("ran", () => s().views[sessionId]?.cloudConnection?.taskId && !["connecting", "disconnected"].includes(s().views[sessionId].state));
  }
  return { workspaceId, sessionId, taskId: text ? [...p.tasks.keys()].at(-1) : null };
}
const run = async (options, body) => {
  sessionStorage.clear();
  localStorage.clear();
  const p = phantom(options);
  const app = await open(p);
  try {
    await body(p, app);
  } finally {
    await app.close();
  }
};
// Compare elements with ===: printing one in a failed assertion takes minutes.
const $ = (selector) => doc.querySelector(selector);
const dialog = () => $("[role=alertdialog]");
const items = () => [...doc.querySelectorAll("[role=menuitem]")];
const named = (name, within = doc) => [...within.querySelectorAll("button")].find((b) => b.textContent.trim() === name);
const click = (el) => act(async () => el.click());
const key = (name, el = doc.activeElement, more = {}) => act(async () => void el.dispatchEvent(new win.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...more })));
const menu = async (within = $("main header")) => {
  await click(within.querySelector("[aria-haspopup=menu]"));
  return items().find((i) => i.textContent.includes("Delete chat"));
};
/** Menu, "Delete chat", and the answer to the question. */
const remove = async (within) => {
  await click(await menu(within));
  await click(named("Delete chat", dialog()));
};
const deletions = (p) => p.requests.filter((r) => r.method === "DELETE");
const listed = (id) => s().workspaces.some((w) => w.id === id);

test("deleting asks first, says what goes and what stays, and nothing is sent before the answer", () =>
  run({}, async (p) => {
    const { workspaceId, taskId } = await chat(p);
    await click(await menu());
    const text = dialog().textContent;
    assert.match(text, /Delete this chat\?.*Fix the login/);
    assert.match(text, /for good, with its messages, images, results and cloud workspace\. It can't be restored\./);
    assert.match(text, /Work that wasn't pushed is lost\. Branches and pull requests on GitHub stay\./);
    assert.equal(doc.activeElement.textContent, "Cancel", "the safe answer is the one Enter gives");
    await click(named("Cancel", dialog()));
    assert.ok(!dialog());
    await click(await menu());
    await key("Escape");
    assert.ok(!dialog());
    assert.deepEqual(deletions(p), []);
    assert.ok(listed(workspaceId));

    await remove();
    await until("deleted", () => !listed(workspaceId));
    const [request, ...more] = deletions(p);
    assert.deepEqual([request.path, request.body, more.length], [`/v1/tasks/${taskId}`, { confirm: taskId }, 0]);
    assert.ok(request.headers["idempotency-key"]);
  }));

test("the chat leaves the list only once the cloud confirmed, and an open chat makes room for Home", () =>
  run({}, async (p) => {
    const other = await chat(p, "Other");
    const { workspaceId } = await chat(p);
    let answer;
    p.deletion.hold = new Promise((r) => (answer = r));
    await remove();
    await settle(20);
    assert.ok(listed(workspaceId), "still there while the cloud works on it");
    assert.match(dialog().textContent, /Deleting…/);
    assert.equal(s().page, "workspace");
    answer();
    await until("gone", () => !listed(workspaceId));
    assert.equal(s().page, "home");
    assert.ok(!dialog());
    await until("focus", () => doc.activeElement === $("main"));
    assert.equal($("[role=status]").textContent, "Chat deleted.");
    assert.ok(!$("main").textContent.includes("Fix the login"));
    // From Home, deleting another chat stays on Home.
    p.deletion.hold = undefined;
    await until("listed", () => $("main").textContent.includes("Other"));
    await remove($("main section"));
    await until("gone too", () => !listed(other.workspaceId));
    assert.equal(s().page, "home");
  }));

test("not while a turn runs, and the reason is shown", () =>
  run({ launch: (body) => (body.prompt === "Run" ? "keeps-running" : undefined) }, async (p, app) => {
    const { workspaceId, taskId } = await chat(p, "Run");
    const item = await menu();
    assert.equal(item.getAttribute("aria-disabled"), "true");
    assert.equal(doc.getElementById(item.getAttribute("aria-describedby")).textContent, "A turn is running. Stop it first, then delete the chat.");
    await click(item);
    assert.ok(!dialog());
    await key("Escape");

    // The turn starts while the question is open.
    const quiet = await chat(p, "Quiet");
    await click(await menu());
    await act(async () => p.ask(quiet.taskId, "question", "q1"));
    await until("asked", () => s().views[quiet.sessionId].questions.length > 0);
    assert.match(dialog().querySelector("[role=alert]").textContent, /A turn is running/);
    await click(named("Delete chat", dialog()));
    assert.deepEqual(deletions(p), []);
    await key("Escape");
    await app.close();

    // After a reload the state of a chat that was not opened is unknown here; the cloud refuses.
    const later = await open(p);
    await act(async () => useStore.setState({ page: "home" }));
    assert.equal(s().views[taskId].state, "disconnected");
    const row = await until("listed", () => $("main").textContent.includes("Run")).then(() => $(`[aria-label="Chat options: Run"]`).parentElement);
    await remove(row);
    await until("refused", () => dialog().querySelector("[role=alert]").textContent);
    assert.match(dialog().textContent, /A turn is running\. Stop it first, then delete the chat\./);
    assert.ok(listed(taskId));
    assert.equal(deletions(p).length, 1);
    await later.close();
  }));

test("an error keeps the chat and says so; the same dialog retries", () =>
  run({}, async (p) => {
    const { workspaceId, sessionId } = await chat(p);
    await act(async () => actions.setDraft(sessionId, "Unsent"));
    await click(await menu());
    for (const [refuse, message] of [
      [{ status: 500, code: "internal_error" }, /didn't confirm the deletion, so the chat is still in your list/],
      [{ status: 403, code: "forbidden" }, /isn't allowed to delete chats/],
      [{ status: 409, code: "workspace_busy" }, /still finishing work in this chat/],
      [{ status: 429, code: "rate_limited" }, /Too many requests/],
    ]) {
      p.deletion.refuse = refuse;
      await click(named("Delete chat", dialog()) ?? named("Try again", dialog()));
      await until("answered", () => message.test(dialog().querySelector("[role=alert]").textContent));
      assert.doesNotMatch(dialog().textContent, /internal deletion detail/);
      assert.ok(listed(workspaceId), refuse.code);
      assert.equal(s().page, "workspace");
      assert.equal(s().drafts[sessionId], "Unsent");
    }
    // The cloud deleted it, but the answer was lost: not claimed as deleted until the open chat's
    // stream says so.
    p.deletion.refuse = undefined;
    p.deletion.drop = true;
    const before = deletions(p).length;
    await click(named("Try again", dialog()));
    await until("answered", () => /didn't confirm/.test(dialog()?.querySelector("[role=alert]").textContent ?? "") || !listed(workspaceId));
    assert.equal(deletions(p).length, before + 1, "never sent again by itself");
    await until("gone", () => !listed(workspaceId));
    await until("answered by itself", () => !dialog());
  }));

const REFUSED = /Suneiro Cloud refused to delete the chat, because your account no longer has access to this chat's repository\. The chat is still in your list\. Connect the repository again, then retry\./;
/** The page after a reload, on Home; only the newest chat was opened. */
const reopenAtHome = async (p, app) => {
  await app.close();
  const later = await open(p);
  await act(async () => useStore.setState({ page: "home" }));
  return later;
};
const homeRow = async (title) => {
  await until(title, () => $(`main [aria-label="Chat options: ${title}"]`));
  return $(`main [aria-label="Chat options: ${title}"]`).parentElement;
};
const alertText = () => dialog()?.querySelector("[role=alert]").textContent ?? "";

test("without the repository a running turn can only be waited for", () =>
  run({ launch: (body) => (body.prompt.startsWith("Run") ? "keeps-running" : undefined) }, async (p, app) => {
    const wait = "A turn is still running. Wait until it has finished, then delete the chat.";
    const early = await chat(p, "Run early");
    const { taskId } = await chat(p, "Run late");
    p.repositories.length = 0;
    const later = await reopenAtHome(p, app);
    try {
      // Only the cloud knows about this turn.
      assert.equal(s().views[early.taskId].state, "disconnected");
      await remove(await homeRow("Run early"));
      await until("refused", () => alertText() === wait);
      assert.equal(deletions(p).length, 1);
      assert.ok(listed(early.taskId));
      await key("Escape");

      await act(async () => actions.selectWorkspace(taskId));
      await until("running", () => s().views[taskId].state === "running");
      const item = await menu();
      assert.equal(item.getAttribute("aria-disabled"), "true");
      assert.equal(doc.getElementById(item.getAttribute("aria-describedby")).textContent, wait);
      await click(item);
      assert.ok(!dialog());
      assert.equal(deletions(p).length, 1);
      assert.ok(listed(taskId));
    } finally {
      await later.close();
    }
  }));

test("the repository was removed since the page loaded: a running turn's refusal says to wait, not to stop it", () =>
  run({ launch: (body) => (body.prompt === "Run" ? "keeps-running" : undefined) }, async (p, app) => {
    const { taskId } = await chat(p, "Run");
    await chat(p, "Quiet");
    const later = await reopenAtHome(p, app);
    try {
      const row = await homeRow("Run");
      await click(await menu(row));
      p.repositories.length = 0;
      await click(named("Delete chat", dialog()));
      await until("refused", () => /Wait until it has finished/.test(alertText()));
      assert.ok(listed(taskId));
    } finally {
      await later.close();
    }
  }));

test("an older cloud refuses the deletion without the repository: the chat stays, and so does the reason", async () => {
  for (const [what, options, readable] of [
    ["still readable", { deleteNeedsRepository: true }, 200],
    ["a second 404", { legacy: true }, 404],
  ])
    await run(options, async (p) => {
      const { workspaceId, taskId } = await chat(p);
      p.repositories.length = 0;
      await act(() => api.cloudCapabilities(true));
      await until("lost", () => s().repos.every((r) => r.unavailable));
      const answer = await p.fetch(`${p.endpoint}/v1/tasks/${taskId}`, { headers: { Authorization: `Bearer ${fake.FAKE_KEY}` } });
      assert.equal(answer.status, readable, what);
      await remove();
      await until(what, () => REFUSED.test(alertText()));
      assert.ok(listed(workspaceId), what);
      assert.equal(s().page, "workspace");
      assert.equal(deletions(p).length, 1, "not sent again by itself");
      assert.notEqual(p.tasks.get(taskId).status, "expired");
    });
});

test("without the repository a refused deletion still finds out that the chat is gone", async () => {
  for (const [what, gone] of [
    ["deleted on another device", (p, id) => p.fetch(`${p.endpoint}/v1/tasks/${id}`, { method: "DELETE", headers: { Authorization: `Bearer ${fake.FAKE_KEY}`, "Idempotency-Key": "elsewhere-2" }, body: JSON.stringify({ confirm: id }) })],
    ["erased (410)", (p, id) => {
      const { fetch } = p;
      p.fetch = async (url, init) => (!init?.method || init.method === "GET") && String(url).endsWith(`/v1/tasks/${id}`) ? new Response(JSON.stringify({ error: { code: "gone", message: "Gone" } }), { status: 410 }) : fetch(url, init);
    }],
  ])
    await run({}, async (p, app) => {
      const { taskId } = await chat(p, "Old work");
      await chat(p, "Newer");
      p.repositories.length = 0;
      const later = await reopenAtHome(p, app);
      try {
        await click(await menu(await homeRow("Old work")));
        await gone(p, taskId);
        assert.ok(listed(taskId), "not noticed yet");
        p.deletion.refuse = { status: 404, code: "not_found" };
        const before = deletions(p).length;
        await click(named("Delete chat", dialog()));
        await until(what, () => !listed(taskId) && !dialog());
        assert.equal(deletions(p).length, before + 1);
        assert.equal(s().workspaces.length, 1, "the other chat stays");
      } finally {
        await later.close();
      }
    });
});

test("already deleted elsewhere counts as deleted; out of reach does not", async () => {
  for (const [what, gone] of [
    ["404", (p, id) => p.tasks.delete(id)],
    ["410", (p) => (p.deletion.refuse = { status: 410, code: "gone" })],
  ])
    await run({}, async (p) => {
      const { workspaceId, taskId } = await chat(p);
      await click(await menu());
      gone(p, taskId);
      await click(named("Delete chat", dialog()));
      await until(what, () => !listed(workspaceId));
      assert.equal(s().page, "home");
    });
  // Phantom also answers 404 for a chat whose repository the account lost. Its content still exists.
  await run({}, async (p) => {
    const { workspaceId } = await chat(p);
    await click(await menu());
    p.deletion.refuse = { status: 404, code: "not_found" };
    await click(named("Delete chat", dialog()));
    await until("still readable", () => /didn't confirm the deletion/.test(dialog().textContent));
    p.repositories.length = 0;
    await click(named("Try again", dialog()));
    await until("no repository", () => REFUSED.test(dialog().textContent));
    assert.ok(listed(workspaceId));
  });
});

test("nothing of the chat stays in this browser, and other chats keep theirs", () =>
  run({}, async (p, { t }) => {
    const other = await chat(p, "Other");
    const { workspaceId, sessionId, taskId } = await chat(p);
    await act(async () => {
      actions.setDraft(other.sessionId, "Keep me");
      actions.setDraft(sessionId, "Secret plan");
      const [mine, theirs] = await Promise.all([api.saveAttachment("image/png", "AAAA"), api.saveAttachment("image/png", "BBBB")]);
      actions.setAttachments(sessionId, [mine]);
      actions.setAttachments(other.sessionId, [theirs]);
      actions.setDiffStats(workspaceId, [{ path: "src/secret.ts", status: "M", additions: 1, deletions: 0 }]);
    });
    const image = s().attachments[sessionId][0];
    localStorage.setItem(`runner.viewed.${workspaceId}`, '{"src/secret.ts":"M:1:0"}');
    localStorage.setItem("runner.tabChildrenCollapsed", JSON.stringify([sessionId, "x"]));
    // Both places that keep unsent text while the user is on a hosted page.
    consent.waitForConsent("00000000-0000-4000-8000-0000000000aa", Date.now() + 600_000);
    await act(() => billing.openPasswordPage());
    const stored = () => [sessionStorage, localStorage].flatMap((store) => [...Array(store.length)].map((_, i) => store.key(i) + store.getItem(store.key(i)))).join("\n");
    assert.match(stored(), /Secret plan/);
    const files = workspaceFiles(workspaceId);
    assert.equal(workspaceFiles(workspaceId), files, "cached");

    await remove();
    await until("deleted", () => !listed(workspaceId));
    await settle(30);
    const left = stored();
    for (const trace of ["Secret plan", workspaceId, sessionId]) assert.ok(!left.includes(trace), `${trace} is still stored`);
    assert.match(left, /Keep me/);
    const { toast: _, ...state } = s();
    const memory = JSON.stringify(state);
    for (const trace of ["Secret plan", "Fix the login", "secret.ts", image, workspaceId, sessionId, taskId]) assert.ok(!memory.includes(trace), `${trace} is still in the store`);
    assert.equal(s().drafts[other.sessionId], "Keep me");
    await assert.rejects(api.attachmentDataUrl(image), "the image is gone");
    await api.attachmentDataUrl(s().attachments[other.sessionId][0]);
    assert.notEqual(workspaceFiles(workspaceId), files, "the file list is not served from the cache");
    // No reader goes on asking for it, and a late answer can't bring it back.
    const after = p.requests.length;
    await settle(60);
    assert.ok(!p.requests.slice(after).some((r) => r.path.includes(taskId)), "no more reads");
    t.emit({ type: "sessionState", sessionId, state: "idle", error: null });
    assert.equal(s().views[sessionId], undefined);
    consent.stop();
  }));

// steebchen/phantom#38 lists neither of them (web-cloud-chats.test.mjs).
test("a deleted chat stays away after a reload although an older cloud still lists it; an expired one stays", () =>
  run({ legacy: true, retentionDays: 7 }, async (p, app) => {
    const expired = await chat(p, "Expired");
    const { workspaceId, taskId } = await chat(p);
    await remove();
    await until("deleted", () => !listed(workspaceId));
    p.expire(expired.taskId);
    await act(() => api.cloudRefresh());
    app.t.importTask({ ...p.tasks.get(taskId), status: "idle" });
    assert.deepEqual((await api.listWorkspaces()).length, 1, "neither a refresh nor a list read before the deletion brings it back");
    await app.close();
    assert.ok(p.tasks.has(taskId));
    const reads = p.requests.length;
    const later = await open(p);
    assert.deepEqual(s().workspaces.map((w) => w.id), [expired.taskId]);
    assert.equal(p.requests.slice(reads).filter((r) => r.path.includes(taskId)).length, 0, "not even opened");
    await later.close();

    const created = "2026-12-01T10:00:00.000Z";
    const at = Date.parse(created);
    const day = 86_400_000;
    const deleted = (task, now = at + 40 * day) => isDeletedTask({ status: "expired", createdAt: created, ...task }, now);
    assert.equal(deleted({ retentionUntil: at + 90_000 }), true);
    assert.equal(deleted({ retentionUntil: at + 9.4 * day }), true, "an expired chat can be deleted too");
    assert.equal(deleted({ retentionUntil: at + 7 * day + 12 }), false, "its period ran out by itself");
    assert.equal(deleted({ retentionUntil: Date.UTC(9999, 11, 31) }), false);
    assert.equal(deleted({}), false);
    assert.equal(deleted({ status: "idle", retentionUntil: at + 90_000 }), false);
  }));

test("deleted on another device while it is open here: it goes, with a word about it", () =>
  run({}, async (p) => {
    const { workspaceId, sessionId, taskId } = await chat(p);
    await p.fetch(`${p.endpoint}/v1/tasks/${taskId}`, { method: "DELETE", headers: { Authorization: `Bearer ${fake.FAKE_KEY}`, "Idempotency-Key": "elsewhere-1" }, body: JSON.stringify({ confirm: taskId }) });
    await until("noticed", () => !listed(workspaceId));
    assert.equal(s().page, "home");
    assert.equal(s().views[sessionId], undefined);
    assert.equal(s().toast.text, "This chat was deleted from Suneiro Cloud.");
  }));

test("an archived chat can be deleted from Home", () =>
  run({}, async (p) => {
    const { workspaceId, sessionId, taskId } = await chat(p);
    await act(() => actions.archiveWorkspace(workspaceId));
    // The last this tab saw of it, before it was archived on another device.
    await act(async () => useStore.setState({ views: { ...s().views, [sessionId]: { ...s().views[sessionId], state: "running" } } }));
    await act(async () => actions.openHome());
    await click([...doc.querySelectorAll("main header button")].find((b) => /^Archived 1/.test(b.textContent)));
    const row = $(`[aria-label="Chat options: Fix the login"]`).parentElement;
    await click(await menu(row));
    assert.ok(dialog());
    await click(named("Delete chat", dialog()));
    await until("gone from the list", () => /Archived 0/.test($("main header").textContent));
    assert.equal(p.tasks.get(taskId).status, "expired");
  }));

test("a draft that was never sent goes without a call, one being sent not at all", () =>
  run({}, async (p) => {
    const draft = await chat(p, null);
    await act(async () => actions.setDraft(draft.sessionId, "Never sent"));
    await click(await menu());
    assert.match(dialog().textContent, /This chat was not started\. Its unsent text and images are deleted for good/);
    assert.doesNotMatch(dialog().textContent, /Suneiro Cloud/);
    await click(named("Delete chat", dialog()));
    await until("gone", () => !listed(draft.workspaceId));
    assert.deepEqual([deletions(p).length, p.tasks.size], [0, 0]);
    assert.equal(s().drafts[draft.sessionId], undefined);

    const { workspaceId, sessionId } = await chat(p, null);
    const { fetch } = p;
    let go;
    const gate = new Promise((r) => (go = r));
    p.fetch = async (url, init) => {
      if (init?.method === "POST") await gate;
      return fetch(url, init);
    };
    let sent;
    await act(async () => void (sent = actions.send(sessionId, "On its way")));
    await assert.rejects(api.deleteCloudChat(workspaceId), { code: "message_sending" });
    go();
    await act(() => sent);
    assert.ok(listed(workspaceId), "the task it became is still in the list");
    assert.equal(p.tasks.size, 1);
  }));

test("keyboard: open, move, close, answer, with focus where it belongs", () =>
  run({}, async (p) => {
    const { workspaceId } = await chat(p);
    const trigger = $("main header [aria-haspopup=menu]");
    assert.equal(trigger.getAttribute("aria-label"), "Chat options: Fix the login");
    await act(async () => trigger.focus());
    await click(trigger);
    assert.equal(trigger.getAttribute("aria-expanded"), "true");
    assert.deepEqual([$("[role=menu]").getAttribute("aria-label"), items().map((i) => i.textContent.trim())], ["Chat options: Fix the login", ["Rename…", "Archive", "Delete chat"]]);
    assert.ok(doc.activeElement === items()[0]);
    await key("ArrowDown");
    assert.ok(doc.activeElement === items()[1]);
    await key("End");
    await key("ArrowDown");
    assert.ok(doc.activeElement === items()[0]);
    await key("Escape");
    assert.deepEqual([items().length, doc.activeElement === trigger], [0, true]);

    await click(await menu());
    const box = dialog();
    assert.equal(box.getAttribute("aria-modal"), "true");
    assert.match(doc.getElementById(box.getAttribute("aria-labelledby")).textContent, /Delete this chat\?/);
    assert.match(doc.getElementById(box.getAttribute("aria-describedby")).textContent, /can't be restored/);
    await key("Tab");
    assert.equal(doc.activeElement.textContent, "Delete chat");
    await key("Tab");
    assert.equal(doc.activeElement.textContent, "Cancel", "focus stays in the dialog");
    // The app's shortcuts don't act behind the question.
    await key("n", doc.activeElement, { metaKey: true });
    assert.equal(s().workspaces.length, 1);
    await key("Escape");
    assert.ok(doc.activeElement === $("main header [aria-haspopup=menu]"));
    assert.ok(listed(workspaceId));
  }));

test("chats started from a deleted one stay, on their own", () =>
  run({}, async (p) => {
    const { workspaceId, sessionId } = await chat(p);
    await act(() => actions.newRelatedChat(sessionId, "child"));
    const child = s().selectedWorkspace;
    assert.equal(s().sessions[child][0].parentSessionId, sessionId);
    await act(async () => actions.selectWorkspace(workspaceId));
    await remove();
    await until("deleted", () => !listed(workspaceId));
    assert.equal(s().sessions[child][0].parentSessionId, null);
    assert.equal((await api.listSessions(child))[0].parentSessionId, null);
  }));

test("the desktop keeps its archive button and offers no deletion", async () => {
  const desktop = await vite("development");
  try {
    const [store, { WorkspaceView }, { Home }] = await Promise.all(["/src/lib/store.ts", "/src/components/WorkspaceView.tsx", "/src/components/Home.tsx"].map((path) => desktop.ssrLoadModule(path)));
    const ws = { id: "w", repoId: "r", name: "Cloud", branch: "b", baseBranch: "main", path: "phantom://w", status: "ready", createdAt: 1, title: "Fix", archivedAt: null, unread: false };
    (await desktop.ssrLoadModule("/src/lib/transport.ts")).setTransport({ kind: "tauri", subscribe: async () => {}, stream: async () => {}, invoke: async (command) => (command === "list_all_workspaces" ? [ws] : null) });
    store.useStore.setState({ ready: true, repos: [{ id: "r", name: "octo/hello", path: "/x", defaultBranch: "main" }], workspaces: [ws] });
    for (const [what, element] of [["header", createElement(WorkspaceView, { workspaceId: "w" })], ["Home", createElement(Home)]]) {
      const container = doc.createElement("div");
      doc.body.appendChild(container);
      const view = createRoot(container);
      await act(async () => view.render(element));
      await settle(10);
      assert.ok(container.querySelector('[title="Archive cloud task"], [title^="Remove the worktree"]'), `${what}: archive`);
      assert.ok(!container.querySelector("[aria-haspopup=menu]"), what);
      await act(async () => view.unmount());
      container.remove();
    }
  } finally {
    await desktop.close();
  }
});
