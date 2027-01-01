import assert from "node:assert/strict";
import test from "node:test";
import { webApp } from "./webApp.mjs";

// Web: the Root chat of Suneiro Cloud on the screen of a phone. Its model, how the chat is deleted, what it says when something
// goes wrong. The real store, transport and screens on the in-memory service (fakeRoot.ts).
// Compare elements with ===: printing one in a failed assertion takes minutes.
const app = await webApp({ width: 390, height: 844 });
const { s, act, actions, fake, settle, until, text, $, button, doc, win } = app;
const { fakeRoot, ROOT_MODELS } = await app.load("/src/dev/fakeRoot.ts");
test.after(() => app.stop());
// Without a size the virtual transcript has no rows.
for (const [name, large, small] of [["offsetHeight", 5000, 40], ["offsetWidth", 390, 390]])
  Object.defineProperty(win.HTMLElement.prototype, name, { configurable: true, get() { return /overflow/.test(this.className) ? large : small; } });

const [FLASH, AIR, CODER] = ROOT_MODELS;
/** An entry of the choice says who pays for it. */
const choice = (m) => `${m.name} · included in Suneiro Cloud`;
const GONE = `${FLASH.name} is no longer offered in Suneiro Cloud. Choose another model to go on.`;
let runs = 500;
const click = (el, what = "what to click") => (assert.ok(el, `${what} isn't there`), app.click(el));

/** The app with Root open. `r.think()` ends the answer that waits; without `slow` there is none. */
async function run(options, body) {
  app.clearStorage();
  const { slow = false, before, ...root } = options;
  const p = fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("active"), billing: true });
  const thinking = [];
  const model = { turn: () => (r.slow ? new Promise((go) => thinking.push(go)) : "Hello.") };
  const service = fakeRoot(p, (said, call) => model.turn(said, call), undefined, { atOnce: true, ...root });
  const r = {
    p, slow, model, ...service,
    /** What the app asked Root's part of the service. */
    log: [],
    /** Another try of the network: `r.lose("DELETE", "answer")`. */
    lost: null,
    lose: (method, what) => (r.lost = { method, what }),
    think: (said = "Hello.") => thinking.shift()(said),
    fetch: async (url, init = {}) => {
      const { pathname } = new URL(String(url));
      const method = (init.method ?? "GET").toUpperCase();
      if (!pathname.startsWith("/v1/root")) return service.fetch(url, init);
      if (method !== "GET") r.log.push({ method, path: pathname, key: init.headers["Idempotency-Key"], body: JSON.parse(init.body ?? "null") });
      const cut = r.lost?.method === method ? r.lost.what : null;
      if (cut) r.lost = null;
      if (cut === "request") throw new TypeError("Failed to fetch");
      const answer = await service.fetch(url, init);
      if (cut === "answer") throw new TypeError("Failed to fetch");
      return answer;
    },
    /** Another device of the same account. */
    other: async (method, path, value) => {
      const answer = await service.fetch(`${p.endpoint}/v1/root${path}`, { method, headers: { Authorization: `Bearer ${fake.FAKE_KEY}`, "Idempotency-Key": crypto.randomUUID() }, body: JSON.stringify(value) });
      assert.ok(answer.ok, `${method} ${path}: ${answer.status}`);
      return answer.json();
    },
  };
  await before?.(r);
  try {
    await app.open(p.endpoint, r.fetch);
    await openRoot();
    await body(r);
  } finally {
    await app.close();
  }
}
const openRoot = async () => {
  await until("Root", () => s().sessions.root && s().views.root?.loaded !== undefined);
  await act(async () => actions.openRoot());
  await until("its chat", () => s().views.root?.loaded && s().views.root.cloudConnection?.taskId && composer());
};
const reload = async (r) => {
  await app.close();
  await app.open(r.p.endpoint, r.fetch);
  await openRoot();
};
const main = () => text($("main"));
const composer = () => $("[data-composer]");
const type = (value) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value").set.call(composer(), value);
    composer().dispatchEvent(new win.Event("input", { bubbles: true }));
  });
