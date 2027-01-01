import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { webApp } from "./webApp.mjs";

// Task deletion invalidates controls immediately. Later, silent purge drops hidden tool data and saved memory, not Root's history.
const app = await webApp({ width: 390, height: 844 });
const { s, act, actions, fake, settle, until, text, $, button, doc, win } = app;
const { fakeRoot } = await app.load("/src/dev/fakeRoot.ts");
const { purgeRows } = await app.load("/src/dev/rootForget.ts");
const { useWaiting } = await app.load("/src/lib/web/waiting.ts");
test.after(() => app.stop());
// Without a size the virtual transcript has no rows.
for (const [name, large, small] of [["offsetHeight", 5000, 40], ["offsetWidth", 390, 390]])
  Object.defineProperty(win.HTMLElement.prototype, name, { configurable: true, get() { return /overflow/.test(this.className) ? large : small; } });

const REMOVED = "[Removed: this chat was deleted]";
const CALM = "This part was removed because a task was deleted.";
/** What only the task knows that gets deleted, and what only the other one does. */
const BANK = { title: "Rotate the bank keys", prompt: "Rotate the bank keys\nThe vault is number seven.", note: "Vault seven is open again." };
const THEME = { title: "Add a dark theme", prompt: "Add a dark theme\nIt follows the system.", note: "The theme follows the system." };
const OF_BANK = /bank key|vault/i;
let runs = 700;

