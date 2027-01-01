import assert from "node:assert/strict";
import test from "node:test";
import { webApp } from "./webApp.mjs";

// Web: what Suneiro Cloud's Root remembers. Its rows in the chat with Undo, the page where the user adds, changes and removes entries, and
// the choice when the chat is deleted. The real store, transport and screens on the in-memory service (fakeRoot.ts).
// Compare elements with ===: printing one in a failed assertion takes minutes.
const app = await webApp({ width: 390, height: 844 });
const { s, act, actions, api, fake, settle, until, text, $, button, doc, win } = app;
const { fakeRoot } = await app.load("/src/dev/fakeRoot.ts");
test.after(() => app.stop());
// Without a size the virtual transcript has no rows.
for (const [name, large, small] of [["offsetHeight", 5000, 40], ["offsetWidth", 390, 390]])
  Object.defineProperty(win.HTMLElement.prototype, name, { configurable: true, get() { return /overflow/.test(this.className) ? large : small; } });

const REMOVED = "[Removed: this chat was deleted]";
const CALM = "This part was removed because a task was deleted.";
const GONE = "Removed from memory";
const COMPACTED = "Root now works from a short summary of the messages above. They stay here.";
const RESET = "Root started over and no longer remembers the earlier turns of this chat. Saved entries stay.";
const EMPTY = "Root remembers nothing yet. Tell it in the chat, or add something here.";
const LIMITS = "Root keeps what you tell it here. Root can look up saved entries when needed. Its summary of a long conversation can miss details.";
const UNCONFIRMED = "Suneiro Cloud didn't confirm this. Check your connection and try again.";
const PROJECT = fake.FAKE_REPO.label;
let runs = 900;

function service(p, options) {
  const root = fakeRoot(p, (said, call) => r.turn(said, call), undefined, { atOnce: true, ...options });
  const r = {
    p, ...root,
    turn: () => "Hello.",
    /** Every request about what Root remembers. */
    log: [],
    /** The next request of this method doesn't arrive (`request`), or its answer doesn't (`answer`). */
    lost: null,
    lose: (method, what) => (r.lost = { method, what }),
    offline: false,
    /** What a request about the memory waits for. */
    hold: null,
    fetch: async (url, init = {}) => {
      if (r.offline) throw new TypeError("Failed to fetch");
      const { pathname } = new URL(String(url));
      const method = (init.method ?? "GET").toUpperCase();
      const mine = pathname.startsWith("/v1/root/memories") || (pathname === "/v1/root" && method === "DELETE");
      if (!mine) return root.fetch(url, init);
      r.log.push({ method, path: pathname, key: init.headers["Idempotency-Key"], body: JSON.parse(init.body ?? "null") });
      const cut = r.lost?.method === method ? r.lost.what : null;
      if (cut) r.lost = null;
      if (cut === "request") throw new TypeError("Failed to fetch");
      const answer = await root.fetch(url, init);
      if (r.hold) await r.hold;
      if (cut === "answer") throw new TypeError("Failed to fetch");
      return answer;
    },
    /** Another tab or device of the same account. */
    other: async (method, path, value) => {
      const answer = await root.fetch(`${p.endpoint}/v1/${path}`, { method, headers: { Authorization: `Bearer ${fake.FAKE_KEY}`, "Idempotency-Key": crypto.randomUUID() }, ...(value === undefined ? {} : { body: JSON.stringify(value) }) });
      assert.ok(answer.ok, `${method} ${path}: ${answer.status}`);
      return answer.json();
    },
    writes: (method) => r.log.filter((x) => x.method === method),
  };
  return r;
}
const account = (subject = "user_1") => fake.fakePhantom({ ids: ++runs, session: { subject }, plan: fake.plan("active") });

