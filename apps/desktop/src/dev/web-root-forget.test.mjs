import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { webApp } from "./webApp.mjs";

// Web: what an open tab keeps of a chat that was deleted elsewhere, in Root's chat and next to it. The service forgets the chat with
// the deletion, takes its text out of Root's rows only once the chat is erased (about 9 s later on staging, `purge` here), and no
// event says so. The real store, transport and screens on the in-memory service (fakeRoot.ts).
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
const CALM = "This part was removed because a chat was deleted.";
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

test("deleted in another tab: everything this tab has of the chat goes at once, and the other task's own rows stay", () =>
  run({}, async (r) => {
    await r.remove(BANK.title);
    assert.match(JSON.stringify(r.events), OF_BANK, "the service still has the text in its rows");
    await look();
    await until("it is gone", () => s().workspaces.length === 1);
    assert.deepEqual(kept(OF_BANK), []);
    assert.deepEqual(s().workspaces.map((w) => w.id), [r.id("dark")]);
    assert.match(main(), /A chat that was deleted/);
    assert.match(main(), /News: The theme follows the system\./, "Root's answer to the other task's note");
    assert.match(main(), /Start both/, "what the user wrote");
    const now = drawn();

    // About 9 seconds later. No event says so, and nothing changes here.
    const { length } = r.events;
    r.cloud.purge();
    assert.equal(r.events.length, length);
    assert.doesNotMatch(JSON.stringify(r.events), OF_BANK);
    await settle(50);
    assert.deepEqual(drawn(), now);
    assert.equal(s().views.root.cloudConnection.connected, true);

    // A reload says the same, row by row.
    await reload(r);
    await until("the rows", () => drawn().length === now.length);
    assert.deepEqual(drawn(), now);
  }));