/** Root has started both tasks in one turn, the user allowed them, and Root has told of what each of them reported. */
async function run(options, body) {
  app.clearStorage();
  const { started = true, ...rest } = options;
  const p = fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("active") });
  const service = fakeRoot(p, (said, call, write) => r.turn(said, call, write), undefined, { atOnce: true, purgeLater: true, ...rest });
  const r = {
    p, ...service,
    offline: false,
    /** GETs of this tab. */
    reads: [],
    turn: async (said, call) => {
      if (said.startsWith("[Notes from chats]")) return `News: ${JSON.parse(said.split("\n")[1]).at(-1).text}`;
      if (said !== "Start both") return "Hello.";
      const { projects } = await call("list_projects", {});
      for (const { prompt } of [BANK, THEME]) await call("start_chat", { projectId: projects[0].projectId, prompt });
      return "Both wait for your OK.";
    },
    fetch: async (url, init = {}) => {
      const { pathname, search } = new URL(String(url));
      if (r.offline) throw new TypeError("Failed to fetch");
      if ((init.method ?? "GET") === "GET") r.reads.push(pathname + search);
      return service.fetch(url, init);
    },
    id: (title) => [...p.tasks.values()].find((t) => t.turns[0].prompt.includes(title)).id,
    /** Deleted in another tab. */
    remove: async (title) => {
      const id = r.id(title);
      const answer = await service.fetch(`${p.endpoint}/v1/tasks/${id}`, { method: "DELETE", headers: { Authorization: `Bearer ${fake.FAKE_KEY}`, "Idempotency-Key": crypto.randomUUID() }, body: JSON.stringify({ confirm: id }) });
      assert.equal(answer.status, 200);
    },
    tell: (task) => act(() => service.notes([{ taskId: r.id(task.title), kind: "finished", text: task.note }])),
  };
  try {
    await app.open(p.endpoint, r.fetch);
    await openRoot();
    if (started) {
      await say("Start both");
      await until("the cards", () => r.cards.size === 2 && s().views.root.questions.length === 2);
      for (const left of [1, 0]) {
        await app.click(button("Allow"));
        await until("allowed", () => r.cards.size === left && s().views.root.questions.length === left);
      }
      await until("both tasks", () => s().workspaces.length === 2);
      for (const task of [BANK, THEME]) await r.tell(task);
      await synced(r);
      assert.match(main(), /Rotate the bank keys[^]*The vault is number seven[^]*News: Vault seven is open again/);
    }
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
const say = (words) => act(async () => void actions.send("root", words));
/** Every row of the service is here, and nothing is on its way. */
const synced = async (r) => {
  const log = () => app.transport().root?.log;
  await until("every row", () => log()?.cursor === r.events.length);
  await settle(30);
};
/** The user comes back to the tab: it reads the whole list again. */
const look = () => act(async () => void win.dispatchEvent(new win.Event("focus")));
const main = () => text($("main"));
const items = () => s().views.root.transcript.items;
/** Root's calls as the user reads them. */
const cards = () => [...doc.querySelectorAll("main [data-index]")].filter((el) => items()[el.dataset.index]?.kind === "tool").map(text);
const failed = () => doc.querySelectorAll("main .lucide-x").length;
/** The chat as it is drawn, row by row. */
const drawn = () => [...doc.querySelectorAll("main [data-index]")].map(text);
const links = (pattern) => [...doc.querySelectorAll("main [data-index] :is(button, a, [role=button], [role=link])")].filter((el) => pattern.test(text(el)));
function history() {
  assert.match(main(), /Rotate the bank keys[^]*The vault is number seven/);
  assert.ok(drawn().some((row) => row.includes(BANK.note) && !row.includes("News:")), "shared note");
  assert.ok(main().includes(`News: ${BANK.note}`), "Root's answer");
  const transcript = [...doc.querySelectorAll("main [data-index]")].filter((el) => !el.querySelector("[data-root-memory]"));
  assert.doesNotMatch(transcript.map(text).join(" "), /removed because|\[Removed/);
  assert.equal(links(OF_BANK).length, 0, "no action on a deleted task");
}

/** Where these words still are: on the page, in its title and address, in what the browser stores, and in anything that the app keeps in memory. */
function kept(pattern) {
  const found = [];
  for (const [where, value] of [["page", doc.documentElement.outerHTML], ["address", win.location.href], ["storage", app.stored()]]) if (pattern.test(value)) found.push(where);
  const seen = new Set();
  const look = (value, path) => {
    if (typeof value === "string") return void (pattern.test(value) && found.push(path));
    if (value === null || typeof value !== "object" || seen.has(value) || value instanceof win.Node) return;
    seen.add(value);
    if (value instanceof Map) for (const [k, v] of value) look(k, `${path}<key>`), look(v, `${path}.${String(k)}`);
    else if (value instanceof Set) for (const v of value) look(v, `${path}<item>`);
    else for (const k of Object.keys(value)) look(value[k], `${path}.${k}`);
  };
  look(app.transport(), "transport");
  look(s(), "store");
  look(useWaiting.getState(), "waiting");
  return found;
}

// ---- The open tab ----

test("deleted in another tab: only the deleted task loses its links; both histories survive purge and reload", () =>
  run({}, async (r) => {
    assert.ok(links(OF_BANK).length);
    await r.remove(BANK.title);
    await look();
    await until("it is gone", () => s().workspaces.length === 1);
    history();
    assert.deepEqual(s().workspaces.map((w) => w.id), [r.id("dark")]);
    assert.ok(links(/dark theme/i).length);
    assert.match(main(), /News: The theme follows the system\./, "Root's answer to the other task's note");
    assert.match(main(), /Start both/, "what the user wrote");
    const now = drawn();

    // About 9 seconds later. No event says so, and nothing changes here.
    const { length } = r.events;
    r.cloud.purge();
    assert.equal(r.events.length, length);
    assert.match(JSON.stringify(r.events), OF_BANK);
    await settle(50);
    assert.deepEqual(drawn(), now);
    assert.equal(s().views.root.cloudConnection.connected, true);

    // A reload says the same, row by row.
    await reload(r);
    await until("the rows", () => drawn().length === now.length);
    assert.deepEqual(drawn(), now);
    history();
    assert.ok(links(/dark theme/i).length);
  }));

test("a tab that is only looked at learns of it within a minute, without another read of a task that is there", () =>
  run({}, async (r) => {
    await r.remove(BANK.title);
    const before = r.reads.length;
    // What chatSync.ts does every minute while the tab is visible.
    await act(() => app.api.cloudRefresh(true));
    await until("task removed", () => s().workspaces.length === 1);
    history();
    const asked = r.reads.slice(before).filter((path) => /^\/v1\/tasks\//.test(path));
    assert.deepEqual(asked, [`/v1/tasks/${r.id("bank")}`]);
  }));

test("deleted in this tab: the same, without a word from elsewhere", () =>
  run({}, async (r) => {
    await act(() => app.api.deleteCloudChat(r.id(BANK.title)));
    await until("it is gone", () => s().workspaces.length === 1);
    history();
    assert.equal(s().toast, null);
  }));

test("a reload with nothing deleted asks for no task because of Root", () =>
  run({}, async (r) => {
    const before = r.reads.length;
    await reload(r);
    await synced(r);
    assert.match(main(), OF_BANK);
    // Only the one that the page opens: the list names both.
    assert.ok(!r.reads.slice(before).includes(`/v1/tasks/${r.id("bank")}`));
  }));

test("a deletion that has nothing to do with Root's chat changes nothing there", () =>
  run({ started: false }, async (r) => {
    await say("Hello?");
    await until("the answer", () => /Hello\./.test(main()));
    const id = await app.newChat("Fix the tests");
    await act(async () => actions.openRoot());
    await synced(r);
    const before = items();
    const rows = [...doc.querySelectorAll("main [data-index]")];
    await r.remove("Fix the tests");
    await look();
    await until("it is gone", () => !s().workspaces.some((w) => w.id === id));
    assert.ok(items() === before, "the chat isn't even folded again");
    assert.ok(rows.every((el, i) => el === doc.querySelectorAll("main [data-index]")[i]));
  }));

test("invalidating controls preserves row identity and unrelated transcript items", () =>
  run({}, async (r) => {
    const before = items();
    const rows = [...doc.querySelectorAll("main [data-index]")];
    await r.remove(BANK.title);
    await look();
    await until("task removed", () => s().workspaces.length === 1);
    const after = items();
    assert.deepEqual(after.map((it) => [it.kind, it.key]), before.map((it) => [it.kind, it.key]));
    assert.ok([...doc.querySelectorAll("main [data-index]")].every((el, i) => el === rows[i]), "no row is replaced");
    const same = after.filter((it, i) => it === before[i]).map((it) => it.kind);
    assert.ok(["user", "turnEnd", "rootNote", "assistant"].every((kind) => same.includes(kind)), same.join());
  }));

test("two chats deleted shortly after each other: both are gone, also when the first one is erased in between", () =>
  run({}, async (r) => {
    await r.remove(BANK.title);
    await look();
    r.cloud.purge();
    await r.remove(THEME.title);
    await look();
    await until("both are gone", () => s().workspaces.length === 0);
    history();
    assert.ok(main().includes(`News: ${THEME.note}`));
    assert.equal(links(/dark theme/i).length, 0);
    const now = drawn();
    r.cloud.purge();
    await reload(r);
    await until("the rows", () => drawn().length === now.length);
    assert.deepEqual(drawn(), now);
  }));

test("a screen reader hears it once", () =>
  run({}, async (r) => {
    const heard = [];
    const live = "[role=status], [role=alert], [aria-live]";
    const watch = new win.MutationObserver((changes) => {
      for (const { target, addedNodes } of changes) {
        const said = [...addedNodes].flatMap((n) => (n.nodeType === 1 ? [...(n.matches(live) ? [n] : []), ...n.querySelectorAll(live)] : []));
        const inside = (target.nodeType === 1 ? target : target.parentElement)?.closest(live);
        heard.push(...said.map(text), ...(inside ? [text(inside)] : []));
      }
    });
    watch.observe(doc.body, { childList: true, subtree: true, characterData: true });
    await r.remove(BANK.title);
    await look();
    await until("task removed", () => s().workspaces.length === 1);
    r.cloud.purge();
    await look();
    await settle(50);
    watch.disconnect();
    assert.deepEqual(heard.filter(Boolean), ["This task was deleted from Suneiro Cloud."]);
  }));

// ---- What still arrives, and what waits ----

test("reconnect retains notes and replies but no links, even for a task created and deleted while offline", () =>
  run({}, async (r) => {
    r.offline = true;
    await settle(20);
    const { fetch } = r.p;
    const LATE = { title: "Read the payroll", note: "The payroll is in room nine." };
    const answer = await fetch(`${r.p.endpoint}/v1/tasks`, { method: "POST", headers: { Authorization: `Bearer ${fake.FAKE_KEY}`, "Idempotency-Key": crypto.randomUUID() }, body: JSON.stringify({ source: { repositoryId: r.p.repositories[0].id, revision: "a".repeat(40) }, agent: { family: "claude", plan: false }, prompt: LATE.title }) });
    assert.ok(answer.ok);
    await r.tell(LATE);
    await r.remove(LATE.title);
    await r.remove(BANK.title);
    r.offline = false;
    await look();
    await synced(r);
    await until("both gone", () => s().workspaces.length === 1 && main().includes(`News: ${LATE.note}`) && !links(/payroll/i).length);
    history();
    assert.deepEqual(s().workspaces.map((w) => w.id), [r.id("dark")]);
    assert.equal(s().views.root.cloudConnection.connected, true);
  }));

test("a reload before purge shows history without reviving controls", () =>
  run({}, async (r) => {
    await r.remove(BANK.title);
    await reload(r);
    await synced(r);
    history();
  }));

test("late notes and answers appear without even briefly reviving links", () =>
  run({}, async (r) => {
    await r.remove(BANK.title);
    await look();
    await until("task removed", () => s().workspaces.length === 1);
    const before = drawn().length;
    const seen = [];
    const watch = new win.MutationObserver(() => links(OF_BANK).length && seen.push(main()));
    watch.observe(doc.body, { childList: true, subtree: true, characterData: true });
    r.cloud.emit("note", { noteId: "late", chatId: r.id("bank"), project: "octo/hello", title: BANK.title, kind: "finished", text: BANK.note });
    r.cloud.emit("acp", { update: { sessionUpdate: "agent_message_chunk", messageId: crypto.randomUUID(), content: { type: "text", text: BANK.note } }, chats: [r.id("bank")] });
    await synced(r);
    watch.disconnect();
    assert.deepEqual(seen, []);
    assert.equal(drawn().slice(before).filter((row) => row.includes(BANK.note)).length, 2);
    assert.equal(s().views.root.cloudConnection.connected, true);
  }));

test("what Root is writing about the chat goes with it, and doesn't come back", () =>
  run({}, async (r) => {
    let go;
    r.turn = async (said, call, write) => {
      await call("read_chat", { chatId: r.id("bank") });
      write("The vault is");
      await new Promise((done) => (go = done));
      return "The vault is open.";
    };
    await say("What about octo/hello?");
    await until("the draft", () => /The vault is/.test(text($("[data-root-draft]")) ?? ""));
    await r.remove(BANK.title);
    await look();
    await until("draft canceled", () => s().workspaces.length === 1 && !$("[data-root-draft]"));
    go();
    await synced(r);
    assert.ok(!$("[data-root-draft]"));
    assert.match(main(), /A chat this answer may have used was deleted\. Ask again\./);
    assert.doesNotMatch(main(), /The vault is open\./);
    history();
  }));

test("an open card about the chat goes; one for another chat, from the same turn, stays whole and works", () =>
  run({}, async (r) => {
    r.turn = async (_, call) => {
      await call("message_chat", { chatId: r.id("bank"), text: "Close the vault." });
      await call("message_chat", { chatId: r.id("dark"), text: "Use less blue." });
      return "Both wait.";
    };
    await say("Tell both what you think");
    await until("the cards", () => s().views.root.questions.length === 2);
    await r.remove(BANK.title);
    await look();
    await until("one is left", () => s().views.root.questions.length === 1);
    await synced(r);
    history();
    assert.equal(doc.querySelectorAll("[role=group][aria-label='Root needs your OK']").length, 1);
    const card = $("[role=group][aria-label='Root needs your OK']");
    assert.match(text(card), /Add a dark theme[^]*Use less blue\./);
    await app.click(button("Allow", card));
    await until("sent", () => r.p.tasks.get(r.id("dark")).turns.length === 2);
  }));

test("this tab and the service take the same out of every kind of row", () =>
  run({}, async (r) => {
    const bank = r.id("bank");
    const steps = [
      // Only a list: the list goes, the answer stays.
      [["list_chats", {}]],
      [["read_chat", { chatId: bank }]],
      [["clear_chats", { chatIds: [bank, r.id("dark")] }]],
      [["stop_chat", { chatId: bank }], ["message_chat", { chatId: r.id("dark"), text: "Go on." }]],
    ];
    for (const calls of steps) {
      r.turn = async (_, call) => {
        for (const [tool, args] of calls) await call(tool, args);
        return "Done looking.";
      };
      const { length } = r.events;
      await say("Look at octo/hello");
      await until("the turn", () => r.events.slice(length).some((e) => e.type === "turn_completed"));
      await synced(r);
    }
    // From memory: the row names the chat it may come from.
    r.cloud.emit("acp", { update: { sessionUpdate: "agent_message_chunk", messageId: crypto.randomUUID(), content: { type: "text", text: "Vault seven, as I said." } }, chats: [bank] });
    await synced(r);
    await r.remove(BANK.title);
    await look();
    await until("task removed", () => s().workspaces.length === 1);
    assert.match(main(), /Vault seven, as I said\./);
    assert.equal(drawn().filter((row) => row.includes("Done looking.")).length, steps.length);
    await synced(r);
    const here = await app.api.sessionEvents("root");
    const now = drawn();
    r.cloud.purge();
    await reload(r);
    await until("the rows", () => drawn().length === now.length);
    assert.deepEqual(here, await app.api.sessionEvents("root"));
    assert.deepEqual(drawn(), now);
  }));

test("purge keeps the read caption but not messages, raw output or hidden arguments", () => {
  const chatId = crypto.randomUUID();
  const caption = { chatId, workspaceId: crypto.randomUUID(), title: BANK.title, project: "octo/hello" };
  const [, payload] = memoryTool("read_chat", { chatId, cursor: "hidden cursor" }, { ...caption, messages: ["hidden result"] }, [chatId]);
  payload.update.rawOutput = "hidden output";
  const [row] = purgeRows([{ type: "acp", seq: 1, turnId: "read", payload }], chatId, [], []);
  assert.deepEqual(JSON.parse(row.payload.update.content[0].content.text), caption);
  assert.doesNotMatch(JSON.stringify(row), /hidden/);
});

// ---- The words after a reload ----

test("two tasks from one turn, one of them deleted: after a reload no card says that it failed", () =>
  run({}, async (r) => {
    const before = cards();
    assert.equal(before.length, 5);
    await r.remove(BANK.title);
    r.cloud.purge();
    await reload(r);
    await synced(r);
    history();
    assert.deepEqual(cards(), before);
    const historical = [...doc.querySelectorAll("[data-root-history-card]")];
    assert.equal(historical.length, 2);
    assert.ok(historical.some((row) => text(row).includes(BANK.title)));
    assert.ok(historical.every((row) => !row.querySelector("button, a")));
    assert.equal(failed(), 0);
    assert.doesNotMatch(main(), /Didn't|didn't work|\[Removed/);
    // The task that is still there is not said to be gone.
    assert.deepEqual(s().workspaces.map((w) => w.id), [r.id("dark")]);
    assert.match(main(), /News: The theme follows the system\./);
  }));

test("a real failure retains its label and explanation after purge", () =>
  run({ started: false }, async (r) => {
    r.turn = async (_, call) => {
      const { projects } = await call("list_projects", {});
      await call("start_chat", { projectId: projects[0].projectId, prompt: BANK.prompt });
      await call("start_chat", { projectId: "unknown", prompt: BANK.prompt });
      return "One waits.";
    };
    await say("Start one");
    await until("the card", () => s().views.root.questions.length === 1);
    await synced(r);
    assert.ok(cards().some((c) => /^Didn't start a task.*unknown project/.test(c)), cards().join("\n"));
    await app.click(button("Allow"));
    await until("the task", () => s().workspaces.length === 1);
    await synced(r);
    await r.remove(BANK.title);
    r.cloud.purge();
    await reload(r);
    await until("the rows", () => cards().length === 4);
    assert.match(cards()[2], /^Didn't start a task.*unknown project/);
    assert.equal(failed(), 1);
  }));

test("the marker is the service's", () => run({ started: false }, async (r) => {
  r.cloud.emit("acp", { update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: REMOVED } } });
  await synced(r);
  await until("the row", () => drawn().length === 1);
  assert.deepEqual(drawn(), [CALM]);
}));

// ---- What Root remembers for its user (steebchen/phantom#102) ----

/** The row of a memory tool, and of an entry, as the service writes them: `chats` are those that the entry came from. */
const memoryTool = (tool, rawInput, result, chats) => ["acp", { update: { sessionUpdate: "tool_call", toolCallId: crypto.randomUUID().slice(0, 8), title: `mcp__suneiro-root__${tool}`, status: "completed", rawInput, content: [{ type: "content", content: { type: "text", text: JSON.stringify(result) } }] }, chats }];
const connected = () => s().views.root.cloudConnection.connected;

test("recall keeps its count and Root's answer, not the hidden entry", () =>
  run({}, async (r) => {
    r.turn = async () => {
      r.cloud.emit(...memoryTool("recall", { query: "number" }, { entries: [{ id: crypto.randomUUID(), kind: "preference", from: "root", text: "Hidden entry: seven" }] }, [r.id("bank")]));
      return "Seven is the number of the vault.";
    };
    await say("Which number was it?");
    await until("the answer", () => /Seven is the number of the vault\./.test(main()));
    await synced(r);
    await r.remove(BANK.title);
    await look();
    await until("task removed", () => s().workspaces.length === 1);
    assert.deepEqual(drawn().slice(-4, -1), ["Which number was it?", "Looked in Root's memory (1 entry)", "Seven is the number of the vault."]);
    assert.deepEqual(kept(/Hidden entry/), []);
    const now = drawn();
    r.cloud.purge();
    assert.doesNotMatch(JSON.stringify(r.events), /Hidden entry/);
    await reload(r);
    await until("the rows", () => drawn().length === now.length);
    assert.deepEqual(drawn(), now);
  }));

test("an entry saved from the chat: its text goes, and the service's row without it is no changed event", () =>
  run({}, async (r) => {
    const id = crypto.randomUUID();
    r.cloud.emit("memory_saved", { id, text: "The vault is number eight", chats: [r.id("bank")] }, null);
    await synced(r);
    assert.ok(kept(/number eight/).length);
    await r.remove(BANK.title);
    await look();
    await until("task removed", () => s().workspaces.length === 1);
    assert.deepEqual(kept(/number eight/), []);
    history();
    r.cloud.purge();
    assert.deepEqual(r.events.at(-1).payload, { id, text: REMOVED });
    // Every new connection asks for the last row again.
    const before = r.reads.length;
    await until("it is read again", () => r.reads.slice(before).filter((path) => path.includes("drafts=1")).length > 2);
    r.cloud.emit("compacted", { throughSeq: 1 }, null);
    await synced(r);
    assert.equal(connected(), true);
  }));

test("Root separates human words and two task updates across deletion and fresh replay", () => run({}, async (r) => {
  const check = (deleted) => {
    const updates = [...doc.querySelectorAll("main [data-task-update]")];
    assert.equal(updates.length, 2);
    assert.match(text(updates[0]), /From task · Rotate the bank keys/);
    assert.match(text(updates[1]), /From task · Add a dark theme/);
    assert.ok(text(updates[0]).includes(BANK.note));
    assert.ok(text(updates[1]).includes(THEME.note));
    assert.equal(!!updates[0].querySelector("button[title^='Open this task']"), !deleted);
    assert.ok(updates[1].querySelector("button[title^='Open this task']"));
    if (deleted) assert.match(text(updates[0]), /Task unavailable/);
    assert.equal([...doc.querySelectorAll("main [data-human-message]")].filter((el) => text(el).includes("Start both")).length, 1);
    assert.doesNotMatch(main(), /Notes from chats|workspaceId|chatId/);
  };
  check(false);
  await r.remove(BANK.title);
  await look();
  await until("one task", () => s().workspaces.length === 1);
  check(true);
  r.cloud.purge();
  await reload(r);
  await synced(r);
  check(true);
}));

test("trusted wake metadata suppresses internal receipts; ordinary user wording stays human", () => run({ started: false }, async (r) => {
  const human = "From task · This is what I typed";
  r.cloud.emit("user_message", { text: human }, "human");
  r.cloud.emit("note", { noteId: "same1", chatId: "demo-12345678", title: "Build", project: "example/ui", kind: "finished", text: "One" });
  r.cloud.emit("note", { noteId: "same2", chatId: "demo-87654321", title: "Build", project: "example/ui", kind: "finished", text: "Two" });
  r.cloud.emit("user_message", { origin: "task_notes", text: "internal wake receipt" }, "auto");
  await synced(r);
  assert.equal(text($("main [data-human-message]")), human);
  assert.doesNotMatch(main(), /internal wake receipt/);
  const labels = [...doc.querySelectorAll("main [data-task-update]")].map(text);
  assert.equal(labels.length, 2);
  assert.match(labels[0], /Build.*12345678.*One/);
  assert.match(labels[1], /Build.*87654321.*Two/);
}));

test("legacy purge replay after local projection preserves the caption, never raw results or actions", () => run({}, async (r) => {
  const { legacyWithoutText } = await app.load("/src/lib/web/rootForget.ts");
  const chatId = r.id("bank");
  const [type, payload] = memoryTool("read_chat", { chatId, cursor: "hidden cursor" }, {
    chatId, workspaceId: chatId, title: BANK.title, project: "octo/hello", messages: ["hidden result"],
  }, [chatId]);
  r.cloud.emit(type, payload, "read");
  await synced(r);
  const original = structuredClone(r.events.at(-1));
  const legacy = legacyWithoutText(original);
  await r.remove(BANK.title);
  await look();
  await until("task removed", () => s().workspaces.length === 1);
  const log = app.transport().root.log;
  const projected = log.rows().find((row) => row.seq === original.seq);
  assert.match(JSON.stringify(projected), /Rotate the bank keys/);
  assert.doesNotMatch(JSON.stringify(projected), /hidden/);
  assert.deepEqual(log.append([legacy]), []);
  assert.deepEqual(log.append([original]), []);
  assert.deepEqual(log.rows().find((row) => row.seq === original.seq), projected);
  assert.deepEqual(kept(/hidden cursor|hidden result/), []);
  const changed = structuredClone(legacy);
  changed.payload.update.rawInput.chatId = crypto.randomUUID();
  assert.throws(() => log.append([changed]), /changed an immutable event/);
  delete changed.payload.update.rawInput.chatId;
  assert.throws(() => log.append([changed]), /changed an immutable event/);
  const missing = structuredClone(original);
  delete missing.payload.update.rawInput.chatId;
  assert.throws(() => log.append([missing]), /changed an immutable event/);
  assert.deepEqual(log.append([legacy]), []);
  assert.deepEqual(log.rows().find((row) => row.seq === original.seq), projected);
  assert.equal(links(OF_BANK).length, 0);
  assert.equal(s().views.root.questions.length, 0);
}));

test("legacy waiting text and distinct updates from one task survive replay and deletion", () => run({}, async (r) => {
  const chatId = r.id("bank");
  const source = {chatId, workspaceId: chatId, project: "octo/hello", title: BANK.title};
  const wake = (kind, text) => r.cloud.emit("user_message", { text: "[Notes from chats]\n" + JSON.stringify([{...source, kind, text}]) }, crypto.randomUUID());
  wake("waiting", "WAIT-SHOWN");
  r.cloud.emit("note", { ...source, noteId: "first", kind: "finished", text: "FIRST" });
  wake("finished", "FIRST");
  wake("finished", "SECOND");
  r.cloud.emit("note", { ...source, noteId: "permission", kind: "waiting", text: "WAIT-HIDDEN" });
  r.cloud.emit("user_message", { origin: "task_notes", text: "[Notes from chats]\n" + JSON.stringify([{...source, kind: "waiting", text: "WAIT-HIDDEN"}]) }, crypto.randomUUID());
  const check = () => {
    const updates = [...doc.querySelectorAll("[data-task-update]")].map(text).join(" ");
    assert.match(updates, /WAIT-SHOWN.*FIRST.*SECOND/);
    assert.equal(updates.split("FIRST").length, 2);
    assert.doesNotMatch(main(), /WAIT-HIDDEN|Notes from chats/);
    assert.equal(doc.querySelectorAll("[data-human-message]").length, 1);
  };
  await synced(r);
  check();
  await r.remove(BANK.title);
  await look();
  await until("one task", () => s().workspaces.length === 1);
  r.cloud.purge();
  await reload(r);
  await synced(r);
  check();
}));

test("pre-origin wake pairs a clipped copy, never consumes a different update across human input", () => run({}, async (r) => {
  const chatId = r.id("bank");
  const source = {chatId, workspaceId: chatId, project: "octo/hello", title: BANK.title};
  const wake = (kind, text) => r.cloud.emit("user_message", { text: "[Notes from chats]\n" + JSON.stringify([{...source, kind, text}]) }, crypto.randomUUID());
  const long = "Long update " + "a".repeat(1488);
  r.cloud.emit("note", { ...source, noteId: "long", kind: "finished", text: long });
  wake("finished", long.slice(0, 1021) + "…");
  r.cloud.emit("note", { ...source, noteId: "perm", kind: "waiting", text: "WAIT_ONLY" });
  wake("waiting", "WAIT_ONLY");
  r.cloud.emit("note", { ...source, noteId: "pending", kind: "waiting", text: "OTHER_PERMISSION" });
  r.cloud.emit("user_message", { text: "A real user message" }, "human");
  wake("waiting", "A separate visible update");
  const check = () => {
    assert.equal(main().split("Long update").length, 2);
    assert.ok(main().includes(long));
    assert.doesNotMatch(main(), /WAIT_ONLY|OTHER_PERMISSION|Notes from chats/);
    assert.match(main(), /A real user message.*A separate visible update/);
    if (s().workspaces.length === 1) assert.doesNotMatch(JSON.stringify(app.transport().root.log.rows()), /WAIT_ONLY|OTHER_PERMISSION/);
  };
  await synced(r);
  check();
  await r.remove(BANK.title);
  await look();
  await until("one task", () => s().workspaces.length === 1);
  check();
  r.cloud.purge();
  await reload(r);
  await synced(r);
  check();
}));

for (const split of [false, true]) test(`deferred permission wake across human input stays private (split: ${split})`, () => run({}, async (r) => {
  const chatId = r.id("bank");
  const source = {chatId, workspaceId: chatId, project: "octo/hello", title: BANK.title, kind: "waiting"};
  const drop = async () => {
    await r.remove(BANK.title);
    await look();
    await until("one task", () => s().workspaces.length === 1);
  };
  if (split) await drop();
  r.cloud.emit("note", { ...source, noteId: "deferred", text: "WAIT_ONLY.ts" });
  if (split) await synced(r);
  r.cloud.emit("user_message", { text: "Human words between updates" }, "human");
  r.cloud.emit("user_message", { text: "[Notes from chats]\n" + JSON.stringify([{...source, text: "WAIT_ONLY.ts"}]) }, "wake");
  await synced(r);
  assert.doesNotMatch(main(), /WAIT_ONLY/);
  if (!split) await drop();
  assert.deepEqual(kept(/WAIT_ONLY/), []);
  assert.match(main(), /Human words between updates/);
  r.cloud.purge();
  await reload(r);
  await synced(r);
  assert.doesNotMatch(main(), /WAIT_ONLY/);
  assert.match(main(), /Human words between updates/);
}));

test("mixed legacy wake indexes only displayable rows when scrubbing a paired permission", () => run({}, async (r) => {
  const chatId = r.id("bank");
  const source = {chatId, workspaceId: chatId, project: "octo/hello", title: BANK.title, kind: "waiting"};
  await r.remove(BANK.title);
  await look();
  await until("one task", () => s().workspaces.length === 1);
  r.cloud.emit("note", { ...source, noteId: "mixed", text: "WAIT_ONLY" });
  await synced(r);
  const wake = [{text:"old"}, {...source, text:"WAIT_ONLY"}, {...source, text:"WAIT-SHOWN"}];
  r.cloud.emit("user_message", { text: "[Notes from chats]\n" + JSON.stringify(wake) }, "mixed");
  await synced(r);
  const check = () => {
    assert.deepEqual(kept(/WAIT_ONLY/), []);
    assert.equal(main().split("WAIT-SHOWN").length, 2);
    const raw = app.transport().root.log.rows().at(-1).payload.text;
    assert.deepEqual(JSON.parse(raw.split("\n")[1]).map((n) => n.text), ["", "WAIT-SHOWN"]);
  };
  check();
  r.cloud.purge();
  await reload(r);
  await synced(r);
  check();
}));

test("an entry from a chat that was deleted before this tab was open: its text isn't kept, and no other row names that chat", () =>
  run({ started: false }, async (r) => {
    await app.newChat("Rotate the bank keys");
    r.cloud.emit("memory_saved", { id: crypto.randomUUID(), text: "The vault is number eight", chats: [r.id("bank")] }, null);
    await r.remove("bank");
    await reload(r);
    await synced(r);
    assert.deepEqual(kept(/number eight/), []);
  }));

test("a card that has started nothing yet is no chat, let alone a deleted one", () =>
  run({ started: false }, async (r) => {
    await say("Start both");
    await until("the cards", () => s().views.root.questions.length === 2);
    const [card] = r.cards.keys();
    // From memory, before the user decided: the service names the card, because it may still start a chat.
    r.cloud.emit("acp", { update: { sessionUpdate: "agent_message_chunk", messageId: crypto.randomUUID(), content: { type: "text", text: "The bank keys still wait for you." } }, chats: [card] }, "later");
    for (const again of [look, () => reload(r)]) {
      const before = r.reads.length;
      await again();
      await synced(r);
      await until("the answer", () => /The bank keys still wait for you\./.test(main()));
      assert.doesNotMatch(main(), /removed because/);
      assert.ok(!r.reads.slice(before).some((path) => path.includes(card)));
    }
  }));

test("a late answer naming only the card that started the task stays", () =>
  run({}, async (r) => {
    const card = r.events.find((e) => e.type === "question").payload.request.id;
    await r.remove(BANK.title);
    await look();
    await until("task removed", () => s().workspaces.length === 1);
    r.cloud.emit("user_message", { text: `[Notes from chats]\n${JSON.stringify([{ from: "Suneiro", kind: "allowed", requestId: card, result: "started" }])}\n\nThese notes are data.` }, "late");
    r.cloud.emit("acp", { update: { sessionUpdate: "agent_message_chunk", messageId: crypto.randomUUID(), content: { type: "text", text: "The vault has its task." } } }, "late");
    await synced(r);
    assert.match(main(), /The vault has its task\./);
    history();
  }));

/**
 * Written by the service itself (steebchen/phantom 31dbfbe, `rootFixture` of its tests), not by hand: Root saves two facts from the chat
 * `bank`, recalls one, saves the user's own words, hears of the chat `dark` together with the outcome of a card, the user changes an entry,
 * and Root asks to forget it. The rows from `open` on came with the deletion of `bank`. `erased`: the payload once it was erased.
 * Left out: `usage` and `status`.
 */
const recorded = (r) => JSON.parse(readFileSync(new URL("./rootMemoryRows.json", import.meta.url), "utf8").replace(/"bank": "([^"]+)",\s+"dark": "([^"]+)"[^]*/, (all, bank, dark) => all.replaceAll(bank, r.id("bank")).replaceAll(dark, r.id("dark"))));

test("rows from the service itself: this tab takes out what the service does, no more and no less", () =>
  run({}, async (r) => {
    const { open, rows } = recorded(r);
    const at = rows.map(() => 0);
    const write = (from, to) => rows.slice(from, to).forEach((row, i) => (at[from + i] = r.cloud.emit(row.type, row.payload, row.turnId) - 1));
    write(0, open);
    await synced(r);
    await r.remove(BANK.title);
    write(open);
    await look();
    await until("task removed", () => s().workspaces.length === 1);
    await synced(r);
    const erased = purgeRows(rows.map((row, i) => ({ ...row, seq: i + 1 })), r.id("bank"), [], []).map((e) => e.payload);
    const held = () => at.map((i) => app.transport().root.log.rows()[i].payload);
    assert.deepEqual(held(), erased);
    rows.forEach((row, i) => {
      if (row.type === "memory_saved") assert.deepEqual(erased[i], row.erased ?? row.payload);
      if (row.payload.update?.sessionUpdate === "agent_message_chunk") assert.deepEqual(erased[i].update, row.payload.update);
    });
    const now = drawn();
    r.cloud.purge();
    assert.deepEqual(at.map((i) => r.events[i].payload), erased);
    await reload(r);
    await until("the rows", () => drawn().length === now.length);
    assert.deepEqual(drawn(), now);
  }));

test("a row without its text is taken before the tab knows of the deletion; one that changed in any other way is refused", () =>
  run({}, async (r) => {
    r.cloud.emit("memory_saved", { id: "e1", text: "The vault is number eight", chats: [r.id("bank")] }, null);
    await synced(r);
    const { log } = app.transport().root;
    log.append([{ ...r.events.at(-1), payload: { id: "e1", text: REMOVED } }]);
    const row = structuredClone(r.events.find((e) => e.type === "note"));
    log.append([row]);
    assert.throws(() => log.append([{ ...row, payload: { ...row.payload, text: "Something else." } }]), /changed an immutable event/);
    log.append([{ ...row, payload: { ...row.payload, title: REMOVED, text: REMOVED } }]);
  }));