async function run(options, body) {
  app.clearStorage();
  const { before, ...rest } = options;
  const r = service(account(), rest);
  await before?.(r);
  try {
    await app.open(r.p.endpoint, (...args) => (r.instead ?? r.fetch)(...args));
    await openRoot();
    await body(r);
  } finally {
    await app.close();
  }
}
const openRoot = async () => {
  await until("Root", () => s().sessions.root && s().views.root?.loaded !== undefined);
  await act(async () => actions.openRoot());
  await until("its chat", () => s().views.root?.loaded && s().views.root.cloudConnection?.taskId && $("[data-composer]"));
};
const reload = async (r) => {
  await app.close();
  await app.open(r.p.endpoint, r.fetch);
  await openRoot();
};
const synced = async (r) => {
  await until("every row", () => app.transport().root?.log?.cursor === r.events.length);
  await settle(30);
};
const main = () => text($("main"));
const click = (el, what = "what to click") => (assert.ok(el, `${what} isn't there`), app.click(el));
const press = (el, key, more) => act(async () => void el.dispatchEvent(new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...more })));
const say = (words) => act(async () => void actions.send("root", words));
const type = (el, value) =>
  act(async () => {
    assert.ok(el, "no field to type in");
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value").set.call(el, value);
    el.dispatchEvent(new win.Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  });
const plain = (words) => assert.doesNotMatch(words, /phantom|ploy|raw server|HTTP|_/i);

/** The rows of the chat about entries, as they are drawn. */
const rows = () => [...doc.querySelectorAll("main [data-root-memory]")];
const lines = () => [...doc.querySelectorAll("main [data-root-line]")].map(text);
const undo = (row = rows().at(-1)) => row && button("Undo", row);
const toast = () => s().toast?.text ?? null;

// ---- The rows in the chat ----

test("what Root saved stands in the chat, and Undo takes it back, also after a reload", () =>
  run({}, async (r) => {
    r.turn = async (said, call) => ((await call("remember", { text: "Use tabs, not spaces." })).done ? "Noted." : "No.");
    await say("Remember that. Use tabs, not spaces.");
    await until("the row", () => rows().length === 1 && /Noted\./.test(main()));
    assert.equal(text(rows()[0]), "Remembered: Use tabs, not spaces. Undo");
    // The call behind it has nothing to add, least of all a name of the tool or that it is saved after Undo.
    assert.doesNotMatch(main(), /\bremembered\b(?!:)|suneiro-root/i);
    assert.equal(main().match(/not spaces/g).length, 2, "the user's words and the row");
    const [{ id }] = r.cloud.saved;
    await click(undo(), "Undo");
    await until("taken back", () => text(rows()[0]) === GONE);
    assert.equal(r.cloud.saved.length, 0);
    const [asked] = r.writes("DELETE");
    assert.deepEqual([asked.path, asked.body], [`/v1/root/memories/${id}`, null]);
    assert.ok(asked.key);
    assert.ok(!undo(), "nothing left to undo");
    await synced(r);
    assert.deepEqual(rows().map(text), [GONE]);
    await reload(r);
    await until("the row", () => rows().length === 1);
    assert.deepEqual(rows().map(text), [GONE]);
  }));

test("what an entry says is text, never Markdown or HTML", () =>
  run({}, async (r) => {
    r.cloud.save("**Bold** <img src=x onerror=alert(1)>\nand a second line", { source: "task" });
    await until("the row", () => rows().length === 1);
    assert.match(rows()[0].textContent, /\*\*Bold\*\* <img src=x onerror=alert\(1\)>\nand a second line/);
    assert.ok(!rows()[0].querySelector("img, strong"));
  }));

test("removed in another tab, one or all: the rows here say so by themselves", () =>
  run({}, async (r) => {
    for (const words of ["One", "Two", "Three"]) r.cloud.save(words);
    await until("the rows", () => rows().length === 3);
    await r.other("DELETE", `root/memories/${r.cloud.saved[0].id}`);
    await until("the first", () => text(rows()[0]) === GONE);
    assert.deepEqual(rows().slice(1).map(text), ["Remembered: Two Undo", "Remembered: Three Undo"]);
    await r.other("DELETE", "root/memories", { confirm: "all" });
    await until("the others", () => rows().every((row) => text(row) === GONE));
    assert.equal(rows().length, 3);
  }));

test("an entry changed twice is one row with its last words, and Undo takes that entry", () =>
  run({}, async (r) => {
    const { id } = r.cloud.save("Use tabs");
    r.cloud.save("Another one");
    await r.other("PATCH", `root/memories/${id}`, { text: "Use two spaces" });
    await r.other("PATCH", `root/memories/${id}`, { text: "Use four spaces" });
    const now = ["Remembered: Use four spaces Undo", "Remembered: Another one Undo"];
    await until("the last words", () => rows().map(text).join() === now.join());
    await reload(r);
    await until("the rows", () => rows().length === 2);
    assert.deepEqual(rows().map(text), now);
    await click(undo(rows()[0]), "Undo");
    await until("taken back", () => text(rows()[0]) === GONE);
    assert.deepEqual(r.cloud.saved.map((entry) => entry.text), ["Another one"]);
  }));

test("changed for an entry from a chat with Root that was deleted: the row is a new one", () =>
  run({}, async (r) => {
    await say("What needs me?");
    await until("answered", () => /Hello\./.test(main()));
    const { id } = r.cloud.save("Use tabs");
    await until("its row", () => rows().length === 1);
    r.cloud.remove();
    await until("the new chat", () => s().views.root?.cloudConnection?.taskId === r.cloud.taskId && !rows().length);
    await r.other("DELETE", `root/memories/${r.cloud.save("Later").id}`);
    await r.other("PATCH", `root/memories/${id}`, { text: "Use spaces" });
    await synced(r);
    assert.deepEqual(rows().map(text), [GONE, "Remembered: Use spaces Undo"]);
  }));

test("a row whose text went with a deleted chat has no text and no Undo", () =>
  run({}, async (r) => {
    // The user's own words, saved in a turn about that chat: the entry stays, its row loses the text.
    r.cloud.emit("memory_saved", { id: crypto.randomUUID(), text: REMOVED }, null);
    await until("the row", () => rows().length === 1);
    assert.equal(text(rows()[0]), CALM);
    assert.ok(!undo());
    assert.doesNotMatch(main(), /\[Removed/);
  }));

test("a chat is deleted elsewhere: what was saved from it is gone from its row, and the user's own words stay", () =>
  run({ purgeLater: true }, async (r) => {
    await until("the repository", () => s().repos.some((x) => !x.unavailable));
    await app.newChat("Rotate the bank keys");
    await act(async () => actions.openRoot());
    const [taskId] = [...r.p.tasks.keys()];
    const reply = "The vault is open again.";
    r.cloud.emit("acp", { update: { sessionUpdate: "agent_message_chunk", messageId: crypto.randomUUID(), content: { type: "text", text: reply } }, chats: [taskId] });
    const { id } = r.cloud.save("The vault is number seven", { source: "task", chats: [taskId] });
    r.cloud.save("Use tabs");
    await r.other("PATCH", `root/memories/${id}`, { text: "The vault is number eight" });
    await until("the rows", () => rows().length === 2 && /eight/.test(main()));
    await r.other("DELETE", `tasks/${taskId}`, { confirm: taskId });
    await until("gone", () => text(rows()[0]) === GONE);
    assert.equal(text(rows()[1]), "Remembered: Use tabs Undo");
    assert.ok(main().includes(reply));
    assert.deepEqual(r.cloud.saved.map((entry) => entry.text), ["Use tabs"]);
    r.cloud.purge();
    const saves = r.events.filter((e) => e.type === "memory_saved" && e.payload.id === id);
    assert.deepEqual(saves.map((e) => e.payload), [{ id, text: REMOVED }, { id, text: REMOVED }]);
    await reload(r);
    await until("the rows", () => rows().length === 2);
    assert.deepEqual(rows().map(text), [GONE, "Remembered: Use tabs Undo"]);
    assert.ok(main().includes(reply));
    assert.doesNotMatch(main(), /number seven|number eight/);
  }));

test("an older row without its text doesn't take the newer words of the entry", async () => {
  const { applyEvents, emptyTranscript } = await app.load("/src/lib/transcript.ts");
  const { normalizeEvent } = await app.load("/src/lib/phantomEvents.ts");
  const row = (seq, words) => normalizeEvent("root", { schemaVersion: 1, id: `e${seq}`, taskId: "t", seq, ts: "2026-12-01T10:00:00Z", type: "memory_saved", payload: { id: "m", text: words } }, 0, { root: true });
  const now = (rows, from) => applyEvents(from, [{ type: "rootRemoved", sessionId: "root", rows }]).items;
  const both = applyEvents(emptyTranscript(), [row(1, "Old words"), row(2, "New words")]);
  assert.equal(both.items.length, 1);
  assert.match(JSON.stringify(now([row(1, REMOVED)], both)), /New words/);
  assert.doesNotMatch(JSON.stringify(now([row(1, REMOVED), row(2, REMOVED)], both)), /words/);
  assert.doesNotMatch(JSON.stringify(now([row(2, REMOVED)], both)), /words/);
});

test("the summary and the new start are one quiet line each, without any text of the summary", () =>
  run({}, async (r) => {
    await say("What needs me?");
    await until("answered", () => /Hello\./.test(main()));
    r.cloud.emit("compacted", { throughSeq: 3, summary: "secret words" });
    await until("the line", () => lines().length === 1);
    r.cloud.emit("memory_reset", { reason: "too_many_chats" });
    await until("both", () => lines().length === 2);
    assert.deepEqual(lines(), [COMPACTED, RESET]);
    assert.doesNotMatch(main(), /secret words|too_many/);
    assert.equal(s().views.root.unread, false);
    await reload(r);
    await until("both", () => lines().length === 2);
    assert.deepEqual(lines(), [COMPACTED, RESET]);
  }));

test("these rows don't cut an answer in two, and a broken one only counts", () =>
  run({}, async (r) => {
    const { applyEvents, emptyTranscript } = await app.load("/src/lib/transcript.ts");
    const { normalizeEvent } = await app.load("/src/lib/phantomEvents.ts");
    const event = (type, payload, root = true) => normalizeEvent("root", { schemaVersion: 1, id: "e", taskId: "t", seq: 1, ts: "2026-12-01T10:00:00Z", type, payload }, 0, { root });
    const chunk = (words) => ({ type: "sessionUpdate", sessionId: "root", update: { sessionUpdate: "agent_message_chunk", messageId: "m", content: { type: "text", text: words } } });
    for (const [type, payload] of [["memory_saved", { id: "m", text: "Tabs" }], ["compacted", { throughSeq: 1 }], ["memory_reset", { reason: "too_many_chats" }]]) {
      const { items } = applyEvents(emptyTranscript(), [chunk("One "), event(type, payload), chunk("sentence.")]);
      assert.deepEqual([items.length, items[0].text], [2, "One sentence."], type);
      assert.equal(event(type, payload, false).type, "cloudIgnored", "a task has no such rows");
    }
    for (const [type, payload] of [["memory_saved", {}], ["memory_saved", { id: 7, text: "raw" }], ["memory_saved", { id: "", text: "raw" }], ["memory_saved", { id: "x", text: ["raw"] }], ["memory_removed", {}], ["memory_removed", { id: "never seen" }]]) r.cloud.emit(type, payload, null);
    await synced(r);
    assert.equal(rows().length, 0);
    assert.doesNotMatch(main(), /\braw\b/);
    assert.equal(s().views.root.cloudConnection.connected, true);
  }));

test("Undo that is refused or not confirmed says why, and the row stays; again, it works", () =>
  run({}, async (r) => {
    r.cloud.save("Use tabs");
    await until("the row", () => undo());
    for (const [fail, why] of [
      [() => (r.cloud.refuse.memory = { status: 403, code: "forbidden" }), "Your sign-in isn't allowed to do that."],
      [() => r.lose("DELETE", "request"), UNCONFIRMED],
    ]) {
      fail();
      await click(undo(), "Undo");
      await until("why", () => toast() === why);
      plain(toast());
      assert.equal(text(rows()[0]), "Remembered: Use tabs Undo");
      r.cloud.refuse = {};
    }
    // It worked, but nobody said so: the chat's own row does.
    r.lose("DELETE", "answer");
    await click(undo(), "Undo");
    await until("removed", () => text(rows()[0]) === GONE);
    assert.equal(r.cloud.saved.length, 0);
  }));

test("Undo of an entry that is gone already is no failure", () =>
  run({}, async (r) => {
    r.cloud.emit("memory_saved", { id: crypto.randomUUID(), text: "Nobody has it" }, null);
    await until("the row", () => undo());
    await click(undo(), "Undo");
    await until("removed", () => text(rows()[0]) === GONE);
    assert.equal(toast(), null);
  }));

test("what Root does with its memory is said in words, never as the name of a tool", async () => {
  const { rootStep } = await app.load("/src/lib/root.ts");
  const step = (tool, result, status = "completed", rawInput = {}) => rootStep({ toolCallId: "c", title: `mcp__suneiro-root__${tool}`, status, rawInput, content: [{ type: "content", content: { type: "text", text: typeof result === "string" ? result : JSON.stringify(result) } }] });
  for (const [said, label, tone] of [
    [step("remember", { done: "already remembered", executed: false, id: "m" }), "Already in Root's memory", "read"],
    [step("forget", { done: "forgotten", executed: true, id: "m" }), GONE, "done"],
    [step("recall", { entries: [{}, {}] }), "Looked in Root's memory (2 entries)", "read"],
    [step("recall", { entries: [{}] }), "Looked in Root's memory (1 entry)", "read"],
    [step("remember", "This looks like a key.", "failed"), "Didn't save it to memory", "failed"],
    [step("forget", "unknown entry", "failed"), "Didn't remove it from memory", "failed"],
    [step("recall", "query required", "failed"), "Couldn't look in Root's memory", "failed"],
  ])
    assert.deepEqual([said.label, said.tone], [label, tone]);
});

// ---- The page ----

const page = () => $("main [data-page=root-memory]");
const entries = () => [...doc.querySelectorAll("main ul[aria-label='What Root remembers'] > li")];
const shown = () => entries().map((li) => text(li.querySelector("[data-entry-text]")));
const about = (li) => text(li.querySelector("[data-entry-about]"));
const form = (label) => $(`main form[aria-label="${label}"]`);
const ADD = "Add to Root's memory";
const CHANGE = "Change this entry";
const field = (label) => form(label)?.querySelector("textarea");
const project = (label) => form(label)?.querySelector("select");
const alertIn = (el) => text([...(el?.querySelectorAll("[role=alert]") ?? [])].find((x) => text(x))) ?? null;
const openPage = async () => {
  await click($("main button[aria-label='Chat options: Root']"), "the menu");
  await click([...doc.querySelectorAll("[role=menuitem]")].find((el) => text(el) === "Memory"), "Memory");
  await until("the page", () => page() && !page().querySelector("[data-loading]"));
};
const add = async (words, projectId = "") => {
  await type(field(ADD), words);
  await type(project(ADD), projectId);
  await click(button("Add", form(ADD)), "Add");
};

test("nothing remembered yet: the page says how to begin, promises nothing, and leads back to the chat", () =>
  run({}, async () => {
    await openPage();
    assert.equal(s().page, "rootMemory");
    assert.match(main(), /Root's memory/);
    assert.ok(main().includes(EMPTY));
    assert.ok(main().includes(LIMITS));
    assert.ok(!button("Remove all"), "nothing to remove");
    plain(main());
    await click(button("Back to Root"), "the way back");
    assert.equal(s().page, "root");
    await openPage();
    await press(win.document.body, "Escape");
    assert.equal(s().page, "root");
  }));

test("the list: newest first, with the project, whose words they are, and the day", () =>
  run({}, async (r) => {
    const repositoryId = r.p.repositories[0].id;
    r.cloud.save("Use tabs");
    r.cloud.save("CI needs Node 22", { source: "task", projectId: repositoryId });
    r.cloud.save("Of a project that left", { projectId: "gone-repo" });
    await openPage();
    assert.deepEqual(shown(), ["Of a project that left", "CI needs Node 22", "Use tabs"]);
    const day = new Date("2026-12-01T10:00:00Z").toLocaleDateString(undefined, { dateStyle: "medium" });
    assert.deepEqual(entries().map(about), [`Project: not connected any more · You said this · ${day}`, `Project: ${PROJECT} · Allowed by you · ${day}`, `All projects · You said this · ${day}`]);
    assert.doesNotMatch(main(), /gone-repo/);
    assert.ok(!main().includes(EMPTY));
  }));

test("add for all projects and for one: what is sent, and the entry is on top at once", () =>
  run({}, async (r) => {
    const repositoryId = r.p.repositories[0].id;
    await openPage();
    assert.deepEqual([...project(ADD).options].map((o) => o.textContent), ["All projects", PROJECT]);
    await add("  Answer in German  ");
    await until("added", () => shown().join() === "Answer in German");
    assert.equal(field(ADD).value, "", "ready for the next one");
    await add("CI needs Node 22", repositoryId);
    await until("both", () => shown().length === 2);
    assert.deepEqual(shown(), ["CI needs Node 22", "Answer in German"]);
    assert.deepEqual(r.writes("POST").map(({ path, body }) => [path, body]), [
      ["/v1/root/memories", { text: "Answer in German", kind: "preference" }],
      ["/v1/root/memories", { text: "CI needs Node 22", kind: "project", projectId: repositoryId }],
    ]);
    assert.equal(new Set(r.writes("POST").map(({ key }) => key)).size, 2);
    await click(button("Back to Root"));
    await until("their rows", () => rows().length === 2);
  }));

test("change an entry: only what changed is sent, and one for all projects is a preference", () =>
  run({}, async (r) => {
    const repositoryId = r.p.repositories[0].id;
    const { id } = r.cloud.save("CI needs Node 20", { projectId: repositoryId });
    r.cloud.save("Newest");
    await openPage();
    const edit = async () => click(button("Edit", entries().find((li) => /Node/.test(text(li)))), "Edit");
    await edit();
    assert.deepEqual([field(CHANGE).value, project(CHANGE).value], ["CI needs Node 20", repositoryId]);
    await type(field(CHANGE), "CI needs Node 22");
    await click(button("Save", form(CHANGE)), "Save");
    await until("saved", () => shown()[0] === "CI needs Node 22" && !form(CHANGE));
    await edit();
    await type(project(CHANGE), "");
    await click(button("Save", form(CHANGE)));
    await until("for all", () => !form(CHANGE) && /^All projects/.test(about(entries()[0])));
    await edit();
    await type(project(CHANGE), repositoryId);
    await click(button("Save", form(CHANGE)));
    await until("for one", () => !form(CHANGE) && about(entries()[0]).startsWith(`Project: ${PROJECT}`));
    assert.deepEqual(r.writes("PATCH").map(({ path, body }) => [path, body]), [
      [`/v1/root/memories/${id}`, { text: "CI needs Node 22" }],
      [`/v1/root/memories/${id}`, { projectId: null, kind: "preference" }],
      [`/v1/root/memories/${id}`, { projectId: repositoryId }],
    ]);
    // Nothing changed, or given up: nothing is sent.
    await edit();
    await click(button("Save", form(CHANGE)));
    await until("closed", () => !form(CHANGE));
    await edit();
    await type(field(CHANGE), "Never mind");
    await press(field(CHANGE), "Escape");
    assert.ok(!form(CHANGE));
    assert.equal(s().page, "rootMemory", "Escape closed the form, not the page");
    assert.equal(r.writes("PATCH").length, 3);
  }));

test("an entry of a project that is no longer connected: its words can be changed, and it keeps the project", () =>
  run({}, async (r) => {
    r.cloud.save("Old words", { projectId: "gone-repo" });
    await openPage();
    await click(button("Edit", entries()[0]));
    assert.equal(project(CHANGE).value, "gone-repo");
    await type(field(CHANGE), "New words");
    await click(button("Save", form(CHANGE)));
    await until("saved", () => shown()[0] === "New words");
    assert.deepEqual(r.writes("PATCH")[0].body, { text: "New words" });
    assert.equal(r.cloud.saved[0].projectId, "gone-repo");
  }));

test("remove one, then all of them after a question", () =>
  run({}, async (r) => {
    for (const words of ["One", "Two", "Three"]) r.cloud.save(words);
    await openPage();
    await click(button("Remove", entries()[1]), "Remove");
    await until("removed", () => shown().join() === "Three,One");
    await click(button("Remove all"), "Remove all");
    assert.ok(main().includes("Remove everything Root remembers? Your tasks stay."));
    assert.ok(doc.activeElement === button("Cancel", page()), "the safe answer has the focus");
    await click(button("Cancel", page()));
    assert.equal(r.cloud.saved.length, 2);
    await click(button("Remove all"));
    await click(button("Remove everything", page()), "the answer");
    await until("nothing left", () => main().includes(EMPTY));
    assert.equal(r.cloud.saved.length, 0);
    assert.deepEqual(r.writes("DELETE").at(-1).body, { confirm: "all" });
    assert.ok(r.writes("DELETE").every(({ key }) => key));
    await click(button("Back to Root"));
    await until("the chat says so, too", () => rows().length === 3 && rows().every((row) => text(row) === GONE));
  }));

const REFUSED = [
  [{ status: 400, code: "invalid_memory" }, "This text is empty or too long to save. Change it and try again."],
  [{ status: 400, code: "root_memory_secret" }, "This looks like a password or key, so it wasn't saved."],
  [{ status: 403, code: "repository_forbidden" }, "Your account can't use this project any more. Choose another one."],
  [{ status: 507, code: "root_memory_full" }, "Root's memory is full. Remove something first, then try again."],
  [{ status: 507, code: "storage_pressure" }, "Suneiro Cloud can't store anything new right now. Try again later."],
  [{ status: 403, code: "forbidden" }, "Your sign-in isn't allowed to do that."],
  [{ status: 403, code: "root_identity_required" }, "Suneiro Cloud couldn't do that. Try again later."],
  [{ status: 429, code: "rate_limited" }, "Too many requests. Wait a minute, then try again."],
  [{ status: 500, code: "internal" }, UNCONFIRMED],
];
test("every refusal in plain words, where it was asked, and the words stay in the field", () =>
  run({}, async (r) => {
    r.cloud.save("Use tabs");
    await openPage();
    for (const [refusal, why] of REFUSED) {
      r.cloud.refuse.memory = refusal;
      await add("My own words");
      await until(refusal.code, () => alertIn(form(ADD)) === why);
      assert.equal(field(ADD).value, "My own words");
      await click(button("Edit", entries()[0]));
      await type(field(CHANGE), "Other words");
      await click(button("Save", form(CHANGE)));
      await until(refusal.code, () => alertIn(form(CHANGE)) === why);
      assert.equal(field(CHANGE).value, "Other words");
      await click(button("Cancel", form(CHANGE)));
      assert.deepEqual(shown(), ["Use tabs"]);
      plain(main());
    }
    r.cloud.refuse.memory = { status: 403, code: "forbidden" };
    await click(button("Remove", entries()[0]));
    await until("why not", () => alertIn(entries()[0]) === "Your sign-in isn't allowed to do that.");
    await click(button("Remove all"));
    await click(button("Remove everything", page()));
    await until("why not all", () => [...page().querySelectorAll("[role=alert]")].filter((x) => text(x) === "Your sign-in isn't allowed to do that.").length >= 1 && r.writes("DELETE").length === 2);
    assert.deepEqual(shown(), ["Use tabs"]);
  }));

test("a password, an empty text and one that is too long are not saved; the service decides about the first, the app about the others", () =>
  run({}, async (r) => {
    await openPage();
    await add("password: hunter22!");
    await until("refused", () => alertIn(form(ADD)) === "This looks like a password or key, so it wasn't saved.");
    await add("ü".repeat(513));
    await until("too long", () => /too long/.test(alertIn(form(ADD))));
    await add("   ");
    await settle(20);
    assert.equal(r.writes("POST").length, 1);
    await add("ü".repeat(512));
    await until("fits", () => shown().length === 1);
    assert.equal(alertIn(form(ADD)), null);
  }));

test("added, but the answer is lost: the same words again are the same entry, not a second one", () =>
  run({}, async (r) => {
    await openPage();
    r.lose("POST", "answer");
    await add("Use tabs");
    await until("not confirmed", () => alertIn(form(ADD)) === UNCONFIRMED);
    await until("the list knows better", () => shown().join() === "Use tabs");
    await click(button("Add", form(ADD)));
    await until("confirmed", () => alertIn(form(ADD)) === null && field(ADD).value === "");
    const keys = () => r.writes("POST").map(({ key }) => key);
    assert.equal(new Set(keys()).size, 1);
    assert.deepEqual(r.cloud.saved.map((entry) => entry.text), ["Use tabs"]);
    // The same words later are a new entry.
    await click(button("Remove", entries()[0]));
    await until("removed", () => !shown().length);
    await add("Use tabs");
    await until("again", () => shown().join() === "Use tabs");
    assert.equal(new Set(keys()).size, 2);
  }));

test("the first try arrived after all, and its entry was removed since: the same words are saved anew", () =>
  run({}, async (r) => {
    await openPage();
    r.lose("POST", "answer");
    await add("Use tabs");
    await until("not confirmed", () => alertIn(form(ADD)) === UNCONFIRMED && shown().length === 1);
    await click(button("Remove", entries()[0]));
    await until("removed", () => !shown().length);
    await click(button("Add", form(ADD)));
    await until("saved", () => shown().join() === "Use tabs");
    assert.equal(alertIn(form(ADD)), null);
  }));

test("everything was removed, but the answer is lost: a later try removes what came since, too", () =>
  run({}, async (r) => {
    r.cloud.save("One");
    await openPage();
    const all = async () => {
      if (button("Remove all")) await click(button("Remove all"));
      await click(button("Remove everything", page()), "the answer");
    };
    r.lose("DELETE", "request");
    await all();
    await until("not confirmed", () => alertIn(page()) === UNCONFIRMED);
    r.cloud.save("Two");
    await until("both", () => shown().length === 2);
    await all();
    await until("nothing left", () => main().includes(EMPTY));
    assert.equal(r.cloud.saved.length, 0);
  }));

test("the list can't be read: the page says so instead of showing an empty one, and tries again", () =>
  run({}, async (r) => {
    r.cloud.save("Use tabs");
    r.cloud.refuse.memories = { status: 503, code: "http_error" };
    await openPage();
    assert.equal(alertIn(page()), "Suneiro Cloud can't be reached right now. Try again in a moment.");
    assert.ok(!main().includes(EMPTY));
    r.cloud.refuse = {};
    await click(button("Try again", page()), "Try again");
    await until("the list", () => shown().join() === "Use tabs");
    assert.equal(alertIn(page()), null);
  }));

test("one change at a time: while an entry is added, nothing else is sent", () =>
  run({}, async (r) => {
    r.cloud.save("Use tabs");
    await openPage();
    await click(button("Edit", entries()[0]));
    await type(field(CHANGE), "Use spaces");
    let go;
    r.hold = new Promise((done) => (go = done));
    await add("Slow one");
    await click(button("Save", form(CHANGE)));
    assert.equal(r.writes("PATCH").length, 0);
    r.hold = null;
    go();
    await until("added", () => shown().includes("Slow one"));
    assert.equal(field(CHANGE).value, "Use spaces", "still there to save");
    await click(button("Save", form(CHANGE)));
    await until("saved", () => shown()[0] === "Use spaces");
  }));

test("changes in another tab show here: an entry added, changed and removed, also the one being changed", () =>
  run({}, async (r) => {
    const { id } = r.cloud.save("Use tabs");
    await openPage();
    await r.other("POST", "root/memories", { text: "From the other tab", kind: "preference" });
    await until("added", () => shown().join() === "From the other tab,Use tabs");
    await r.other("PATCH", `root/memories/${id}`, { text: "Use spaces" });
    await until("changed", () => shown().join() === "Use spaces,From the other tab");
    await type(field(ADD), "Half a thought");
    await click(button("Edit", entries()[0]));
    await r.other("DELETE", `root/memories/${id}`);
    await until("removed", () => shown().join() === "From the other tab" && !form(CHANGE));
    assert.match(main(), /The entry you were changing was removed\./);
    assert.equal(field(ADD).value, "Half a thought");
  }));

test("saving an entry that is gone says so", () =>
  run({}, async (r) => {
    r.cloud.save("Use tabs");
    await openPage();
    await click(button("Edit", entries()[0]));
    await type(field(CHANGE), "Use spaces");
    r.cloud.refuse.memory = { status: 404, code: "memory_not_found" };
    await click(button("Save", form(CHANGE)));
    await until("why", () => alertIn(form(CHANGE)) === "This entry is no longer there.");
    // Really gone, and no event said so: the list is read again.
    r.cloud.refuse = {};
    app.transport().root.stream.abort();
    r.cloud.unsave(r.cloud.saved[0].id);
    await click(button("Save", form(CHANGE)));
    await until("the form is gone", () => !form(CHANGE) && main().includes(EMPTY));
    assert.match(main(), /The entry you were changing was removed\./);
  }));

test("without the events, coming back to the tab reads the list again", () =>
  run({}, async (r) => {
    r.cloud.save("Use tabs");
    await openPage();
    app.transport().root.stream.abort();
    await settle(20);
    await r.other("POST", "root/memories", { text: "Unheard", kind: "preference" });
    await settle(40);
    assert.deepEqual(shown(), ["Use tabs"]);
    await app.look();
    await until("read again", () => shown().join() === "Unheard,Use tabs");
  }));

test("a chat is deleted: what was saved from it leaves the page at once, even if the list can't be read", () =>
  run({ purgeLater: true }, async (r) => {
    await until("the repository", () => s().repos.some((x) => !x.unavailable));
    const workspaceId = await app.newChat("Rotate the bank keys");
    await act(async () => actions.openRoot());
    const [taskId] = [...r.p.tasks.keys()];
    r.cloud.save("The vault is number seven", { source: "task", chats: [taskId] });
    r.cloud.save("Use tabs");
    await openPage();
    await until("both", () => shown().length === 2);
    r.cloud.refuse.memories = { status: 503, code: "http_error" };
    await act(async () => void (await api.deleteCloudChat(workspaceId)));
    await until("gone", () => !/vault/.test(main()));
    assert.match(main(), /Use tabs/);
    r.cloud.refuse = {};
    await app.look();
    await until("the list", () => shown().join() === "Use tabs" && !alertIn(page()));
  }));

test("Root is switched off: the page goes quietly, and the user is on Home; a click on Undo then says nothing either", () =>
  run({}, async (r) => {
    r.cloud.save("Use tabs");
    await openPage();
    app.transport().root.stream.abort();
    r.cloud.off = true;
    await add("Too late");
    await until("Home", () => s().page === "home" && !s().sessions.root);
    assert.equal(toast(), null);
    r.cloud.off = false;
    await reload(r);
    await until("the row", () => undo());
    app.transport().root.stream.abort();
    r.cloud.off = true;
    await click(undo(), "Undo");
    await until("Home", () => s().page === "home");
    assert.equal(toast(), null);
  }));

test("a service from before these routes: the page says that it isn't available, and Root stays", () =>
  run({ memories: false }, async () => {
    await openPage();
    assert.equal(alertIn(page()), "Root's memory isn't available right now. Try again later.");
    await settle(30);
    assert.ok(s().sessions.root);
    await click(button("Back to Root"));
    assert.equal(s().page, "root");
  }));

test("another account in the same tab sees nothing of it, also not from an answer that was on its way", () =>
  run({}, async (r) => {
    r.cloud.save("Ada's own words");
    await openPage();
    await click(button("Edit", entries()[0]));
    let go;
    r.hold = new Promise((done) => (go = done));
    await app.look();
    const next = service(account("user_2"), {});
    next.cloud.save("Carl's own words");
    await act(() => api.cloudSignOut());
    r.instead = next.fetch;
    await act(async () => {
      await api.cloudConnectKey(fake.FAKE_KEY);
      await actions.refreshCloudAccount();
    });
    go();
    await openRoot();
    assert.doesNotMatch(doc.body.textContent, /Ada/);
    await openPage();
    await until("the other list", () => shown().join() === "Carl's own words");
    await settle(30);
    assert.doesNotMatch(doc.documentElement.outerHTML, /Ada/);
    assert.ok(!form(CHANGE));
    assert.doesNotMatch(app.stored(), /own words/);
  }));

// ---- When the chat is deleted ----

const dialog = () => $("[role=alertdialog]");
const choice = () => dialog().querySelector("input[type=checkbox]");
const askToDelete = async () => {
  await click($("main button[aria-label='Chat options: Root']"), "the menu");
  await click([...doc.querySelectorAll("[role=menuitem]")].find((el) => text(el) === "Delete Root chat"));
  assert.ok(dialog());
};
const confirm = () => click(button("Delete Root chat", dialog()) ?? button("Try again", dialog()), "the answer");

test("Root's chat is deleted: what it remembers stays, unless the user chooses otherwise", () =>
  run({}, async (r) => {
    r.cloud.save("Use tabs");
    await askToDelete();
    assert.match(text(dialog()), /Also remove what Root remembers/);
    assert.equal(choice().checked, false);
    await confirm();
    await until("deleted", () => !dialog());
    assert.equal(toast(), "Chat deleted.");
    assert.deepEqual(r.writes("DELETE").map(({ path }) => path), ["/v1/root"]);
    assert.equal(r.cloud.saved.length, 1);

    await askToDelete();
    assert.equal(choice().checked, false, "off again");
    await click(choice());
    await confirm();
    await until("deleted", () => !dialog());
    assert.equal(toast(), "Chat deleted. Root remembers nothing now.");
    assert.deepEqual(r.writes("DELETE").slice(1).map(({ path, body }) => [path, body.confirm === "all"]), [["/v1/root", false], ["/v1/root/memories", true]]);
    assert.equal(r.cloud.saved.length, 0);
    await openPage();
    assert.ok(main().includes(EMPTY));
  }));

test("the chat is not deleted: nothing of the memory goes either", () =>
  run({}, async (r) => {
    r.cloud.save("Use tabs");
    r.cloud.refuse.delete = { status: 409, code: "root_busy" };
    await askToDelete();
    await click(choice());
    await confirm();
    await until("why", () => /still doing something/.test(alertIn(dialog())));
    assert.equal(r.cloud.saved.length, 1);
    assert.deepEqual(r.writes("DELETE").map(({ path }) => path), ["/v1/root"]);
  }));

test("the chat is deleted, but the memory isn't: the question says exactly that, and only the rest is tried again", () =>
  run({}, async (r) => {
    r.cloud.save("Use tabs");
    r.cloud.refuse.memory = { status: 403, code: "forbidden" };
    await askToDelete();
    await click(choice());
    await confirm();
    await until("why", () => alertIn(dialog()) === "The chat is deleted, but what Root remembers is still there. Your sign-in isn't allowed to do that.");
    const chat = r.cloud.taskId;
    r.cloud.refuse.memory = { status: 500, code: "internal" };
    await confirm();
    await until("nobody knows", () => alertIn(dialog()) === `The chat is deleted, but what Root remembers may still be there. ${UNCONFIRMED}`);
    r.cloud.refuse = {};
    await confirm();
    await until("done", () => !dialog());
    assert.equal(r.cloud.saved.length, 0);
    assert.equal(r.cloud.taskId, chat, "the new chat stays");
    assert.deepEqual(r.writes("DELETE").map(({ path }) => path), ["/v1/root", ...Array(3).fill("/v1/root/memories")]);
  }));

test("the choice is there for the keyboard, and only in the question about Root's chat", () =>
  run({}, async () => {
    await askToDelete();
    const seen = new Set([doc.activeElement]);
    for (let i = 0; i < 4; i++) {
      await press(doc.activeElement, "Tab");
      seen.add(doc.activeElement);
    }
    assert.ok(seen.has(choice()), "Tab reaches it");
    assert.equal(seen.size, 3);
    assert.equal(text(choice().closest("label")), "Also remove what Root remembers");
    await press(doc.activeElement, "Escape");
    await until("the repository", () => s().repos.some((x) => !x.unavailable));
    await app.newChat("Add a dark theme");
    await click($("main button[aria-label^='Task options:']"), "the task's menu");
    await click([...doc.querySelectorAll("[role=menuitem]")].find((el) => text(el) === "Delete task"));
    assert.ok(dialog());
    assert.ok(!choice());
  }));