const press = (el, key) => act(async () => void el.dispatchEvent(new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
const say = async (words) => {
  await type(words);
  await press(composer(), "Enter");
};
const items = (kind) => s().views.root.transcript.items.filter((it) => it.kind === kind);
/** Every message of the user the service has, in order. */
const sent = (r) => r.events.filter((e) => e.type === "user_message").map((e) => e.payload.text);
const writes = (r, method) => r.log.filter((x) => x.method === method);

const picker = () => $("main button[aria-haspopup=menu][aria-label^='Model:']");
const menu = () => $("[role=menu][aria-label=\"Choose Root's model\"]");
const choices = () => [...menu().querySelectorAll("[role=menuitemradio]")];
const checked = () => choices().filter((c) => c.getAttribute("aria-checked") === "true").map(text);
/** What the composer says is Root's model. */
const chosen = () => text($("main [data-root-model]"));
const notice = () => $("main [data-model-gone]");
const pick = async (name) => {
  await click(picker(), "Root's model picker");
  await click(choices().find((c) => text(c) === choice({ name })));
};

// ---- The model ----

test("the picker has the service's models by name, marks the chosen one, and works by keyboard", () =>
  run({}, async (r) => {
    assert.equal(chosen(), FLASH.name);
    await click(picker(), "Root's model picker");
    assert.deepEqual(choices().map(text), ROOT_MODELS.map(choice));
    assert.deepEqual(checked(), [choice(FLASH)]);
    assert.ok(doc.activeElement === choices()[0], "the chosen one has the focus");
    assert.doesNotMatch(text(menu()), /[$€]|free|cheap|fast|best|token/i, "no price, no promise");
    await press(doc.activeElement, "ArrowUp");
    assert.equal(text(doc.activeElement), choice(CODER), "around the end");
    await press(doc.activeElement, "Escape");
    assert.ok(!menu());
    assert.ok(doc.activeElement === picker(), "the focus goes back");
    assert.equal(writes(r, "PATCH").length, 0);

    await click(picker(), "Root's model picker");
    await press(doc.activeElement, "ArrowDown");
    assert.equal(text(doc.activeElement), choice(AIR));
    await click(doc.activeElement);
    await until("changed", () => r.cloud.model === AIR.id && chosen() === AIR.name);
    assert.ok(!menu());
    const [change] = writes(r, "PATCH");
    assert.deepEqual([change.path, change.body], ["/v1/root", { model: AIR.id }]);
    assert.ok(change.key);
    await until("the line", () => items("rootModel").length === 1);
    assert.match(main(), new RegExp(`Model changed to ${AIR.name}\\.`));
    assert.doesNotMatch(main(), /from your next message/, "nothing runs");
    // The same one again changes nothing.
    await pick(AIR.name);
    await settle(20);
    assert.equal(writes(r, "PATCH").length, 1);
    await reload(r);
    assert.equal(chosen(), AIR.name);
    assert.match(main(), new RegExp(`Model changed to ${AIR.name}\\.`));
  }));

test("changed while Root answers: it says from when, the answer goes on, and a reload says the same", () =>
  run({ slow: true }, async (r) => {
    await say("What needs me?");
    await until("it answers", () => s().views.root.state === "running");
    await pick(CODER.name);
    await until("the line", () => /Model changed to Qwen 4 Coder\. It applies from your next message\./.test(main()));
    assert.equal(s().views.root.state, "running");
    await act(async () => r.think("Two tasks wait."));
    await until("the answer", () => /Two tasks wait\./.test(main()) && s().views.root.state === "idle");
    await until("its end", () => items("turnEnd").length === 1);
    await pick(AIR.name);
    await until("the next line", () => items("rootModel").length === 2);
    const lines = () => (main().match(/Model changed to [^.]+(?:\.\d [^.]+)?\.(?: It applies from your next message\.)?/g) ?? []).map((l) => /next message/.test(l));
    assert.deepEqual(lines(), [true, false]);
    await reload(r);
    await until("loaded", () => items("rootModel").length === 2);
    assert.deepEqual(lines(), [true, false]);
  }));

for (const [what, prepare, why] of [
  ["not offered any more", (r) => (r.cloud.models = [FLASH, CODER]), /The model wasn't changed\. .*no longer offered/],
  ["refused", (r) => (r.cloud.refuse.model = { status: 403, code: "execution_not_enabled" }), /The model wasn't changed\. Suneiro Cloud isn't open for your account yet\./],
  ["no service", (r) => (r.cloud.refuse.model = { status: 503, code: "root_unavailable" }), /The model wasn't changed\. Root isn't available right now\. Try again later\./],
  ["a request that is lost", (r) => r.lose("PATCH", "request"), /The model wasn't changed\. Suneiro Cloud can't be reached right now\./],
])
  test(`a change that fails (${what}) goes back to the old model and says why`, () =>
    run({}, async (r) => {
      await click(picker(), "Root's model picker");
      prepare(r);
      await click(choices().find((c) => text(c) === choice(AIR)));
      await until("told", () => s().toast);
      assert.match(s().toast.text, why);
      assert.doesNotMatch(s().toast.text, /raw server words|HTTP|_/);
      assert.equal(chosen(), FLASH.name);
      assert.equal(r.cloud.model, FLASH.id);
      assert.equal(items("rootModel").length, 0);
      if (what !== "not offered any more") return;
      await click(picker(), "Root's model picker");
      assert.deepEqual(choices().map(text), [FLASH, CODER].map(choice), "the list is the new one");
    }));

test("a change whose answer is lost, but that the service has, is no failure", () =>
  run({}, async (r) => {
    r.lose("PATCH", "answer");
    await pick(AIR.name);
    await until("changed", () => chosen() === AIR.name && items("rootModel").length === 1);
    assert.equal(s().toast, null);
    assert.equal(writes(r, "PATCH").length, 1);
  }));

for (const made of [true, false])
  test(`a change without any answer, and what holds can't be read (${made ? "the service made it" : "it never got there"}): nobody says that it wasn't changed`, () => {
    let go;
    let down = false;
    const before = (r) => {
      const { fetch } = r;
      r.fetch = async (url, init) => {
        const method = init?.method ?? "GET";
        if (method === "PATCH") {
          await new Promise((done) => (go = done));
          down = true;
          r.lose("PATCH", made ? "answer" : "request");
        } else if (down && method === "GET" && new URL(String(url)).pathname === "/v1/root") throw new TypeError("Failed to fetch");
        return fetch(url, init);
      };
    };
    return run({ before }, async (r) => {
      await pick(AIR.name);
      await say("Is it you?");
      await until("asked", () => go);
      await act(async () => go());
      await until("told", () => s().toast && $("main [data-send-problem]"));
      assert.equal(s().toast.text, "Suneiro Cloud didn't confirm the change. Check which model Root has, then try again.");
      const problem = text($("main [data-send-problem]"));
      assert.match(problem, /^Not sent\. Suneiro Cloud didn't confirm the new model\. Check which one Root has, then send it again\./);
      assert.doesNotMatch(main() + s().toast.text, /wasn't changed/);
      assert.equal(r.cloud.model, made ? AIR.id : FLASH.id);
      assert.deepEqual([sent(r), writes(r, "PATCH").length], [[], 1], "the message waits for the user, and nothing is asked twice");
      // Once the service answers again, the app shows what holds, and the message goes out when the user says so.
      down = false;
      await click(button("Try again", $("main")));
      await until("sent, and the model is the service's", () => sent(r).length === 1 && chosen() === (made ? AIR.name : FLASH.name));
      assert.deepEqual(sent(r), ["Is it you?"]);
    });
  });

test("changed on another device: this tab shows it", () =>
  run({}, async (r) => {
    await r.other("PATCH", "", { model: AIR.id });
    await until("here too", () => chosen() === AIR.name);
    assert.match(main(), /Model changed to GLM-5\.3 Air\./);
  }));

test("a message right after the choice waits for it, and doesn't go out on the old model", () =>
  run({}, async (r) => {
    // The change fails: the user must not get an answer of a model they had just left.
    let go;
    const { fetch } = r;
    r.fetch = async (url, init) => {
      if (init?.method === "PATCH") await new Promise((done) => (go = done));
      return fetch(url, init);
    };
    await app.close();
    await app.open(r.p.endpoint, r.fetch);
    await openRoot();
    r.cloud.refuse.model = { status: 503, code: "root_unavailable" };
    await pick(AIR.name);
    await say("Is it you?");
    await settle(20);
    assert.deepEqual(sent(r), []);
    await act(async () => go());
    await until("told", () => $("main [data-send-problem]"));
    assert.match(text($("main [data-send-problem]")), /Not sent\. The model wasn't changed\./);
    assert.deepEqual(sent(r), []);
    r.cloud.refuse = {};
    await click(button("Try again", $("main")));
    await until("sent", () => sent(r).length === 1);
  }));

test("a model that is gone: the text stays, the notice has the others, and nothing goes out by itself", () =>
  run({}, async (r) => {
    r.cloud.withdraw(FLASH.id);
    await say("What needs me?");
    await until("told", notice);
    assert.equal(text(notice().querySelector("p")), GONE);
    assert.equal(composer().value, "What needs me?");
    assert.deepEqual(sent(r), []);
    assert.ok(!$("main [data-send-problem]"), "in one place only");
    await until("the line", () => items("rootModel").length === 1);
    assert.match(text($("main [data-root-line]")), new RegExp(`^${FLASH.name.replace(".", "\\.")} is no longer offered in Suneiro Cloud\\.$`));
    // Neither Enter nor the button sends, and nothing is chosen for the user.
    await press(composer(), "Enter");
    await click($("main button[title^='Choose']"));
    await settle(30);
    assert.equal(writes(r, "POST").length, 1);
    assert.equal(r.cloud.model, FLASH.id);
    await type("What needs me today?");
    const offers = [...notice().querySelectorAll("button")];
    assert.deepEqual(offers.map(text), [AIR, CODER].map(choice));
    await click(offers[1]);
    await until("chosen", () => !notice() && chosen() === CODER.name);
    await settle(30);
    assert.equal(composer().value, "What needs me today?");
    assert.deepEqual(sent(r), [], "never by itself");
    await press(composer(), "Enter");
    await until("sent", () => sent(r).length === 1);
    assert.deepEqual(sent(r), ["What needs me today?"]);
    assert.equal(new Set(writes(r, "POST").map((x) => x.key)).size, 2, "another message");
  }));

test("a model that went while the page was closed: the notice is there at once, and the empty chat's ideas send nothing", () =>
  run({ before: (r) => r.cloud.withdraw(FLASH.id) }, async (r) => {
    await until("told", notice);
    // The service's answer has no name for it before the chat does.
    assert.equal(text(notice().querySelector("p")), "This model is no longer offered in Suneiro Cloud. Choose another model to go on.");
    await click(button("What needs me?"));
    await settle(20);
    assert.equal(composer().value, "What needs me?");
    assert.equal(writes(r, "POST").length, 0);
    await click(button(choice(AIR), notice()));
    await until("chosen", () => !notice());
    assert.deepEqual(sent(r), []);
  }));

test("a model that goes while a message waits behind the answer: the message comes back to the text box", () =>
  run({ slow: true }, async (r) => {
    await say("First");
    await until("it answers", () => s().views.root.state === "running");
    await say("Second");
    await type("Third");
    r.cloud.withdraw(FLASH.id, true);
    await until("told", notice);
    assert.match(text(notice()), new RegExp(GONE));
    r.slow = false;
    await act(async () => r.think());
    await until("over", () => items("turnEnd").length === 1);
    await until("back", () => composer().value === "Second\n\nThird");
    assert.equal(s().views.root.queued.length, 0);
    await click(button(choice(AIR), notice()));
    await until("chosen", () => !notice());
    await settle(30);
    assert.deepEqual(sent(r), ["First"]);
  }));

test("nothing to choose from: the app doesn't guess why, a message gets the service's reason", () =>
  run({}, async (r) => {
    // An account that may not run anything gets an empty list, whatever its model is.
    r.cloud.models = [];
    r.cloud.refuse.message = { status: 403, code: "execution_not_enabled" };
    await reload(r);
    await until("read", () => s().rootModels?.models.length === 0);
    assert.ok(!notice() && !picker() && !chosen());
    await say("What needs me?");
    await until("told", () => $("main [data-send-problem]"));
    assert.match(text($("main [data-send-problem]")), /^Not sent\. Suneiro Cloud isn't open for your account yet\./);
    r.cloud.refuse = {};
    await click(button("Try again", $("main")));
    await until("the other reason", () => /no longer offered/.test(text($("main [data-send-problem]")) ?? ""));
    assert.match(text($("main [data-send-problem]")), /^Not sent\. Root's model is no longer offered in Suneiro Cloud\. Try again later\./);
  }));

test("one model: its name, and no menu that offers nothing", () =>
  run({ models: [FLASH] }, async () => {
    assert.equal(chosen(), FLASH.name);
    assert.ok(!picker());
    assert.ok(!$("main button [data-root-model], main button[data-root-model]"));
  }));

test("a service from before the choice: no picker, and everything else works", () =>
  run({ models: null }, async (r) => {
    assert.equal(chosen(), null);
    assert.ok(!picker());
    assert.ok(!notice());
    await say("What needs me?");
    await until("answered", () => /Hello\./.test(main()));
    assert.deepEqual(sent(r), ["What needs me?"]);
  }));

test("a change in the middle of an answer doesn't cut its text in two", async () => {
  const { applyEvents, emptyTranscript } = await app.load("/src/lib/transcript.ts");
  const chunk = (words) => ({ type: "sessionUpdate", sessionId: "root", update: { sessionUpdate: "agent_message_chunk", messageId: "m", content: { type: "text", text: words } } });
  const { items: rows } = applyEvents(emptyTranscript(), [{ type: "userMessage", sessionId: "root", text: "Hi", ts: 1 }, chunk("One "), { type: "rootModel", sessionId: "root", change: "changed", model: AIR }, chunk("sentence.")]);
  assert.deepEqual(rows.map((it) => it.text ?? it.name), ["Hi", "One sentence.", AIR.name]);
});

// ---- Events ----

test("events this app doesn't know break neither the chat nor the count", () =>
  run({}, async (r) => {
    r.cloud.emit("note", { from: "chats", text: "raw" });
    r.cloud.emit("not_yet_known", {});
    await say("What needs me?");
    r.cloud.emit("something_else", { list: [1, 2], status: "failed", message: "raw" });
    await until("answered", () => /Hello\./.test(main()));
    r.cloud.emit("note", { text: "raw" });
    await say("And now?");
    await until("answered again", () => items("assistant").length === 2 || items("turnEnd").length === 2);
    assert.doesNotMatch(main(), /\braw\b/);
    assert.equal(s().views.root.state, "idle");
    assert.equal(s().views.root.cloudConnection.connected, true);
    await reload(r);
    assert.equal(items("user").length, 2);
  }));

test("Root's row says that its last answer asks something, until the user writes again", () =>
  run({}, async (r) => {
    const row = () => text(button("Root") ?? [...doc.querySelectorAll("aside button")].find((b) => /^Root/.test(text(b))));
    r.cloud.asks = true;
    await say("Start a task to fix the login");
    await until("asked", () => /Needs your answer/.test(row()));
    r.cloud.asks = false;
    await say("In hello");
    await until("answered", () => s().views.root.state === "idle" && !s().views.root.outgoing && !s().rootAsks);
    assert.doesNotMatch(row(), /Needs your answer/);
  }));

// ---- What tasks told Root ----

const rows = () => [...doc.querySelectorAll("main [data-root-note]")];
/** Root with one task, "Add a dark theme". `tell` is a note of it as the service writes it. */
const withTask = (options, body) =>
  run(options, async (r) => {
    await until("the repository", () => s().repos.some((x) => !x.unavailable));
    const id = await app.newChat("Add a dark theme");
    await act(async () => actions.openRoot());
    const tell = async (kind, words = "") => {
      const taskId = [...r.p.tasks.keys()].at(-1);
      const before = r.events.filter((e) => e.type === "note").length;
      await act(() => r.notes([{ taskId, kind, text: words }]));
      if (options.noteRows !== false) await until("the row", () => r.events.filter((e) => e.type === "note").length === before + 1 && items("rootNote").length === before + 1);
    };
    await body(r, tell, id);
  });
const limit = (r) => (r.cloud.refuse.message = { status: 429, code: "root_limit_reached", details: { scope: "account" } });
const link = (row) => row.querySelector("button[title^='Open this task']");
/** A text of `n` lines is cut after three. There is no layout here. */
const lines = (el) => 20 * el.textContent.split("\n").length;
Object.defineProperty(win.HTMLElement.prototype, "scrollHeight", { configurable: true, get() { return this.matches("[data-note-text]") ? lines(this) : 0; } });
Object.defineProperty(win.HTMLElement.prototype, "clientHeight", { configurable: true, get() { return this.matches("[data-note-text]") ? (/line-clamp-3/.test(this.className) ? Math.min(60, lines(this)) : lines(this)) : 0; } });

test("each note says which task it is and what happened, and opens the task", () =>
  withTask({}, async (r, tell, id) => {
    limit(r);
    await tell("finished", "The theme is there.");
    await tell("failed", "The build is broken.");
    await tell("waiting", "It wants to run a command");
    await tell("question", "Blue or green?");
    assert.deepEqual(rows().map((row) => text(row.querySelector("p"))), [
      "octo/hello · Add a dark theme finished",
      "octo/hello · Add a dark theme failed",
      "octo/hello · Add a dark theme is waiting for you",
      "octo/hello · Add a dark theme asks:",
    ]);
    assert.deepEqual(rows().map((row) => text(row.querySelector("[data-note-text]"))), ["The theme is there.", "The build is broken.", null, "Blue or green?"]);
    assert.ok(rows().every((row) => text(link(row)) === "octo/hello · Add a dark theme"));
    await click(link(rows()[0]), "the task's link");
    await until("the task", () => s().page === "workspace" && s().selectedWorkspace === id);
  }));

test("a note without a turn is just the row: nothing works, nothing is unread", () =>
  withTask({}, async (r, tell) => {
    limit(r);
    await tell("finished", "Done.");
    const quiet = () => {
      assert.equal(s().views.root.state, "idle");
      assert.equal(s().views.root.unread, false);
      assert.doesNotMatch(text(doc.body), /Working…|Waiting for|Sending…/);
    };
    quiet();
    assert.equal(text($("main [data-cloud-status]")), "");
    assert.doesNotMatch(main(), /One chat above all your projects/, "the chat isn't empty");
    // Also for somebody who is elsewhere. Root's answer to a note is news, as before.
    await act(async () => actions.openHome());
    await tell("failed", "Broken.");
    await settle(30);
    quiet();
    r.cloud.refuse = {};
    await tell("finished", "Done again.");
    await until("unread", () => s().views.root.unread);
  }));

test("what a task writes is text, never Markdown or HTML", () =>
  withTask({}, async (r, tell) => {
    limit(r);
    const words = "**Done**, see [this](https://evil.test)\n<img src=x onerror=alert(1)>\n# Big";
    await tell("finished", words);
    const body = rows()[0].querySelector("[data-note-text]");
    assert.equal(body.textContent, words);
    assert.equal(body.children.length, 0);
    r.cloud.emit("note", { noteId: "html", chatId: "t", project: "<i>p</i>", title: "**t**", kind: "failed", text: "" });
    await until("the other one", () => rows().length === 2);
    assert.equal(text(rows()[1].querySelector("p")), "<i>p</i> · **t** failed");
    assert.ok(!rows()[1].querySelector("i, strong, [data-note-text]"));
  }));

test("a long text shows three lines, and the rest when the user asks", () =>
  withTask({}, async (r, tell) => {
    limit(r);
    await tell("finished", "1\n2\n3");
    await tell("finished", "1\n2\n3\n4\n5\n\n\n");
    const [short, long] = rows();
    assert.ok(!button("Show more", short), "nothing more to show");
    const body = () => long.querySelector("[data-note-text]");
    assert.match(body().className, /line-clamp-3/);
    assert.equal(button("Show more", long).getAttribute("aria-expanded"), "false");
    await click(button("Show more", long));
    assert.doesNotMatch(body().className, /line-clamp/);
    assert.equal(body().textContent, "1\n2\n3\n4\n5");
    assert.equal(button("Show less", long).getAttribute("aria-expanded"), "true");
    await click(button("Show less", long));
    assert.match(body().className, /line-clamp-3/);
    assert.ok(button("Show more", long));
  }));

test("a deleted chat's note has no name, no words and no link", () =>
  withTask({}, async (r, tell, id) => {
    limit(r);
    await tell("question", "Which bank key?");
    const gone = () => {
      assert.equal(text(rows()[0]), "A task that was deleted");
      assert.ok(!rows()[0].querySelector("button"));
      assert.doesNotMatch(main(), /Removed|dark theme|bank key/);
      assert.equal(rows().length, 1);
    };
    await act(() => app.api.deleteCloudChat(id));
    await until("the open chat knows", () => !link(rows()[0]));
    gone();
    // What the page has read before is read again without a request.
    assert.doesNotMatch(JSON.stringify(await app.api.sessionEvents("root")), /bank key/);
    await reload(r);
    await until("the row", () => rows().length === 1);
    gone();
  }));

test("a note that Root answers shows once, and an older cloud's as before", () =>
  withTask({}, async (r, tell) => {
    await tell("finished", "The theme is there.");
    await until("answered", () => /Hello\./.test(main()));
    const once = () => assert.equal(main().split("The theme is there.").length, 2);
    once();
    assert.equal(rows().length, 1);
    assert.doesNotMatch(main(), /Notes from chats|chatId/);
    // Find in chat counts what is there to see.
    await act(async () => void win.dispatchEvent(new win.KeyboardEvent("keydown", { key: "f", metaKey: true })));
    const find = $("[placeholder='Find in chat']");
    await act(async () => {
      Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value").set.call(find, "the theme is");
      find.dispatchEvent(new win.Event("input", { bubbles: true }));
    });
    assert.match(text(find.parentElement), /1\/1/);
    await reload(r);
    await until("the row", () => rows().length === 1);
    once();
  }));

test("an older cloud without the rows: the notes stand in the automatic message, as before", () =>
  withTask({ noteRows: false }, async (r, tell) => {
    await tell("finished", "The **theme** is there.");
    await until("answered", () => /Hello\./.test(main()));
    assert.equal(rows().length, 0);
    assert.match(main(), /Add a dark theme\s?octo\/hello\s?finished\s?The theme is there\./);
  }));

// ---- Deleting the chat ----

const options = () => button("Chat options: Root");
const remove = () => [...doc.querySelectorAll("[role=menuitem]")].find((b) => /^Delete Root chat/.test(text(b)));
const dialog = () => $("[role=alertdialog]");
const ask = async () => {
  await click(options(), "Root's menu");
  await click(remove());
};
const confirmDelete = () => click(button("Delete Root chat", dialog()));

test("deleted after a question: an empty chat with a new id, without a reload, and the next message is its first", () =>
  run({}, async (r) => {
    const old = r.cloud.taskId;
    await say("Rotate the bank keys");
    await until("answered", () => /Hello\./.test(main()));
    await type("Not sent yet");
    await click(options(), "Root's menu");
    assert.deepEqual([...doc.querySelectorAll("[role=menuitem]")].map(text), ["Memory", "Delete Root chat"], "no renaming, no archiving");
    await click(remove());
    assert.equal([...dialog().querySelectorAll("h2, p:not([role])")].map(text).join(" "), "Delete this Root chat? Its messages and open requests are deleted. Your tasks stay.");
    await click(button("Cancel", dialog()));
    assert.equal(writes(r, "DELETE").length, 0);
    await ask();
    await confirmDelete();
    await until("empty", () => !dialog() && s().views.root?.loaded && s().views.root.transcript.items.length === 0);
    const [asked] = writes(r, "DELETE");
    assert.deepEqual([asked.path, asked.body], ["/v1/root", { confirm: old }]);
    assert.ok(asked.key);
    assert.notEqual(r.cloud.taskId, old);
    assert.equal(s().page, "root");
    assert.doesNotMatch(main(), /bank keys|Hello\./);
    assert.match(main(), /One chat above all your projects\./);
    assert.equal(composer().value, "Not sent yet", "what wasn't sent is the user's");
    await until("the new one", () => s().views.root.cloudConnection?.taskId === r.cloud.taskId);
    await press(composer(), "Enter");
    await until("answered", () => /Hello\./.test(main()));
    assert.deepEqual(items("user").map((it) => it.text), ["Not sent yet"]);
    await reload(r);
    assert.deepEqual(items("user").map((it) => it.text), ["Not sent yet"]);
  }));

for (const [what, more] of [["an empty new chat", 0], ["a new chat that is already longer", 3]])
  test(`deleted on another device: this tab follows to ${what}`, () =>
    run({}, async (r) => {
      await say("Rotate the bank keys");
      await until("answered", () => /Hello\./.test(main()));
      // At once: the tab learns of all of it together.
      const { taskId } = r.cloud;
      const deleted = r.other("DELETE", "", { confirm: taskId });
      for (let i = 0; i < more; i++) r.cloud.emit("note", {}), r.cloud.emit("user_message", { text: `New ${i}` }), r.cloud.emit("turn_completed", { stopReason: "end_turn" }), r.cloud.emit("compacted", {});
      await deleted;
      await until("followed", () => s().views.root?.cloudConnection?.taskId === r.cloud.taskId);
      assert.notEqual(taskId, r.cloud.taskId);
      await until("its messages", () => items("user").length === more);
      assert.doesNotMatch(main(), /bank keys/);
      await say("Hi");
      await until("goes on", () => sent(r).at(-1) === "Hi" && items("user").at(-1)?.text === "Hi");
    }));

test("deleted on another device while a message waits for its place in the chat: the message goes with it", () =>
  run({}, async (r) => {
    await say("Hello?");
    await until("answered", () => /Hello\./.test(main()));
    // The service takes it, and the chat is gone before this tab reads another event.
    const { fetch } = r;
    let cut = true;
    await app.close();
    await app.open(r.p.endpoint, async (url, init) => {
      if (cut && String(url).includes("/v1/root/events") && writes(r, "POST").length > 1) await new Promise((go) => setTimeout(go, 200));
      const answer = await fetch(url, init);
      if (init?.method === "POST") r.cloud.remove();
      return answer;
    });
    await openRoot();
    await say("Lost with it");
    await until("the new chat", () => s().views.root?.cloudConnection?.taskId === r.cloud.taskId);
    await until("gone", () => !s().views.root.outgoing);
    assert.doesNotMatch(main(), /Lost with it/);
    assert.equal(composer().value, "");
    cut = false;
  }));

test("deleted on another device: a message that was not sent stays, and goes to the new chat only when the user sends it", () =>
  run({}, async (r) => {
    await say("Hello?");
    await until("answered", () => /Hello\./.test(main()));
    r.cloud.refuse.message = { status: 409, code: "admission_paused" };
    await say("Not sent yet");
    await until("told", () => $("main [data-send-problem]"));
    await type("And a draft");
    await r.other("DELETE", "", { confirm: r.cloud.taskId });
    await until("followed", () => s().views.root?.cloudConnection?.taskId === r.cloud.taskId);
    r.cloud.refuse = {};
    await settle(30);
    assert.match(main(), /Not sent yet/);
    assert.equal(composer().value, "And a draft");
    assert.deepEqual(sent(r), []);
    assert.deepEqual(s().usage.filter((u) => u.sessionId === "root"), [], "the old chat's tokens are not this one's");
    await click(button("Try again", $("main [data-send-problem]")));
    await until("sent", () => sent(r).length === 1 && items("user").length === 1);
    assert.equal(items("user")[0].text, "Not sent yet");
  }));

test("deleted on another device while this one asks: the user is asked anew before the next chat goes", () =>
  run({}, async (r) => {
    await say("Hello?");
    await until("answered", () => /Hello\./.test(main()));
    await ask();
    await r.other("DELETE", "", { confirm: r.cloud.taskId });
    await r.other("POST", "/messages", { prompt: "Written elsewhere" });
    await until("followed", () => items("user")[0]?.text === "Written elsewhere");
    assert.ok(!dialog());
    assert.equal(writes(r, "DELETE").length, 0);
  }));

test("a deleted chat's message in the text box: a reload doesn't put another one there", () =>
  run({}, async (r) => {
    await say("Rotate the bank keys");
    await until("answered", () => /Hello\./.test(main()));
    await press(composer(), "ArrowUp");
    assert.equal(composer().value, "Rotate the bank keys");
    await settle(10);
    await app.close();
    await r.other("DELETE", "", { confirm: r.cloud.taskId });
    await r.other("POST", "/messages", { prompt: "Another device's words" });
    await app.open(r.p.endpoint, r.fetch);
    await openRoot();
    await until("read", () => s().sentDrafts.root?.state !== "reading");
    assert.doesNotMatch(composer().value, /Another device|bank keys/);
  }));

test("an open request goes with the chat, and a click on it in another tab does nothing", () =>
  run({}, async (r) => {
    r.model.turn = async (_, call) => (await call("start_chat", { projectId: fake.FAKE_REPO.id, prompt: "Add a dark theme" }), "Asked.");
    await say("Start a task in hello: add a dark theme");
    await until("the card", () => $("[aria-label='Root needs your OK']"));
    await ask();
    await confirmDelete();
    await until("gone", () => !$("[aria-label='Root needs your OK']") && s().views.root?.transcript.items.length === 0);
    assert.equal(r.p.tasks.size, 0);
  }));

test("while Root works, the menu says to stop it first; stopped, the chat can be deleted", () =>
  run({ slow: true }, async (r) => {
    await say("What needs me?");
    await until("it answers", () => s().views.root.state === "running");
    await click(options(), "Root's menu");
    assert.match(text(remove()), /Root is working\. Stop it first, then delete the chat\./);
    assert.equal(remove().getAttribute("aria-disabled"), "true");
    await click(remove());
    assert.ok(!dialog());
    await click($("main button[title='Stop (Esc)']"));
    await until("stopped", () => s().views.root.state === "idle");
    if (!remove()) await click(options(), "Root's menu");
    await click(remove());
    await confirmDelete();
    await until("empty", () => s().views.root?.transcript.items.length === 0);
    assert.equal(writes(r, "DELETE").length, 1);
  }));

for (const [what, prepare, why] of [
  ["it started on another device", (r) => (r.cloud.refuse.delete = { status: 409, code: "turn_active" }), /Root is working\. Stop it first, then delete the chat\./],
  ["something allowed still runs", (r) => (r.cloud.acting = true), /Root is still doing something you allowed\. Wait until it is done, then delete the chat\./],
  ["the request is lost", (r) => r.lose("DELETE", "request"), /Suneiro Cloud didn't confirm the deletion, so the chat is still here\. Check your connection and try again\./],
  ["the service fails", (r) => (r.cloud.refuse.delete = { status: 500, code: "internal" }), /Suneiro Cloud didn't confirm the deletion, so the chat is still here\./],
])
  test(`not deleted (${what}): the dialog says why, the chat stays, and trying again works`, () =>
    run({}, async (r) => {
      await say("Keep me");
      await until("answered", () => /Hello\./.test(main()));
      prepare(r);
      await ask();
      await confirmDelete();
      await until("told", () => dialog() && text(dialog().querySelector("[role=alert]")));
      assert.match(text(dialog().querySelector("[role=alert]")), why);
      assert.doesNotMatch(text(dialog()), /raw server words|HTTP|_/);
      assert.equal(items("user").length, 1);
      r.cloud.refuse = {};
      r.cloud.acting = false;
      await click(button("Try again", dialog()));
      await until("empty", () => !dialog() && s().views.root?.transcript.items.length === 0);
    }));

test("deleted, but the answer is lost: the new id says that it worked", () =>
  run({}, async (r) => {
    await say("Rotate the bank keys");
    await until("answered", () => /Hello\./.test(main()));
    r.lose("DELETE", "answer");
    await ask();
    await confirmDelete();
    await until("empty", () => !dialog() && s().views.root?.transcript.items.length === 0);
    assert.equal(writes(r, "DELETE").length, 1);
    assert.equal(s().views.root.cloudConnection?.taskId, r.cloud.taskId);
  }));

// ---- Errors ----

for (const [status, code, details, said, action = "Try again"] of [
  [402, "plan_required", {}, /^Not sent\. Suneiro Cloud needs an active plan\./, "See plans"],
  [403, "execution_not_enabled", {}, /^Not sent\. Suneiro Cloud isn't open for your account yet\./],
  [409, "admission_paused", {}, /^Not sent\. Suneiro Cloud isn't taking new messages right now\. Try again later\./],
  [409, "root_busy", {}, /^Not sent\. Root is still working on something\. Try again in a moment\./],
  [429, "root_limit_reached", { scope: "account", limit: 50 }, /^Not sent\. You've reached today's limit for Root\. It starts again at midnight UTC\./],
  [429, "root_limit_reached", { scope: "deployment" }, /^Not sent\. Root has reached today's limit for all of Suneiro Cloud\. It starts again at midnight UTC\./],
  [429, "root_limit_reached", {}, /^Not sent\. Today's limit for Root is reached\. It starts again at midnight UTC\./],
  [507, "root_history_full", {}, /^Not sent\. Root's chat is full\. Delete it to start a new one\./],
  [507, "storage_pressure", {}, /^Not sent\. Suneiro Cloud can't store new messages right now\. Try again later\./],
  [503, "root_unavailable", {}, /^Not sent\. Root isn't available right now\. Try again later\./],
  [400, "invalid_prompt", {}, /^Not sent\. Root can't take this text\. Change it, then send it\./, "Edit"],
])
  test(`${code}${details.scope ? ` (${details.scope})` : ""}: one sentence, and the message is kept`, () =>
    run({}, async (r) => {
      r.cloud.refuse.message = { status, code, details };
      if (code === "plan_required") r.p.accounts.plan = fake.plan("none");
      await say("What needs me?");
      await until("told", () => $("main [data-send-problem]"));
      const problem = text($("main [data-send-problem]"));
      assert.match(problem, said);
      assert.doesNotMatch(main(), /raw server words|HTTP|[a-z]_[a-z]|Phantom|Ploy/);
      assert.ok(button(action, $("main [data-send-problem]")), action);
      assert.equal(sent(r).length, 0);
      if (action !== "Try again") return;
      r.cloud.refuse = {};
      await click(button("Try again", $("main [data-send-problem]")));
      await until("sent", () => sent(r).length === 1);
      assert.equal(new Set(writes(r, "POST").map((x) => x.key)).size, 1);
    }));

test("longer than Root takes: not sent at all", () =>
  run({}, async (r) => {
    await say("ä".repeat(16_385));
    await until("told", () => $("main [data-send-problem]"));
    assert.match(text($("main [data-send-problem]")), /This message is too long\. Shorten it, then send it\./);
    assert.equal(writes(r, "POST").length, 0);
  }));

test("a card's answer that is refused says why in plain words, and the card stays", () =>
  run({}, async (r) => {
    r.model.turn = async (_, call) => (await call("start_chat", { projectId: fake.FAKE_REPO.id, prompt: "Add a dark theme" }), "Asked.");
    await say("Start a task in hello: add a dark theme");
    const card = () => $("[aria-label='Root needs your OK']");
    let first = true;
    await until("the card", () => $("[aria-label='Root needs your OK']"));
    for (const [status, code, said] of [
      [409, "root_busy", "Root is still working on something. Try again in a moment."],
      [403, "execution_not_enabled", "Suneiro Cloud isn't open for your account yet."],
      [403, "forbidden", "Your sign-in isn't allowed to do that."],
      [402, "plan_required", "Suneiro Cloud needs an active plan."],
      [409, "admission_paused", "Suneiro Cloud isn't taking new work right now. Try again later."],
      [429, "root_limit_reached", "You've reached today's limit for Root. It starts again at midnight UTC."],
      [507, "root_history_full", "Root's chat is full. Delete it to start a new one."],
      [507, "storage_pressure", "Suneiro Cloud can't store anything new right now. Try again later."],
      [503, "root_unavailable", "Root isn't available right now. Try again later."],
    ]) {
      await act(async () => app.useStore.setState({ toast: null }));
      r.cloud.refuse.answer = { status, code, details: { scope: "account" } };
      // The pressed button reads "Try again" after the first refusal (suneiro#116).
      await click(button(first ? "Allow" : "Try again", card()));
      first = false;
      // The reason stands on the card itself (suneiro#116), not a second time as a toast.
      await until(code, () => card()?.querySelector("[role=alert]") && text(card().querySelector("[role=alert]")) === said);
      assert.equal(s().toast, null, "no second copy as a toast");
      assert.ok(card());
    }
    r.cloud.refuse = {};
    await click(button("Try again", card()));
    await until("started", () => r.p.tasks.size === 1);
  }));

for (const [code, message] of [
  ["root_turn_timeout", "Root's turn took too long and was stopped."],
  ["root_chat_deleted", "A chat this answer may have used was deleted. Ask again."],
  ["runner_stopped", "A sentence only the service knows."],
])
  test(`a failed answer (${code}) shows the service's sentence, and nothing of tasks`, () =>
    run({}, async (r) => {
      r.cloud.fail = { code, message };
      await say("What needs me?");
      await until("told", () => $("main [role=alert]"));
      assert.equal(text($("main [role=alert]")), message);
      assert.doesNotMatch(main(), /Start a new task|Retry last message|Get help|Reconnect cloud task/);
      assert.ok(!main().includes(r.cloud.taskId) && !main().includes(code));
      assert.equal(s().views.root.state, "idle");
      assert.equal(s().views.root.ended, false);
      await say("Again");
      await until("goes on", () => /Hello\./.test(main()));
      await reload(r);
      assert.equal(doc.querySelectorAll("main [role=alert]").length, 1);
    }));

// ---- What the chat used ----

/** What fakeRoot's every answer uses: new, cached and written tokens. */
const ANSWER = 1200 + 1000 + 80;
/** Root's total, from what the text box shows. `$` is this page's own. */
const used = (page = app) => page.$("main [title^='This chat:']")?.getAttribute("title").split("\n")[0] ?? null;
/** The same to the token: the hint rounds. */
const tokens = (page = app) => page.s().usage.filter((u) => u.sessionId === "root").reduce((sum, u) => sum + u.inputTokens + u.cachedTokens + u.outputTokens, 0);
const asked = async (words) => {
  const before = items("turnEnd").length;
  await say(words);
  await until(`an answer to ${words}`, () => items("turnEnd").length === before + 1);
};
/** The service gives the history in pages of three, and each page has the last two events of the one before it again. */
const overlapping = (r) => {
  const { fetch } = r;
  r.pages = 0;
  r.fetch = async (url, init = {}) => {
    const answer = await fetch(url, init);
    const { pathname, searchParams } = new URL(String(url));
    if (!pathname.endsWith("/events") || String(init.headers?.Accept).includes("event-stream") || !answer.ok) return answer;
    r.pages++;
    if (r.pages === r.breaks) throw new TypeError("Failed to fetch");
    const after = Number(searchParams.get("after"));
    const events = r.events.filter((e) => e.seq > after - 2).slice(0, after ? 5 : 3);
    const lastSeq = events.at(-1)?.seq ?? 0;
    return Response.json({ events, lastSeq, hasMore: lastSeq < r.events.length });
  };
};

test("the tokens of a chat are the same after a reload, and another answer adds only its own", () =>
  run({}, async (r) => {
    assert.equal(used(), null);
    await asked("What needs me?");
    await asked("And now?");
    assert.deepEqual([tokens(), used()], [2 * ANSWER, "This chat: 4.6k tokens"]);
    for (const again of [1, 2]) {
      await reload(r);
      assert.deepEqual([tokens(), used()], [2 * ANSWER, "This chat: 4.6k tokens"], `reload ${again}`);
    }
    await asked("Anything else?");
    assert.deepEqual([tokens(), used()], [3 * ANSWER, "This chat: 6.8k tokens"]);
    // The chat is read again when the user comes back, and when it is opened again.
    await app.look();
    await act(async () => actions.openHome());
    await openRoot();
    await settle(30);
    assert.equal(tokens(), 3 * ANSWER);
    await reload(r);
    assert.equal(tokens(), 3 * ANSWER);
  }));

test("Root is there as soon as the plan that brings it is read, without loading the page again", async () => {
  app.clearStorage();
  const p = fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("none"), billing: true });
  const service = fakeRoot(p, () => "Hello.", undefined, { atOnce: true });
  let paid = false;
  const fetch = async (url, init) => {
    const answer = await service.fetch(url, init);
    if (paid || new URL(String(url)).pathname !== "/v1/capabilities") return answer;
    const caps = await answer.json();
    return Response.json({ ...caps, features: { ...caps.features, root: false } });
  };
  try {
    await app.open(p.endpoint, fetch);
    await settle(30);
    const inSidebar = () => $('aside button[title="Root"]');
    assert.ok(!inSidebar(), "not without a plan");
    paid = true;
    await act(() => actions.readPlan());
    await openRoot();
    assert.match(text($("main")), /What needs me\?/, "its first view");
  } finally {
    await app.close();
  }
});

test("the tokens of a chat count once when a page of its history comes twice, or is lost on the way", () =>
  run({}, async (r) => {
    await asked("What needs me?");
    await asked("And now?");
    overlapping(r);
    await reload(r);
    assert.ok(r.pages > 3, "more than one page");
    assert.equal(tokens(), 2 * ANSWER);
    // The next page loses its fourth one, after an answer's tokens were read.
    Object.assign(r, { pages: 0, breaks: 4 });
    await app.close();
    await app.open(r.p.endpoint, r.fetch);
    await until("lost", () => r.pages >= 4);
    await settle(20);
    await act(() => actions.loadCloudRoot());
    await openRoot();
    assert.equal(tokens(), 2 * ANSWER);
    await asked("Anything else?");
    assert.equal(tokens(), 3 * ANSWER);
  }));

test("a message without a clear answer: after a reload it is there with the chat's tokens, and sent again it adds its own once", () =>
  run({}, async (r) => {
    await asked("What needs me?");
    await asked("And now?");
    // The service has none of it, and can't say so either.
    const { fetch } = r;
    let down = false;
    r.fetch = (url, init = {}) => (down && /\/v1\/(root\/messages|operations\/)/.test(String(url)) ? Promise.reject(new TypeError("Failed to fetch")) : fetch(url, init));
    await app.close();
    await app.open(r.p.endpoint, r.fetch);
    await openRoot();
    down = true;
    await say("Anything else?");
    const problem = () => $("main [data-send-problem]");
    const unclear = async () => {
      await until("told", () => problem());
      assert.match(text(problem()), /^Not confirmed\. /);
      assert.ok(button("Try again", problem()) && button("Edit", problem()), "both, on the web");
      assert.deepEqual([tokens(), used()], [2 * ANSWER, "This chat: 4.6k tokens"]);
    };
    await unclear();
    // As a browser on a reload: what isn't sent is kept.
    await act(async () => void win.dispatchEvent(new win.Event("pagehide")));
    await reload(r);
    await unclear();
    down = false;
    await click(button("Try again", problem()));
    await until("answered", () => items("turnEnd").length === 3);
    assert.deepEqual([sent(r), tokens(), s().views.root.outgoing], [["What needs me?", "And now?", "Anything else?"], 3 * ANSWER, null]);
    await reload(r);
    assert.equal(tokens(), 3 * ANSWER);
  }));

// Always allow is a service setting, not a local approval of future cards.
const allowSetting = (r) => { r.cloud.alwaysAllow = false; };
const allowsMessages = () => s().rootModels?.alwaysAllow?.messages;

test("Always allow: toggling survives a reload, a refused change stays off", () =>
  run({ before: allowSetting }, async (r) => {
    const toggle = async (on) => {
      await click(options());
      const entry = $("[role=menuitemcheckbox]");
      assert.equal(entry?.getAttribute("aria-checked"), String(on));
      await click(entry);
    };
    await toggle(false);
    await until("enabled", allowsMessages);
    await reload(r);
    assert.equal(allowsMessages(), true);
    r.lose("PATCH", "answer");
    await toggle(true);
    await until("disabled", () => allowsMessages() === false);
    r.cloud.refuse.model = { status: 409, code: "root_busy" };
    await toggle(false);
    await until("refusal", () => s().toast);
    assert.match(s().toast.text, /wasn't changed/);
    assert.equal(allowsMessages(), false);
    assert.deepEqual(writes(r, "PATCH").map((x) => x.body), [true, false, true].map((alwaysAllowMessages) => ({ alwaysAllowMessages })));
  }));

test("Always allow: lost write answer and lost read are unknown; refresh without another write", () => {
  let reads = 0;
  return run({ before(r) {
    allowSetting(r);
    const { fetch } = r;
    let changed = false;
    r.fetch = async (url, init) => {
      if (new URL(String(url)).pathname === "/v1/root") {
        if (init?.method === "PATCH") {
          changed = true;
          r.lose("PATCH", "answer");
        } else if (changed && ++reads === 1) throw new TypeError("Lost read");
      }
      return fetch(url, init);
    };
  } }, async (r) => {
    await act(() => actions.setRootAlwaysAllow(true));
    await until("unknown", () => s().toast);
    assert.match(s().toast.text, /didn’t confirm the change/);
    await until("refreshed", () => reads >= 2 && allowsMessages());
    assert.equal(writes(r, "PATCH").length, 1);
  });
});

test("Always allow: an unconfirmed switch-off stops a waiting prompt and hides the stale switch", () => {
  let release;
  let offline = false;
  let attempts = 0;
  let failedReads = 0;
  return run({ before(r) {
    r.cloud.alwaysAllow = true;
    const { fetch } = r;
    r.fetch = async (url, init) => {
      if (new URL(String(url)).pathname === "/v1/root") {
        if (init?.method === "PATCH") {
          attempts++;
          await new Promise((done) => { release = done; });
          offline = true;
          r.lose("PATCH", "request");
        } else if (offline) {
          failedReads++;
          throw new TypeError("Lost read");
        }
      }
      return fetch(url, init);
    };
  } }, async (r) => {
    await click(options());
    assert.match(text($("[role=menuitemcheckbox]")), /resume paused tasks and use plan time/);
    await click($("[role=menuitemcheckbox]"));
    await until("switch pending", () => release);
    await say("Send a message");
    await act(async () => release());
    await until("not sent", () => $("main [data-send-problem]"));
    const problem = () => $("main [data-send-problem]");
    const retry = () => click(button("Try again", problem()));
    assert.match(text(problem()), /refresh the setting/);
    assert.equal(allowsMessages(), undefined);
    assert.equal(r.cloud.alwaysAllow, true);
    const before = failedReads;
    await retry();
    await until("still blocked", () => failedReads > before && problem());
    assert.equal(writes(r, "POST").length, 0);
    offline = false;
    await retry();
    await until("confirmed on", () => allowsMessages() && /Check Always allow/.test(text(problem())));
    assert.equal(writes(r, "POST").length, 0, "refresh alone never sends");
    await retry();
    await until("sent after confirmation", () => writes(r, "POST").length === 1);
    assert.equal(attempts, 1, "never repeat the permission write");
  });
});

const board = () => $('[aria-label="Plan items"]');
const changeField = (field, value) => act(async () => {
  const proto = field.tagName === "INPUT" ? win.HTMLInputElement.prototype : win.HTMLSelectElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value").set.call(field, value);
  field.dispatchEvent(new win.Event(field.tagName === "INPUT" ? "input" : "change", { bubbles: true }));
});

test("Home keeps a plan item’s status and task link on reload without starting another task", () =>
  withTask({}, async (r) => {
    await act(async () => actions.openHome());
    await until("task board", board);
    await click(button("Add plan item", board()));
    await changeField($('[aria-label="Plan item title"]'), "Review contrast");
    await changeField($('[aria-label="Project"]'), s().workspaces[0].repoId);
    const chat = $('[aria-label="Linked task"]');
    await changeField(chat, chat.options[1].value);
    await click(button("Save plan item", board()));
    const status = () => $('[aria-label="Status of Review contrast"]');
    assert.equal(status().value, "Draft");
    for (const stage of ["Open", "In progress", "Done"]) await changeField(status(), stage);
    await reload(r);
    await act(async () => actions.openHome());
    await until("saved status", () => status()?.value === "Done");
    const linked = [...board().querySelectorAll("button")].find((b) => text(b).includes("Add a dark theme"));
    await click(linked);
    assert.equal(s().selectedWorkspace, [...r.p.tasks.keys()][0]);
    assert.equal(r.p.tasks.size, 1);
  }));

test("Home hides another account's plan and never links across repositories", async () => {
  const { boardKey, visibleTasks, laneFor } = await app.load("/src/lib/web/taskBoard.ts");
  const account = { connected: true, subject: "a", endpoint: "https://example.test" };
  assert.notEqual(boardKey(account), boardKey({ ...account, subject: "b" }));
  assert.notEqual(boardKey(account), boardKey({ ...account, endpoint: "https://other.test" }));
  assert.equal(boardKey({ ...account, connected: false }), null);
  const row = { project: "p", lane: "t" };
  assert.equal(visibleTasks([row], [{ id: "p", unavailable: true }]).length, 0);
  assert.equal(laneFor(row, [{ id: "t", repoId: "other" }], (id) => id), undefined);
});

test("Root routes a double click to one exact task question, never a permission", () => {
  const sent = [];
  return withTask({ before(r) {
    const { fetch } = r;
    r.fetch = async (url, init) => {
      if (String(url).endsWith("/answer")) sent.push([new URL(String(url)).pathname, JSON.parse(init.body)]);
      return fetch(url, init);
    };
  } }, async (r, _, workspaceId) => {
    const id = [...r.p.tasks.keys()][0];
    const sessionId = app.sessionOf(workspaceId);
    const requestId = crypto.randomUUID();
    r.p.ask(id, "question", requestId);
    const request = r.p.tasks.get(id).pendingRequests[0];
    request.schema.properties.choice.enum = ["Amber", "Blue"];
    await act(async () => app.transport().emit({ type: "question", sessionId, requestId, schema: request.schema, message: "Choose a color", toolCallId: "tc", autoResolveMs: null }));
    const inbox = () => $('[aria-label="Task questions"]');
    await until("question in Root", () => text(inbox())?.includes("Needs your answer"));
    assert.match(text(inbox()), /Add a dark theme/);
    await click(inbox().querySelector("button"));
    await click([...inbox().querySelectorAll("button")].find((b) => text(b).includes("Amber")));
    const submit = button("Submit", inbox());
    await act(async () => { submit.click(); submit.click(); });
    await until("answered", () => !inbox());
    assert.equal(sent.length, 1);
    assert.equal(sent[0][0], "/v1/tasks/" + id + "/questions/" + requestId + "/answer");
    assert.equal(sent[0][1].expectedVersion, 3);
    assert.equal(sent[0][1].response.content.choice, "Amber");
    assert.equal(s().page, "root");
    await act(async () => app.transport().emit({ type: "permissionRequest", sessionId, requestId: crypto.randomUUID(), options: [], toolCall: { title: "Run tests" } }));
    await until("permission stays in task", () => text(inbox())?.includes("Review in task"));
    assert.ok(!button("Allow", inbox()));
    assert.equal(sent.length, 1);
  });
});

const openBoard = async () => {
  await act(async () => actions.openHome());
  await until("plan items", board);
};
const planItem = async (title, linked = false) => {
  await click(button("Add plan item", board()));
  await changeField($('[aria-label="Plan item title"]'), title);
  if (linked) {
    await changeField($('[aria-label="Project"]'), s().workspaces[0].repoId);
    const task = $('[aria-label="Linked task"]');
    await changeField(task, task.options[1].value);
  }
  await click(button("Save plan item", board()));
};

test("a plan item linked before the first message follows the durable task ID", () =>
  run({}, async (r) => {
    await until("repository", () => s().repos.some((repo) => !repo.unavailable));
    const draft = await app.newChat();
    await openBoard();
    await planItem("Check the draft", true);
    await act(async () => actions.selectWorkspace(draft));
    await app.send("Audit the navigation");
    const [id] = r.p.tasks.keys();
    assert.notEqual(id, draft);
    await reload(r);
    await openBoard();
    const link = [...board().querySelectorAll("button")].find((b) => text(b).includes("Audit the navigation"));
    await click(link);
    assert.equal(s().selectedWorkspace, id);
  }));

test("removing a plan item persists without removing the linked task", () =>
  withTask({}, async (r) => {
    await openBoard();
    await planItem("Review today", true);
    await click(button("Review today", board()));
    await click(button("Remove plan item", board()));
    assert.ok(!button("Review today", board()));
    await reload(r);
    await openBoard();
    assert.ok(!button("Review today", board()));
    assert.equal(r.p.tasks.size, 1);
  }));

test("concurrent answers share identical submissions but reject a different answer", () => {
  const writes = [];
  return withTask({ before(r) {
    const { fetch } = r;
    r.fetch = async (url, init) => {
      if (String(url).endsWith("/answer")) writes.push(JSON.parse(init.body));
      return fetch(url, init);
    };
  } }, async (r, _, workspaceId) => {
    const [id] = r.p.tasks.keys();
    const requestId = crypto.randomUUID();
    r.p.ask(id, "question", requestId);
    const answer = (choice) => app.api.answerQuestion(app.sessionOf(workspaceId), requestId, { action: "accept", content: { choice } });
    await act(async () => {
      const first = answer("Amber");
      const same = answer("Amber");
      await assert.rejects(answer("Blue"), (error) => error.code === "answer_conflict");
      await Promise.all([first, same]);
    });
    assert.deepEqual(writes.map((w) => w.response.content.choice), ["Amber"]);
  });
});



test("Always allow on a message card persists but never approves a new task", () =>
  withTask({ before: allowSetting }, async (r) => {
    const chatId = [...r.p.tasks.keys()][0];
    const card = () => $("[aria-label='Root needs your OK']");
    r.model.turn = async (_, call) => (await call("message_chat", { chatId, text: "Add a test" }), "Asked.");
    await say("What else is needed?");
    await until("message card", card);
    await click(button("Always allow", card()));
    await until("allowed", () => allowsMessages() && !card());
    assert.equal(writes(r, "POST").at(-1).body.response.content.decision, "allow_always");
    await reload(r);
    assert.equal(allowsMessages(), true);
    r.model.turn = async (_, call) => (await call("start_chat", { projectId: fake.FAKE_REPO.id, prompt: "Fix login" }), "Asked.");
    await say("What about login?");
    await until("start card", card);
    assert.ok(!button("Always allow", card()));
    assert.equal(r.p.tasks.size, 1);
  }));


test("a second tab has the same tokens as the first, for what was there and for what comes", () =>
  run({}, async (r) => {
    await asked("What needs me?");
    await asked("And now?");
    const tab = await webApp({ width: 390, height: 844 });
    try {
      await tab.open(r.p.endpoint, r.fetch);
      await tab.until("Root", () => tab.s().sessions.root);
      await tab.act(async () => tab.actions.openRoot());
      await tab.until("its chat", () => tab.s().views.root?.loaded && tab.s().views.root.cloudConnection?.taskId);
      assert.deepEqual([tokens(tab), used(tab)], [2 * ANSWER, "This chat: 4.6k tokens"]);
      await r.other("POST", "/messages", { prompt: "From a phone" });
      for (const page of [app, tab]) {
        await page.until("the third answer", () => page.s().views.root.transcript.items.filter((it) => it.kind === "turnEnd").length === 3);
        await page.settle(20);
        assert.deepEqual([tokens(page), used(page)], [3 * ANSWER, "This chat: 6.8k tokens"]);
      }
    } finally {
      await tab.stop();
      for (const name of ["document", "localStorage", "sessionStorage"]) Object.defineProperty(globalThis, name, { value: win[name], configurable: true, writable: true });
      globalThis.window = win;
    }
  }));

for (const [where, remove] of [
  ["here", async () => (await ask(), await confirmDelete())],
  ["on another device", (r) => r.other("DELETE", "", { confirm: r.cloud.taskId })],
])
  test(`a Root chat deleted ${where} takes its tokens along: the next one starts at zero`, () =>
    run({}, async (r) => {
      await asked("What needs me?");
      await asked("And now?");
      await reload(r);
      const old = r.cloud.taskId;
      assert.equal(tokens(), 2 * ANSWER);
      await remove(r);
      await until("the new chat", () => r.cloud.taskId !== old && s().views.root?.cloudConnection?.taskId === r.cloud.taskId);
      await settle(20);
      assert.deepEqual([tokens(), used()], [0, null]);
      await reload(r);
      assert.deepEqual([tokens(), used()], [0, null]);
      await asked("Hello again");
      assert.equal(tokens(), ANSWER);
      await reload(r);
      assert.equal(tokens(), ANSWER);
    }));

// ---- Root goes away ----

test("Root is switched off while it is open: the entry goes quietly, and the user is on Home", () =>
  run({}, async (r) => {
    await say("What needs me?");
    await until("answered", () => /Hello\./.test(main()));
    r.cloud.off = true;
    await until("gone", () => !s().sessions.root);
    assert.equal(s().page, "home");
    assert.deepEqual([s().views.root, s().toast, s().rootModels], [undefined, null, null]);
    assert.ok(![...doc.querySelectorAll("button")].some((b) => /^Root/.test(text(b))));
    await app.look();
    assert.equal(s().sessions.root, undefined, "and stays away");
  }));

for (const [what, prepare, go] of [
  ["a message", () => type("What needs me?"), () => press(composer(), "Enter")],
  ["a choice of the model", () => click(picker(), "Root's model picker"), () => click(choices()[1])],
  ["deleting the chat", () => ask(), () => confirmDelete()],
  [
    "the answer to a card",
    async (r) => {
      r.model.turn = async (_, call) => (await call("start_chat", { projectId: fake.FAKE_REPO.id, prompt: "Add a dark theme" }), "Asked.");
      await r.other("POST", "/messages", { prompt: "Start a task in hello: add a dark theme" });
      await until("the card", () => $("[aria-label='Root needs your OK']"));
      r.quiet();
    },
    () => click(button("Allow", $("[aria-label='Root needs your OK']"))),
  ],
])
  test(`Root is off, and ${what} finds out: no error, and Home`, () =>
    run({}, async (r) => {
      // The stream is quiet, so only this request can say it.
      const { fetch } = r;
      let quiet = false;
      await app.close();
      await app.open(r.p.endpoint, (url, init) => (quiet && String(url).includes("/v1/root/events") ? new Promise(() => {}) : fetch(url, init)));
      await openRoot();
      r.quiet = () => (quiet = true);
      if (what !== "the answer to a card") r.quiet();
      await settle(30);
      await prepare(r);
      r.cloud.off = true;
      await go();
      await until("gone", () => !s().sessions.root);
      await settle(20);
      assert.deepEqual([s().page, s().toast, s().rootModels], ["home", null, null]);
      assert.ok(!dialog());
    }));

// ---- The card ----

test("the card of a task to start has its model, branch and short commit, and the whole text as plain text", () =>
  run({}, async (r) => {
    const prompt = "Add a **dark** theme\n<b>and</b> nothing else";
    r.model.turn = async (_, call) => (await call("start_chat", { projectId: fake.FAKE_REPO.id, prompt }), "Asked.");
    await say("Start a task in hello: add a dark theme");
    const card = () => $("[aria-label='Root needs your OK']");
    await until("the card", card);
    const about = Object.fromEntries([...card().querySelectorAll("dl > div")].map((row) => [text(row.querySelector("dt")), text(row.querySelector("dd"))]));
    assert.deepEqual(about, { Model: "claude-cheap", Branch: "main", Commit: fake.REVISION.slice(0, 7) });
    assert.equal(card().querySelector("[aria-label=Text]").textContent, prompt);
    // The same name as in the picker, when the service gives it one.
    r.cloud.models = [...r.cloud.models, { id: "claude-cheap", name: "Cheap 1" }];
    await reload(r);
    await until("the card again", card);
    assert.equal(text(card().querySelector("dd")), "Cheap 1");
    // Without them, as every other card: no empty line.
    await click(button("Don't allow", card()));
    await until("answered", () => !card());
    r.model.turn = async (_, call) => (await call("clear_chats", { chatIds: [...r.p.tasks.keys()] }), "Asked.");
    const ws = await app.newChat("Write the readme");
    assert.ok(ws);
    await act(async () => actions.openRoot());
    await say("Clear everything");
    await until("another card", card);
    assert.ok(!card().querySelector("dl"));
    assert.doesNotMatch(text(card()), /delete/i, "this service has said nothing about its archive");
    r.p.archive.days = 30;
    await reload(r);
    await until("the card once more", card);
    assert.match(text(card()), /Cleared tasks go to the archive\. You can restore them there until Suneiro Cloud deletes them for good after 30 days\./);
    assert.doesNotMatch(text(card()), /may not be restorable once/);
  }));

// ---- Deleting another chat: what Root forgets with it ----

const FORGETS = "Root forgets this task too. It may also forget other things you told it, even decisions about other tasks. What you asked it to remember stays if it saved that right away, in your exact words.";
/** The question before the open chat is deleted. */
const askInChat = async () => {
  await click($("main header [aria-haspopup=menu]"), "the chat's menu");
  await click([...doc.querySelectorAll("[role=menuitem]")].find((b) => /^Delete task/.test(text(b))), "Delete task");
};
const said = () => [...dialog().querySelectorAll("p:not([role])")].map(text);

test("the question before a chat is deleted says what Root forgets with it, also to a screen reader", () =>
  run({}, async (r) => {
    await app.newChat("Rotate the bank keys");
    await askInChat();
    assert.deepEqual(said(), [
      "Rotate the bank keys",
      "The task is deleted from Suneiro Cloud for good, with its messages, images and results. It can't be restored.",
      "Work that wasn't pushed is lost. Branches and pull requests on GitHub stay.",
      FORGETS,
    ]);
    // What the dialog is described by is read out when it opens.
    const about = doc.getElementById(dialog().getAttribute("aria-describedby"));
    assert.ok(text(about).endsWith(FORGETS));
    assert.equal(about.querySelectorAll("[aria-hidden]").length, 0);
    await click(button("Cancel", dialog()));

    // Root is switched off meanwhile: its entry goes, and so does the sentence.
    r.cloud.off = true;
    await until("no Root", () => !s().sessions.root);
    await askInChat();
    assert.equal(said().length, 3);
    assert.doesNotMatch(text(dialog()), /Root/);
  }));

test("a draft that was never sent is nothing that Root knows, and Root's own chat has its own question", () =>
  run({}, async () => {
    await app.newChat();
    await askInChat();
    assert.deepEqual(said().slice(1), ["This task was not started. Its unsent text and images are deleted for good and can't be restored."]);
    await click(button("Cancel", dialog()));
    await openRoot();
    await ask();
    assert.deepEqual(said(), ["Its messages and open requests are deleted. Your tasks stay."]);
  }));