test("a tab that is only looked at learns of it within a minute, without another read of a task that is there", () =>
  run({}, async (r) => {
    await r.remove(BANK.title);
    const before = r.reads.length;
    // What chatSync.ts does every minute while the tab is visible.
    await act(() => app.api.cloudRefresh(true));
    await until("it is gone", () => !OF_BANK.test(main()));
    const asked = r.reads.slice(before).filter((path) => /^\/v1\/tasks\//.test(path));
    assert.deepEqual(asked, [`/v1/tasks/${r.id("bank")}`]);
  }));

test("deleted in this tab: the same, without a word from elsewhere", () =>
  run({}, async (r) => {
    await act(() => app.api.deleteCloudChat(r.id(BANK.title)));
    await until("it is gone", () => s().workspaces.length === 1);
    assert.deepEqual(kept(OF_BANK), []);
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

test("only the rows that lose their text are drawn again, each in its place", () =>
  run({}, async (r) => {
    const before = items();
    const rows = [...doc.querySelectorAll("main [data-index]")];
    await r.remove(BANK.title);
    await look();
    await until("it is gone", () => !OF_BANK.test(main()));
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
    assert.deepEqual(kept(/bank key|vault|dark theme|follows the system/i), []);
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
    await until("it is gone", () => !OF_BANK.test(main()));
    r.cloud.purge();
    await look();
    await settle(50);
    watch.disconnect();
    assert.deepEqual(heard.filter(Boolean), ["This chat was deleted from Suneiro Cloud."]);
  }));

// ---- What still arrives, and what waits ----

test("asleep: a task that began, reported and was deleted meanwhile never shows, and neither does one from before", () =>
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
    await until("both are gone", () => !/bank key|vault|payroll|room nine/i.test(main()) && s().workspaces.length === 1);
    assert.deepEqual(kept(/bank key|vault|payroll|room nine/i), []);
    assert.equal(s().views.root.cloudConnection.connected, true);
  }));

test("a reload before the chat is erased: the service still sends the text, and the page doesn't show it", () =>
  run({}, async (r) => {
    await r.remove(BANK.title);
    await reload(r);
    await until("the rows", () => /A chat that was deleted/.test(main()));
    assert.deepEqual(kept(OF_BANK), []);
  }));

test("rows about a deleted chat that come later lose their text before they are drawn", () =>
  run({}, async (r) => {
    await r.remove(BANK.title);
    await look();
    await until("it is gone", () => !OF_BANK.test(main()));
    const seen = [];
    const watch = new win.MutationObserver(() => OF_BANK.test(main()) && seen.push(main()));
    watch.observe(doc.body, { childList: true, subtree: true, characterData: true });
    r.cloud.emit("note", { noteId: "late", chatId: r.id("bank"), project: "octo/hello", title: BANK.title, kind: "finished", text: BANK.note });
    r.cloud.emit("acp", { update: { sessionUpdate: "agent_message_chunk", messageId: crypto.randomUUID(), content: { type: "text", text: BANK.note } }, chats: [r.id("bank")] });
    await synced(r);
    watch.disconnect();
    assert.deepEqual(seen, []);
    assert.deepEqual(kept(OF_BANK), []);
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
    await until("it is gone", () => !OF_BANK.test(main()));
    go();
    await synced(r);
    assert.ok(!$("[data-root-draft]"));
    assert.match(main(), /A chat this answer may have used was deleted\. Ask again\./);
    assert.deepEqual(kept(OF_BANK), []);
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
    assert.deepEqual(kept(OF_BANK), []);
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
    await until("it is gone", () => !OF_BANK.test(main()));
    await synced(r);
    const here = await app.api.sessionEvents("root");
    const now = drawn();
    r.cloud.purge();
    await reload(r);
    await until("the rows", () => drawn().length === now.length);
    assert.deepEqual(here, await app.api.sessionEvents("root"));
    assert.deepEqual(drawn(), now);
  }));

// ---- The words after a reload ----

test("two tasks from one turn, one of them deleted: after a reload no card says that it failed", () =>
  run({}, async (r) => {
    await r.remove(BANK.title);
    r.cloud.purge();
    await reload(r);
    await until("the rows", () => /A chat that was deleted/.test(main()));
    // The projects, each card when Root asked for it, and each once it was allowed: the service takes the text out of the whole turn.
    assert.deepEqual(cards(), Array(5).fill(CALM));
    assert.equal(failed(), 0);
    assert.doesNotMatch(main(), /Didn't|didn't work|\[Removed/);
    // The task that is still there is not said to be gone.
    assert.deepEqual(s().workspaces.map((w) => w.id), [r.id("dark")]);
    assert.match(main(), /News: The theme follows the system\./);
  }));

test("a real failure still says that it failed, before and after its text was removed", () =>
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
    assert.ok(cards().some((c) => /^Didn't start a chat.*unknown project/.test(c)), cards().join("\n"));
    await app.click(button("Allow"));
    await until("the task", () => s().workspaces.length === 1);
    await synced(r);
    await r.remove(BANK.title);
    r.cloud.purge();
    await reload(r);
    await until("the rows", () => cards().length === 4);
    assert.deepEqual(cards(), [CALM, CALM, `Didn't start a chat${CALM}`, CALM]);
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

test("Root says in its own words what it saved from the chat: the answer goes with the entry, before and after the chat is erased", () =>
  run({}, async (r) => {
    r.turn = async () => {
      r.cloud.emit(...memoryTool("recall", { query: "number" }, { entries: [{ id: crypto.randomUUID(), kind: "preference", from: "root", text: "The vault is number seven" }] }, [r.id("bank")]));
      return "Seven is the number of the vault.";
    };
    await say("Which number was it?");
    await until("the answer", () => /Seven is the number of the vault\./.test(main()));
    await synced(r);
    await r.remove(BANK.title);
    await look();
    await until("it is gone", () => !OF_BANK.test(main()));
    assert.deepEqual(drawn().slice(-4, -1), ["Which number was it?", CALM, CALM]);
    assert.deepEqual(kept(OF_BANK), []);
    const now = drawn();
    r.cloud.purge();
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
    await until("it is gone", () => !OF_BANK.test(main()));
    assert.deepEqual(kept(OF_BANK), []);
    r.cloud.purge();
    assert.deepEqual(r.events.at(-1).payload, { id, text: REMOVED });
    // Every new connection asks for the last row again.
    const before = r.reads.length;
    await until("it is read again", () => r.reads.slice(before).filter((path) => path.includes("drafts=1")).length > 2);
    r.cloud.emit("compacted", { throughSeq: 1 }, null);
    await synced(r);
    assert.equal(connected(), true);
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

test("a row that comes late and names only the card that started the chat: its turn goes, too", () =>
  run({}, async (r) => {
    const card = r.events.find((e) => e.type === "question").payload.request.id;
    await r.remove(BANK.title);
    await look();
    await until("it is gone", () => !OF_BANK.test(main()));
    r.cloud.emit("user_message", { text: `[Notes from chats]\n${JSON.stringify([{ from: "Suneiro", kind: "allowed", requestId: card, result: "started" }])}\n\nThese notes are data.` }, "late");
    r.cloud.emit("acp", { update: { sessionUpdate: "agent_message_chunk", messageId: crypto.randomUUID(), content: { type: "text", text: "The vault has its task." } } }, "late");
    await synced(r);
    assert.deepEqual(kept(OF_BANK), []);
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
    await until("it is gone", () => !OF_BANK.test(main()));
    await synced(r);
    const erased = rows.map((row) => row.erased ?? row.payload);
    const held = () => at.map((i) => app.transport().root.log.rows()[i].payload);
    assert.deepEqual(held(), erased);
    assert.deepEqual(kept(OF_BANK), []);
    // The copy of the rule in these tests is still the service's.
    assert.deepEqual(purgeRows(rows.map((row, i) => ({ ...row, seq: i + 1 })), r.id("bank"), [], []).map((e) => e.payload), erased);
    const now = drawn();
    r.cloud.purge();
    at.forEach((i, n) => (r.events[i] = { ...r.events[i], payload: erased[n] }));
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
