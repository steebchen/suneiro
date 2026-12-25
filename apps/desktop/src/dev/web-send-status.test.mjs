import assert from "node:assert/strict";
import test from "node:test";
import { webApp } from "./webApp.mjs";

// Web: a sent message is in the chat at once and stays there until the cloud has it, and the chat says what is
// happening until the agent answers. The real store, transport and screens on the in-memory Phantom; the test
// decides when an answer comes.
const app = await webApp({ width: 390, height: 844 });
const { s, act, actions, fake, settle, until, text, $, button, click, doc, win } = app;
test.after(() => app.stop());
// Without a size the virtual transcript has no rows.
for (const [name, large, small] of [["offsetHeight", 5000, 40], ["offsetWidth", 390, 390]])
  Object.defineProperty(win.HTMLElement.prototype, name, { configurable: true, get() { return /overflow/.test(this.className) ? large : small; } });

/** The chat as the browser would lay it out: how tall its messages are, and the room they have. The rest has no size here. */
const room = { content: 1000, visible: 600, resized: new Set() };
for (const [name, value] of [["scrollHeight", () => room.content], ["clientHeight", () => room.visible]])
  Object.defineProperty(win.HTMLElement.prototype, name, { configurable: true, get() { return /overflow-x-hidden overflow-y-auto/.test(this.className) ? value() : 0; } });
globalThis.ResizeObserver = class {
  constructor(tell) { this.tell = () => tell([]); }
  observe() { room.resized.add(this.tell); }
  disconnect() { room.resized.delete(this.tell); }
};
let runs = 900;
const POSTS = /^\/v1\/(tasks(\/[^/]+\/messages)?|root\/messages)$/;
/** One Phantom behind a line that the test holds, cuts and opens. The event stream stays open, as the real one. */
const cloud = (options = {}, over = (p) => p.fetch) => {
  const p = fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("active"), launch: () => "waits", repliesWait: true, billing: true, ...options });
  const answer = over(p);
  const line = {
    /** "request": it doesn't reach the cloud yet; "answer": the cloud has it, and the answer is on its way. */
    hold: null,
    down: false,
    waiting: [],
    /** What `GET …/events` leaves out for now, by its number. */
    until: Infinity,
    eventsDown: false,
    fetch: (url, init) => p.net(url, init),
    release() {
      line.hold = null;
      for (const go of line.waiting.splice(0)) go();
    },
  };
  const wait = () => new Promise((go) => line.waiting.push(go));
  const stream = (url, init) => {
    const task = p.tasks.get(new URL(url).pathname.split("/")[3]);
    let sent = Number(new URL(url).searchParams.get("after"));
    let timer;
    return new Response(
      new ReadableStream({
        start(c) {
          const stop = () => (clearInterval(timer), c.error(new TypeError("Failed to fetch")));
          timer = setInterval(() => {
            if (line.down) return stop();
            const fresh = task.events.filter((e) => e.seq > sent && e.seq <= line.until);
            for (const e of fresh) c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(e)}\n\n`));
            sent = fresh.at(-1)?.seq ?? sent;
          }, 2);
          init.signal.addEventListener("abort", stop);
        },
      }),
      { headers: { "Content-Type": "text/event-stream" } },
    );
  };
  p.line = line;
  p.net = async (url, init) => {
    const path = new URL(String(url)).pathname;
    const send = init?.method === "POST" && POSTS.test(path);
    if (send && line.hold === "request") await wait();
    if (line.down) throw new TypeError("Failed to fetch");
    if (/^\/v1\/tasks\/[^/]+\/events$/.test(path)) {
      if (line.eventsDown) throw new TypeError("Failed to fetch");
      if (String(init?.headers?.Accept).includes("event-stream")) return stream(url, init);
      const response = await answer(url, init);
      const page = await response.json();
      if (!response.ok || line.until === Infinity) return Response.json(page, { status: response.status });
      const events = page.events.filter((e) => e.seq <= line.until);
      return Response.json({ events, lastSeq: events.at(-1)?.seq ?? Number(new URL(url).searchParams.get("after")), hasMore: false });
    }
    const response = await answer(url, init);
    if (send && line.hold === "answer") await wait();
    return response;
  };
  return p;
};
const run = async (options, body, over) => {
  app.clearStorage();
  const p = cloud(options, over);
  try {
    await app.open(p.endpoint, p.line.fetch);
    await body(p);
  } finally {
    p.line.release();
    await app.close();
  }
};
const reload = async (p) => {
  await act(async () => void win.dispatchEvent(new win.Event("pagehide")));
  await app.close();
  // The page is gone, and with it what it was still waiting for.
  p.line.waiting.splice(0);
  p.line.hold = null;
  await app.open(p.endpoint, p.line.fetch);
  await until("a chat", () => s().selectedWorkspace && $("[data-composer]"));
};

const chat = () => $("main section") ?? $("main");
const main = () => text($("main"));
const composer = () => $("[data-composer]");
const type = (value) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value").set.call(composer(), value);
    composer().dispatchEvent(new win.Event("input", { bubbles: true }));
  });
const enter = () => act(async () => void composer().dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
const say = async (words) => {
  await type(words);
  await enter();
};
/** How often the chat shows this message (the sidebar has the task's title). */
const shown = (words) => [...doc.querySelectorAll("main .whitespace-pre-wrap")].filter((el) => el.textContent === words).length;
/** The line below the last message, without the counter beside it. */
const status = () => {
  const line = $("main [data-cloud-status]")?.cloneNode(true);
  for (const el of line?.querySelectorAll("[aria-hidden]") ?? []) el.remove();
  return text(line ?? null) || null;
};
const problem = () => text($("main [data-send-problem]"));
const posts = (p) => p.requests.filter((r) => r.method === "POST" && POSTS.test(r.path));
const keys = (p) => new Set(posts(p).map((r) => r.headers["idempotency-key"]));
const last = (p) => [...p.tasks.keys()].at(-1);
const view = () => s().views[app.sessionOf(s().selectedWorkspace)];
/** Every number of copies that was ever on the screen from now on. */
const copies = (words) => {
  const seen = [shown(words)];
  const look = () => seen.push(shown(words));
  const observer = new win.MutationObserver(look);
  observer.observe($("main"), { childList: true, subtree: true, characterData: true });
  return () => (observer.disconnect(), look(), [...new Set(seen)]);
};
/** The first task ran a turn and is idle. */
const ran = async (p, words = "Blueprint", options) => {
  await app.newChat();
  await say(words);
  await until("accepted", () => p.tasks.size && status() !== "Sending…");
  const id = last(p);
  p.emit(id, "session", { sessionId: "acp", runtimeCapabilities: { images: true, ...options } });
  p.emit(id, "status", { status: "running" });
  p.say(id, "Done.");
  p.emit(id, "turn_completed", { stopReason: "end_turn" });
  p.emit(id, "status", { status: "idle" });
  await until("idle", () => view().state === "idle" && /Done\./.test(main()));
  return id;
};

const START = "Starting the cloud workspace… This usually takes about a minute.";

// ---- 1. The message shows at once ----

test("a new task's message is there before the request is answered, and exactly once afterwards", () =>
  run({}, async (p) => {
    await app.newChat();
    p.line.hold = "request";
    await say("Greet by name");
    await until("asked", () => p.line.waiting.length);
    assert.equal(shown("Greet by name"), 1);
    assert.equal(p.tasks.size, 0);
    assert.equal(composer().value, "");
    assert.equal(status(), "Sending…");
    assert.match(text($("main [data-outgoing]")), /being sent/i, "said to a screen reader at the message");
    const seen = copies("Greet by name");
    p.line.release();
    await until("queued", () => status() === "Waiting to start…");
    assert.ok(!$("main [data-outgoing]"));
    await settle(30);
    assert.deepEqual(seen(), [1], "never two, never none");
  }));

test("a new task that the list shows first: the message goes there, once", () =>
  run({}, async (p) => {
    await app.newChat();
    p.line.hold = "answer";
    await say("Greet by name");
    await until("the cloud has it", () => p.tasks.size && p.line.waiting.length);
    await type("And in French");
    const seen = copies("Greet by name");
    // Coming back to the tab reads the list.
    await app.look();
    assert.equal(shown("Greet by name"), 1);
    p.line.release();
    await until("queued", () => status() === "Waiting to start…");
    await settle(30);
    assert.deepEqual(seen(), [1]);
    assert.equal(s().workspaces.length, 1);
    assert.equal(composer().value, "And in French", "what was typed meanwhile stays");
    assert.equal(posts(p).length, 1);
  }));

test("a follow-up is there at once, and its event takes its place, also when that comes before the answer", () =>
  run({}, async (p) => {
    const id = await ran(p);
    for (const [words, hold] of [["And in French", "request"], ["And in Dutch", "answer"]]) {
      p.line.hold = hold;
      await say(words);
      await until("asked", () => p.line.waiting.length);
      if (hold === "request") assert.equal(status(), "Sending…");
      assert.equal(shown(words), 1);
      const seen = copies(words);
      if (hold === "answer") await until("streamed", () => view().transcript.items.some((it) => it.text === words));
      p.line.release();
      await settle(30);
      assert.deepEqual(seen(), [1], words);
      p.emit(id, "status", { status: "running" });
      await until("running", () => status() === "Waiting for the model…");
      p.say(id, "Oui.");
      p.emit(id, "turn_completed", { stopReason: "end_turn" });
      p.emit(id, "status", { status: "idle" });
      await until("idle", () => view().state === "idle" && status() === null);
    }
  }));

test("the same words twice are two messages; Enter twice, and a double click, are one", () =>
  run({}, async (p) => {
    const id = await ran(p, "Go on");
    await type("Go on");
    await act(async () => {
      const send = composer().parentElement.querySelector('button[title="Send (Enter)"]');
      send.click();
      send.click();
      composer().dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await until("both", () => shown("Go on") === 2 && !$("main [data-outgoing]"));
    p.emit(id, "status", { status: "running" });
    await settle(30);
    assert.equal(shown("Go on"), 2);
    assert.equal(posts(p).length, 2);
  }));

test("a message with an image, in a new task and as a follow-up", () =>
  run({}, async (p) => {
    const image = async () => {
      const path = await app.api.saveAttachment("image/png", "iVBORw0KGgo=");
      await act(async () => actions.setAttachments(app.sessionOf(s().selectedWorkspace), [path]));
    };
    await app.newChat();
    await until("images", () => view().capabilities?.images);
    for (const words of ["Look at this", "And at this"]) {
      p.line.hold = "request";
      await image();
      await say(words);
      await until("asked", () => p.line.waiting.length);
      assert.equal(doc.querySelectorAll('main [data-outgoing] [title="Open image"]').length, 1, words);
      p.line.release();
      await until("sent", () => !$("main [data-outgoing]"));
      assert.equal(shown(words), 1);
      const id = last(p);
      p.emit(id, "session", { sessionId: "acp", runtimeCapabilities: { images: true } });
      p.emit(id, "turn_completed", { stopReason: "end_turn" });
      p.emit(id, "status", { status: "idle" });
      await until("idle", () => view().state === "idle" && view().capabilities?.images);
    }
    // Refused, it keeps its image, and Edit moves both back.
    p.capacity.refuse = { status: 429, code: "concurrency_limit", message: "internal", details: {} };
    await image();
    await say("Third");
    await until("refused", problem);
    assert.equal(doc.querySelectorAll('main [data-outgoing] [title="Open image"]').length, 1);
    await click(button("Edit", chat()));
    assert.equal(composer().value, "Third");
    assert.equal(s().attachments[app.sessionOf(s().selectedWorkspace)].length, 1);
    assert.equal(shown("Third"), 0);
  }));

test("Root: at once, once, and with a status", async () => {
  const { fakeRoot } = await app.load("/src/dev/fakeRoot.ts");
  let think;
  await run(
    {},
    async (p) => {
      await until("Root", () => s().sessions.root);
      await act(async () => actions.openRoot());
      await until("the chat", () => composer() && s().views.root?.loaded);
      p.line.hold = "request";
      await say("What runs?");
      await until("asked", () => p.line.waiting.length);
      assert.equal(shown("What runs?"), 1);
      assert.equal(status(), "Sending…");
      const seen = copies("What runs?");
      p.line.release();
      await until("thinking", () => think);
      await until("told", () => status() === "Waiting for the model…");
      think("Nothing.");
      await until("answered", () => /Nothing\./.test(main()) && status() === null);
      assert.deepEqual(seen(), [1]);
    },
    (p) => fakeRoot(p, () => new Promise((r) => (think = r))).fetch,
  );
});

// ---- 2. Nothing is sent twice ----

test("refused: it stays in the chat with the reason; Try again sends it once under the same key", () =>
  run({}, async (p) => {
    p.capacity.refuse = { status: 429, code: "concurrency_limit", message: "internal words", details: {} };
    await app.newChat();
    await say("Greet by name");
    await until("refused", problem);
    assert.match(problem(), /^Not sent\. You already run as many cloud tasks as you can at once\./);
    assert.doesNotMatch(main(), /internal words|concurrency_limit|HTTP/);
    assert.equal(shown("Greet by name"), 1);
    assert.equal(composer().value, "", "never in both places");
    assert.equal(status(), null);
    // Once more refused, with a double click.
    const again = () => button("Try again", chat());
    await act(async () => (again().click(), again()?.click()));
    await until("refused again", () => problem() && posts(p).length === 2);
    p.capacity.refuse = undefined;
    await act(async () => (again().click(), again()?.click()));
    await until("accepted", () => status() === "Waiting to start…");
    assert.equal(p.tasks.size, 1);
    assert.equal(shown("Greet by name"), 1);
    assert.equal(posts(p).length, 3);
    assert.equal(keys(p).size, 1);
  }));

test("refused, then Edit: the text goes back to the text box and is a new message", () =>
  run({}, async (p) => {
    p.capacity.refuse = { status: 429, code: "concurrency_limit", message: "internal", details: {} };
    await app.newChat();
    await say("Greet by name");
    await until("refused", problem);
    await type("Typed since");
    await click(button("Edit", chat()));
    assert.equal(composer().value, "Greet by name\n\nTyped since");
    assert.equal(shown("Greet by name"), 0);
    assert.equal(problem(), null);
    p.capacity.refuse = undefined;
    await say("Greet by first name");
    await until("accepted", () => status() === "Waiting to start…");
    assert.equal(p.tasks.size, 1);
    assert.equal(keys(p).size, 2);
  }));

for (const first of [true, false])
  for (const lose of ["answer", "request"])
    test(`${first ? "a new task" : "a follow-up"}, no clear answer, the cloud ${lose === "answer" ? "has" : "doesn't have"} it: asked by its key, one message after Try again`, () =>
      run({}, async (p) => {
        if (first) await app.newChat();
        else await ran(p);
        const before = posts(p).length;
        Object.assign(p.network, { lose, noLookup: true });
        const seen = copies("Greet by name");
        await say("Greet by name");
        if (!first && lose === "answer") {
          // Its event says more than any lookup: it is in the chat, and there is nothing to try again.
          const id = last(p);
          await until("asked in vain", () => view().outgoing?.state === "unsure" && shown("Greet by name") === 1);
          await settle(20);
          assert.equal(problem(), null);
          assert.deepEqual(seen(), [0, 1]);
          await say("Next");
          p.network.noLookup = false;
          p.emit(id, "status", { status: "running" });
          p.say(id, "Hello");
          p.emit(id, "turn_completed", { stopReason: "end_turn" });
          p.emit(id, "status", { status: "idle" });
          await until("the next one goes on", () => posts(p).at(-1).body.prompt === "Next" && shown("Next") === 1);
          assert.equal(posts(p).length, before + 2);
          return;
        }
        await until("unsure", problem);
        assert.match(problem(), /Suneiro Cloud can't say right now whether it has this message\./);
        assert.ok(p.requests.some((r) => r.path.startsWith("/v1/operations/")));
        assert.equal(composer().value, "");
        p.network.noLookup = false;
        await click(button("Try again", chat()));
        await until("accepted", () => /^(Waiting to start|Sending)…$/.test(status()) && !$("main [data-outgoing]"));
        await settle(30);
        assert.equal(shown("Greet by name"), 1);
        assert.deepEqual(seen().filter((n) => n > 1), []);
        assert.equal(s().workspaces.length, 1);
        assert.equal([...p.tasks.values()].flatMap((t) => t.events.filter((e) => e.type === "user_message" && e.payload.text === "Greet by name")).length, 1);
        assert.equal(posts(p).length, before + 1, "the cloud got it once");
      }));

test("while the cloud is asked by the key, the chat says so", () =>
  run({}, async (p) => {
    await app.newChat();
    p.network.lose = "answer";
    let answer;
    const net = p.net;
    p.net = async (url, init) => {
      if (String(url).includes("/v1/operations/")) await new Promise((r) => (answer = r));
      return net(url, init);
    };
    await say("Greet by name");
    await until("asked", () => answer);
    assert.equal(status(), "No clear answer. Checking whether Suneiro Cloud has your message…");
    assert.equal(shown("Greet by name"), 1);
    answer();
    await until("found", () => status() === "Waiting to start…");
    assert.equal(shown("Greet by name"), 1);
    assert.equal(posts(p).length, 1);
  }));

test("a retry in two tabs is one message", () =>
  run({}, async (p) => {
    p.capacity.refuse = { status: 429, code: "concurrency_limit", message: "internal", details: {} };
    await app.newChat();
    await say("Greet by name");
    await until("refused", problem);
    await act(async () => void win.dispatchEvent(new win.Event("pagehide")));
    // The browser copies the tab, with all it keeps.
    const copy = [...Array(sessionStorage.length)].map((_, i) => [sessionStorage.key(i), sessionStorage.getItem(sessionStorage.key(i))]);
    p.capacity.refuse = undefined;
    await click(button("Try again", chat()));
    await until("accepted", () => p.tasks.size === 1 && status() === "Waiting to start…");
    await app.close();
    sessionStorage.clear();
    for (const [key, value] of copy) sessionStorage.setItem(key, value);
    await app.open(p.endpoint, p.line.fetch);
    await until("there", () => s().selectedWorkspace && shown("Greet by name") === 1);
    if (button("Try again", chat())) await click(button("Try again", chat()));
    await until("settled", () => !$("main [data-outgoing]") && status() === "Waiting to start…");
    assert.equal(p.tasks.size, 1);
    assert.equal(keys(p).size, 1);
    assert.equal(s().workspaces.length, 1);
  }));

test("later messages wait behind one that failed", () =>
  run({}, async (p) => {
    const id = await ran(p);
    p.capacity.refuse = { status: 429, code: "daily_limit", message: "internal", details: { allowed: 5 } };
    await say("Second");
    await until("refused", problem);
    p.capacity.refuse = undefined;
    const before = posts(p).length;
    await say("Third");
    await settle(40);
    assert.equal(posts(p).length, before, "not sent past it");
    assert.deepEqual(view().queued.map((q) => q.text), ["Third"]);
    await click(button("Try again", chat()));
    await until("accepted", () => !$("main [data-outgoing]"));
    p.emit(id, "status", { status: "running" });
    p.emit(id, "turn_completed", { stopReason: "end_turn" });
    p.emit(id, "status", { status: "idle" });
    await until("the next one", () => posts(p).length === before + 2);
    assert.deepEqual(posts(p).slice(-2).map((r) => r.body.prompt), ["Second", "Third"]);
  }));

// ---- 3. A status between Send and the first answer ----

test("each state of a start has its text, in order, with and without steps", () =>
  run({}, async (p) => {
    const steps = [[{ step: "sandbox" }, "Starting the sandbox…"], [{ step: "repository" }, "Getting the repository…"], [{ step: "agent" }, "Starting the agent…"], [{ step: "something_new" }, START]];
    for (const known of [[], steps]) {
      await app.newChat();
      await say("Greet by name");
      await until("queued", () => status() === "Waiting to start…");
      const id = last(p);
      const line = $("main [data-cloud-status]");
      assert.equal(line.getAttribute("role"), "status");
      const said = [];
      const observer = new win.MutationObserver(() => said.at(-1) !== status() && said.push(status()));
      observer.observe(line, { childList: true, subtree: true, characterData: true });
      const expected = [];
      for (const [payload, words] of [[{}, START], ...known]) {
        p.emit(id, "status", { status: "provisioning", ...payload });
        await until(words, () => status() === words);
        if (expected.at(-1) !== words) expected.push(words);
      }
      p.emit(id, "session", { sessionId: "acp", runtimeCapabilities: { images: true } });
      p.emit(id, "acp", { update: { sessionUpdate: "available_commands_update", availableCommands: [] } });
      p.emit(id, "config", { configOptions: [] });
      p.emit(id, "status", { status: "ready" });
      await until("ready", () => status() === "The agent is ready…");
      p.emit(id, "status", { status: "running" });
      await until("running", () => status() === "Waiting for the model…");
      p.emit(id, "acp", { update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "init" }] } });
      p.emit(id, "acp", { update: { sessionUpdate: "usage_update", used: 1, size: 10 } });
      p.emit(id, "config", { configOptions: [] });
      await settle(20);
      assert.equal(status(), "Waiting for the model…", "none of this is the agent's answer");
      p.say(id, "Hello");
      await until("output", () => status() === "Working…");
      assert.ok($("main [data-cloud-status]") === line, "one line that changes, so each change is said once");
      observer.disconnect();
      assert.deepEqual(said, [...expected, "The agent is ready…", "Waiting for the model…", "Working…"]);
      p.ask(id, "question", "q1");
      await until("asked", () => $("main form") || /Pick one/.test(main()));
      assert.equal(status(), null, "it waits for the user");
    }
  }));

test("a snapshot alone gives the step, and it is gone at ready", () =>
  run({}, async (p) => {
    await app.newChat();
    await say("Greet by name");
    await until("queued", () => status() === "Waiting to start…");
    p.emit(last(p), "status", { status: "provisioning", step: "repository" });
    await reload(p);
    await until("the step", () => status() === "Getting the repository…");
    p.emit(last(p), "status", { status: "ready" });
    await until("ready", () => status() === "The agent is ready…");
  }));

test("a lost connection is said, instead of an old state, and it comes back by itself", () =>
  run({}, async (p) => {
    await app.newChat();
    await say("Greet by name");
    await until("queued", () => status() === "Waiting to start…");
    p.emit(last(p), "status", { status: "provisioning", step: "sandbox" });
    await until("the sandbox", () => status() === "Starting the sandbox…");
    p.line.down = true;
    await until("lost", () => /The connection to Suneiro Cloud is lost\. Your task goes on in the cloud\. Reconnecting…/.test(main()));
    assert.equal(status(), null);
    assert.equal(shown("Greet by name"), 1);
    p.emit(last(p), "status", { status: "running" });
    p.line.down = false;
    await until("back", () => status() === "Waiting for the model…");
    assert.doesNotMatch(main(), /connection to Suneiro Cloud is lost/);
  }));

test("Try again without a connection doesn't turn an unconfirmed message into one that was not sent", () =>
  run({ launch: () => undefined }, async (p) => {
    const id = await app.newChat("Blueprint");
    Object.assign(p.network, { lose: "answer", noLookup: true });
    await say("Greet by name");
    // Its event would show it: this page doesn't get that one.
    p.line.until = p.tasks.get(last(p)).lastSeq;
    await until("unsure", () => view().outgoing?.state === "unsure");
    p.line.down = true;
    await until("lost", () => /connection to Suneiro Cloud is lost/.test(main()));
    await act(() => actions.sendAgain(app.sessionOf(id)));
    assert.equal(view().outgoing.state, "unsure", "the cloud may have it");
    p.line.down = false;
    p.network.noLookup = false;
    await app.look();
    await until("in the chat, once", () => !view().outgoing && shown("Greet by name") === 1);
    assert.equal(posts(p).length, 2);
  }));

test("the task list: a lost connection is no error, and a chat that isn't loaded only says Working…", () =>
  run({ launch: () => "waits" }, async (p) => {
    const { workspaceActivity, workspaceStatus } = await app.load("/src/lib/store.ts");
    const first = await app.newChat();
    await say("Greet by name");
    await until("queued", () => status() === "Waiting to start…");
    await act(async () => app.useStore.setState({ views: { ...s().views, [app.sessionOf(first)]: { ...view(), outgoing: { text: "Next", images: [], operation: "x", state: "accepted", seen: 99 }, cloudConnection: { ...view().cloudConnection, connected: false } } } }));
    assert.notEqual(workspaceActivity(s(), first), "error");
    // Its state is known, its messages aren't read yet.
    await act(async () => app.useStore.setState({ views: { ...s().views, [app.sessionOf(first)]: { ...view(), outgoing: null, loaded: false, state: "running", cloudConnection: null } } }));
    assert.equal(workspaceStatus(s(), first).text, "Working…");
  }));

test("the task list says what a starting task is doing, and that a message was not sent", () =>
  run({}, async (p) => {
    const dot = () => $("[data-workspace-status]")?.getAttribute("aria-label");
    p.line.hold = "request";
    await app.newChat();
    await say("Greet by name");
    await until("asked", () => p.line.waiting.length);
    assert.equal(dot(), "Sending…");
    p.line.release();
    await until("queued", () => dot() === "Waiting to start…");
    p.emit(last(p), "status", { status: "provisioning" });
    await until("starting", () => dot() === "Starting the cloud workspace…");
    p.emit(last(p), "status", { status: "running" });
    p.say(last(p), "Hello");
    await until("working", () => dot() === "Working…");
    p.capacity.refuse = { status: 429, code: "concurrency_limit", message: "internal", details: {} };
    await app.newChat();
    await say("Second");
    await until("refused", problem);
    assert.equal(dot(), "Not sent");
  }));

// ---- Reload in each phase ----

test("a reload while the request is on its way, and the cloud never got it: not there yet, after a minute Not sent, then sent once", () =>
  run({}, async (p) => {
    await app.newChat();
    p.line.hold = "request";
    await say("Greet by name");
    await until("asked", () => p.line.waiting.length);
    await type("Typed since");
    await reload(p);
    await until("told", problem);
    assert.match(problem(), /^Not confirmed\. Suneiro Cloud didn't confirm this message and doesn't have it yet\./, "the request can still be on its way");
    await app.minute();
    await until("told again", () => /^Not sent\. Suneiro Cloud doesn't have this message\./.test(problem()));
    assert.equal(shown("Greet by name"), 1);
    assert.equal(composer().value, "Typed since");
    await click(button("Try again", chat()));
    await until("accepted", () => status() === "Waiting to start…");
    assert.equal(p.tasks.size, 1);
    assert.equal(shown("Greet by name"), 1);
    assert.doesNotMatch(app.stored(), /Greet by name/);
    assert.equal(s().workspaces.length, 1);
  }));

for (const first of [true, false])
  test(`a reload before the answer to ${first ? "a new task" : "a follow-up"} that the cloud has: the message is there once`, () =>
    run({}, async (p) => {
      if (first) await app.newChat();
      else await ran(p);
      p.line.hold = "answer";
      await say("Greet by name");
      await until("the cloud has it", () => p.line.waiting.length);
      const sent = posts(p).length;
      await reload(p);
      await until("there", () => shown("Greet by name") === 1 && status());
      const seen = copies("Greet by name");
      await settle(40);
      assert.deepEqual(seen(), [1]);
      assert.equal(problem(), null);
      assert.equal(s().workspaces.length, 1);
      assert.equal(posts(p).length, sent);
      assert.doesNotMatch(app.stored(), /Greet by name/);
    }));

test("a reload in every later phase shows the message and the state it is in", () =>
  run({}, async (p) => {
    await app.newChat();
    await say("Greet by name");
    await until("queued", () => status() === "Waiting to start…");
    const id = last(p);
    for (const [go, words] of [
      [() => {}, "Waiting to start…"],
      [() => p.emit(id, "status", { status: "provisioning" }), START],
      [() => p.emit(id, "status", { status: "provisioning", step: "agent" }), "Starting the agent…"],
      [() => p.emit(id, "status", { status: "ready" }), "The agent is ready…"],
      [() => p.emit(id, "status", { status: "running" }), "Waiting for the model…"],
      [() => p.say(id, "Hello"), "Working…"],
    ]) {
      go();
      await reload(p);
      await until(words, () => status() === words);
      assert.equal(shown("Greet by name"), 1, words);
      assert.match(text($("main [data-elapsed]")), /^\d/, "the time since it was sent, by the server's clock");
    }
  }));

test("a refused message survives a reload with its reason, and signing out removes it", () =>
  run({}, async (p) => {
    const id = await ran(p);
    p.capacity.refuse = { status: 429, code: "daily_limit", message: "internal", details: { allowed: 5 } };
    await say("Second");
    await until("refused", problem);
    const reason = problem();
    assert.match(reason, /Not sent\. You've used all 5 cloud turns of the last 24 hours\./);
    await reload(p);
    await until("back", () => problem());
    assert.equal(problem(), reason);
    assert.equal(shown("Second"), 1);
    assert.equal(composer().value, "");
    await act(() => app.api.cloudSignOut());
    await act(async () => void win.dispatchEvent(new win.Event("pagehide")));
    assert.doesNotMatch(app.stored(), /Second/);
    assert.ok(!Object.values(s().views).some((v) => v.outgoing));
    assert.ok(id);
  }));

// ---- 4. Errors, each with one sentence and one action ----

for (const [status_, code, details, said, action] of [
  [402, "plan_required", {}, /Not sent\. Suneiro Cloud needs an active plan\./, "See plans"],
  [402, "plan_limit_reached", { limit: "monthlySandboxMinutes", used: 600, allowed: 600, resetsAt: "2027-01-01T00:00:00.000Z", plan: "cloud-starter" }, /Not sent\. .*minutes/, "Try again"],
  [402, "plan_limit_reached", { limit: "maxConcurrentTasks", used: 1, allowed: 1, resetsAt: null, plan: "cloud-starter" }, /Not sent\. .*(task|once)/, "Try again"],
  [429, "daily_limit", { allowed: 5 }, /Not sent\. You've used all 5 cloud turns of the last 24 hours\. Each turn comes back 24 hours after you used it\./, "Try again"],
  [429, "concurrency_limit", {}, /Not sent\. You already run as many cloud tasks as you can at once\./, "Try again"],
  [429, "project_budget_exhausted", {}, /Not sent\. Suneiro Cloud is full right now\. Try again in a few minutes\. If it stays full for more than an hour, try again after [^.]+\./, "Try again"],
  [503, "source_verification_rate_limited", { retryAfterSeconds: 1500 }, /Not sent\. GitHub is limiting requests right now\. Try again in 25 minutes\./, "Try again"],
  [503, "source_verification_unavailable", {}, /Not sent\. GitHub can't be reached right now\. Try again in a few minutes\./, "Try again"],
  [409, "revision_unavailable", {}, /Not sent\. Suneiro Cloud can't find this task's start commit in the repository\. Choose another branch or repository\./, "Choose another start"],
  [409, "source_unavailable", {}, /Not sent\. Suneiro Cloud can't read this repository\. Choose another branch or repository\./, "Choose another start"],
  [403, "repository_forbidden", {}, /Not sent\. Suneiro Cloud can't read this repository\. Choose another branch or repository\./, "Choose another start"],
  [409, "provider_unavailable", {}, /Not sent\. This model isn't available in Suneiro Cloud right now\. Choose another one\./, "Try again"],
  [409, "admission_paused", {}, /Not sent\. Suneiro Cloud isn't taking new messages right now\. Try again later\./, "Try again"],
  [409, "some_new_code", {}, /Not sent\. Suneiro Cloud didn't take this message\. Try again\./, "Try again"],
])
  test(`${code}${details.limit ? ` (${details.limit})` : ""}: one sentence and one action, and the message is kept`, () =>
    run({}, async (p) => {
      await app.newChat();
      p.capacity.refuse = { status: status_, code, message: "raw server words", details };
      if (code === "plan_required") p.accounts.plan = fake.plan("none");
      await say("Greet by name");
      await until("told", problem);
      assert.match(problem(), said);
      assert.doesNotMatch(main(), new RegExp(`raw server words|${code}|HTTP`));
      assert.ok(button(action, chat()), action);
      assert.ok(button("Edit", chat()));
      assert.equal(shown("Greet by name"), 1);
      assert.equal(composer().value, "");
      if (action === "See plans") {
        await click(button(action, chat()));
        assert.equal(s().page, "billing");
        await act(async () => actions.selectWorkspace(s().selectedWorkspace));
        assert.equal(shown("Greet by name"), 1);
      }
      if (action !== "Choose another start") return;
      await click(button(action, chat()));
      await until("the choice", () => s().newFromRepo === fake.FAKE_REPO.id);
      p.capacity.refuse = undefined;
      const from = s().selectedWorkspace;
      await act(() => actions.createWorkspaceFrom(fake.FAKE_REPO.id, "develop", null, "cloud"));
      await until("a new draft with it", () => s().selectedWorkspace !== from && composer()?.value === "Greet by name");
      assert.ok(!Object.values(s().views).some((v) => v.outgoing), "in one place only");
      assert.equal(p.tasks.size, 0, "nothing is sent by itself");
    }));

for (const [name, events, said, action] of [
  ["source_revision_unavailable", [["error", { code: "source_revision_unavailable", message: "raw" }], ["interrupted", { message: "The task's start commit is not in the repository; nothing was started" }]], /its start commit is not in the repository/, "Start a new task with this message"],
  ["runner_stopped", [["interrupted", { code: "runner_stopped", message: "raw" }]], /The cloud workspace for this task stopped, or never started\./, "Start a new task with this message"],
  ["execution_ended", [["interrupted", { code: "execution_ended", message: "raw" }]], /The cloud workspace for this task ended before the agent was done\./, "Start a new task with this message"],
  ["turn_log_limit", [["status", { status: "running" }], ["interrupted", { code: "turn_log_limit", message: "raw" }]], /This task stopped because one turn produced more output than Suneiro Cloud can store\. Its work up to then may be incomplete\. Start a new task, and ask for shorter output or smaller steps\./, "Start a new task with this message"],
  ["a code this app doesn't know", [["status", { status: "running" }], ["interrupted", { code: "something_new", message: "raw" }]], /was interrupted, and Suneiro Cloud gave no further reason\. Your message was not sent again\./, "Start a new task with this message"],
  ["interrupted without a code", [["interrupted", { message: "raw" }]], /was interrupted, and Suneiro Cloud gave no further reason/, "Start a new task with this message"],
  ["turn_failed", [["status", { status: "running" }], ["turn_failed", { message: "Internal error: model gpt-cheap is overloaded, try again later" }]], /The agent stopped with an error: Internal error: model gpt-cheap is overloaded/, "Start a new task with this message"],
])
  test(`a start that fails with ${name}`, () =>
    run({}, async (p) => {
      await app.newChat();
      await say("Greet by name");
      await until("queued", () => status() === "Waiting to start…");
      p.emit(last(p), "status", { status: "provisioning", step: "sandbox" });
      await until("starting", () => status() === "Starting the sandbox…");
      for (const [type_, payload] of events) p.emit(last(p), type_, payload);
      await until("told", () => $("main [role=alert]"));
      assert.match(text($("main [role=alert]")), said);
      assert.equal(status(), null);
      assert.doesNotMatch(main(), /\braw\b/);
      assert.equal(doc.querySelectorAll("main [role=alert]").length, 1);
      assert.ok(button(action, chat()));
      assert.equal(shown("Greet by name"), 1);
    }));

test("launch_uncertain is no failure: it takes longer, nothing can be sent twice, and ready goes on", () =>
  run({}, async (p) => {
    await app.newChat();
    await say("Greet by name");
    await until("queued", () => status() === "Waiting to start…");
    const id = last(p);
    const LONGER = "The start is taking longer than usual. Suneiro Cloud is checking it…";
    p.emit(id, "status", { status: "provisioning", step: "agent" });
    p.emit(id, "error", { code: "launch_uncertain", message: "raw" });
    await until("told", () => status() === LONGER);
    assert.ok(!$("main [role=alert]"));
    assert.ok(!button("Try again", chat()) && !button("Check status", chat()) && !/Start a new task/.test(main()));
    assert.equal(view().state, "connecting");
    await reload(p);
    await until("still", () => status() === LONGER);
    p.emit(id, "status", { status: "ready" });
    await until("ready", () => status() === "The agent is ready…");
    p.emit(id, "status", { status: "running" });
    p.say(id, "Hello");
    await until("working", () => status() === "Working…");
    assert.equal(posts(p).length, 1);
  }));

// ---- The note at the end of a finished task ----

const NOTE = /This task is finished, and its cloud workspace has ended\./;
const LONG = Array.from({ length: 12 }, (_, i) => `word${i} `);
/** Runs a task to its end; the page gets its events only up to the middle of the last text. */
const ending = async (p) => {
  await app.newChat();
  await say("Greet by name");
  await until("queued", () => status() === "Waiting to start…");
  const id = last(p);
  p.emit(id, "status", { status: "running" });
  for (const word of LONG.slice(0, 5)) p.say(id, word);
  await until("half", () => /word4/.test(main()));
  p.line.until = p.tasks.get(id).lastSeq;
  for (const word of LONG.slice(5)) p.say(id, word);
  p.emit(id, "turn_completed", { stopReason: "end_turn" });
  p.emit(id, "status", { status: "idle", reason: "sandbox_released" });
  Object.assign(p.tasks.get(id), { status: "idle", availabilityReason: "runner_stopped" });
  return id;
};
const atTheEnd = () => {
  const { items } = view().transcript;
  assert.deepEqual(items.filter((it) => it.kind === "assistant").map((it) => it.text), [LONG.join("")], "one unbroken text");
  assert.equal(items.filter((it) => it.failure).length, 1, "the note is there once");
  assert.ok(items.at(-1).failure?.finished, "at the end");
  assert.equal(main().split("This task is finished").length, 2);
};
test("a finished task's note waits for the last events", () =>
  run({}, async (p) => {
    await ending(p);
    const net = p.net;
    // The status is read first; the read after it has the rest.
    let reads = 0;
    const id = last(p);
    p.net = async (url, init) => {
      const response = await net(url, init);
      if (init?.method !== "POST" && new URL(String(url)).pathname === `/v1/tasks/${id}` && ++reads) p.line.until = Infinity;
      return response;
    };
    await act(() => app.api.connectSession(app.sessionOf(s().selectedWorkspace)));
    await until("the note", () => NOTE.test(main()));
    atTheEnd();
  }));

for (const again of ["the stream goes on", "after a failed stream", "opened a second time"])
  test(`a finished task's note moves to the end when the last events come late: ${again}`, () =>
    run({}, async (p) => {
      await ending(p);
      await act(() => app.api.connectSession(app.sessionOf(s().selectedWorkspace)));
      await until("the note", () => NOTE.test(main()));
      assert.doesNotMatch(main(), /word11/);
      if (again === "after a failed stream") {
        p.line.down = true;
        await until("lost", () => view().cloudConnection?.connected === false);
      }
      if (again === "opened a second time") {
        await reload(p);
        await until("the note", () => NOTE.test(main()));
      }
      p.line.until = Infinity;
      p.line.down = false;
      await until("the rest", () => /word11/.test(main()));
      atTheEnd();
      await settle(30);
      atTheEnd();
    }));

// ---- 5. What came out of real tasks ----

/** Every text of the status line from now on, over a reload too. */
const statuses = () => {
  const seen = [];
  const look = () => status() && seen.at(-1) !== status() && seen.push(status());
  const observer = new win.MutationObserver(look);
  observer.observe(doc.body, { childList: true, subtree: true, characterData: true });
  return () => (observer.disconnect(), look(), seen);
};
const header = () => text($("main header"));

test("the agent is ready, and stays it when the task is read again: the task itself says so only once a message runs", () =>
  run({}, async (p) => {
    await app.newChat();
    await say("Greet by name");
    await until("queued", () => status() === "Waiting to start…");
    const id = last(p);
    p.emit(id, "status", { status: "provisioning", step: "agent" });
    p.emit(id, "status", { status: "ready" });
    p.emit(id, "session", { sessionId: "acp", runtimeCapabilities: { images: true } });
    await until("ready", () => status() === "The agent is ready…");
    assert.equal(p.tasks.get(id).status, "provisioning", "as Phantom does");
    const seen = statuses();
    await act(() => app.api.connectSession(app.sessionOf(s().selectedWorkspace)));
    await reload(p);
    await until("ready", () => status() === "The agent is ready…");
    assert.deepEqual(seen(), ["The agent is ready…"]);
    // The start begins again, and is not taken for ready.
    p.emit(id, "status", { status: "provisioning", step: "sandbox" });
    await until("again", () => status() === "Starting the sandbox…");
    await act(() => app.api.connectSession(app.sessionOf(s().selectedWorkspace)));
    assert.equal(status(), "Starting the sandbox…");
  }));

/** After a reload the message sent before it is not confirmed; its first request is still on its way (`arrive`). */
const cutOff = async (p, first) => {
  if (first) await app.newChat();
  else await ran(p);
  const before = posts(p).length;
  p.network.lose = "request";
  p.network.noLookup = true;
  await say("Greet by name");
  await until("unsure", () => view().outgoing?.state === "unsure");
  p.network.noLookup = false;
  await reload(p);
  await until("not there yet", () => /doesn't have it yet/.test(problem() ?? ""));
  return before;
};
const taken = (p) => [...p.tasks.values()].flatMap((t) => t.events.filter((e) => e.type === "user_message").map((e) => e.payload.text)).filter((words) => words !== "Blueprint");

for (const first of [true, false]) {
  const which = first ? "a new task" : "a follow-up";
  test(`${which}, edited right after a reload: the first request that arrives late and the edited one never both run`, () =>
    run({}, async (p) => {
      const before = await cutOff(p, first);
      await click(button("Edit", chat()));
      assert.equal(composer().value, "Greet by name");
      await say("Greet by first name");
      await until("held back", () => /^Not sent\. Suneiro Cloud hasn't confirmed your earlier message, so this one was not sent\. Try again in a minute\./.test(problem() ?? ""));
      // Not even after another reload.
      await reload(p);
      await until("back", problem);
      await click(button("Try again", chat()));
      await until("held back", () => /Try again in a minute\./.test(problem() ?? ""));
      assert.equal(posts(p).length, before);
      await p.network.arrive();
      await click(button("Try again", chat()));
      await until("told", () => /had reached Suneiro Cloud/.test(problem() ?? ""));
      assert.deepEqual(taken(p), ["Greet by name"]);
    }));

  test(`${which}, edited a minute after a reload, goes out as a new message`, () =>
    run({}, async (p) => {
      await cutOff(p, first);
      await app.minute();
      await until("not there", () => /^Not sent\. Suneiro Cloud doesn't have this message\./.test(problem()));
      await click(button("Edit", chat()));
      await say("Greet by first name");
      await until("sent", () => !$("main [data-outgoing]") && shown("Greet by first name") === 1);
      assert.deepEqual(taken(p), ["Greet by first name"]);
      assert.equal(problem(), null);
    }));

  test(`${which}: Try again right after a reload keeps the key, so the late first request changes nothing`, () =>
    run({}, async (p) => {
      await cutOff(p, first);
      await click(button("Try again", chat()));
      await until("sent", () => !$("main [data-outgoing]") && shown("Greet by name") === 1);
      await p.network.arrive();
      await app.minute();
      await settle(20);
      assert.deepEqual(taken(p), ["Greet by name"]);
      assert.equal(problem(), null);
      assert.equal(s().workspaces.length, 1);
    }));
}

test("a first request that arrives within the minute after a reload: the message is in the chat, once", () =>
  run({}, async (p) => {
    await cutOff(p, false);
    p.line.until = p.tasks.get(last(p)).lastSeq;
    await p.network.arrive();
    await app.minute();
    await until("confirmed", () => problem() === null);
    p.line.until = Infinity;
    await until("its event", () => !$("main [data-outgoing]"));
    assert.equal(shown("Greet by name"), 1);
    assert.deepEqual(taken(p), ["Greet by name"]);
  }));

test("a turn that ended waits for nothing, also before the task says that it is idle", () =>
  run({}, async (p) => {
    const id = await ran(p);
    await say("And in French");
    await until("queued", () => !$("main [data-outgoing]"));
    p.emit(id, "status", { status: "running" });
    p.say(id, "Oui.");
    await until("working", () => status() === "Working…");
    const seen = statuses();
    p.emit(id, "turn_completed", { stopReason: "end_turn" });
    await until("ended", () => view().turnEnds === 2);
    await settle(30);
    assert.equal(view().state, "running", "the task's status comes later");
    assert.equal(status(), null);
    p.emit(id, "status", { status: "idle" });
    await until("idle", () => view().state === "idle");
    assert.deepEqual(seen(), []);
  }));

test("a workspace that wakes up in an idle chat starts nothing, and a message goes out as ever", () =>
  run({}, async (p) => {
    const id = await ran(p);
    const seen = statuses();
    // Opening Changes.
    for (const payload of [{ status: "provisioning", step: "sandbox" }, { status: "ready" }]) p.emit(id, "status", payload);
    const { lastSeq } = p.tasks.get(id);
    p.tasks.get(id).status = "idle";
    await until("heard", () => p.requests.length && app.useStore.getState() && view().transcript && lastSeq);
    await settle(30);
    assert.deepEqual(seen(), []);
    const before = posts(p).length;
    await say("And in French");
    await until("sent", () => posts(p).length === before + 1);
    assert.deepEqual(view().queued, []);
  }));

test("a reload while the model thinks says that from the start, and never Working… first", () =>
  run({}, async (p) => {
    await app.newChat();
    await say("Greet by name");
    await until("queued", () => status() === "Waiting to start…");
    p.emit(last(p), "status", { status: "running" });
    await until("running", () => status() === "Waiting for the model…");
    const seen = statuses();
    await reload(p);
    await until("loaded", () => view().loaded && status());
    await settle(20);
    assert.deepEqual(seen(), ["Waiting for the model…"]);
  }));

test("the end of the chat stays in view when something takes its room, and what is out of view can be reached", () =>
  run({}, async (p) => {
    await ran(p);
    const el = [...doc.querySelectorAll("main .overflow-y-auto")].find((e) => /overflow-x-hidden/.test(e.className));
    const jump = () => button("Jump to latest", chat());
    const resize = (visible) => act(async () => ((room.visible = visible), [...room.resized].forEach((tell) => tell())));
    const scroll = (top) => act(async () => ((el.scrollTop = top), el.dispatchEvent(new win.Event("scroll"))));
    await scroll(400);
    assert.ok(!jump());
    p.accounts.plan = fake.plan("none");
    await act(async () => void win.dispatchEvent(new win.Event("focus")));
    await resize(450);
    assert.ok(el.scrollTop + room.visible >= room.content, "the last answer is above the notice, not behind it");
    assert.ok(!jump());
    // Reading further up: nothing moves, and there is a way down.
    await scroll(300);
    assert.ok(jump());
    await resize(400);
    assert.equal(el.scrollTop, 300);
    assert.ok(jump());
    await resize(700);
    assert.ok(!jump(), "all of it is in view again");
    room.visible = 600;
  }));

test("\"Worked for\" leaves out the time a question waited for the person", () => {
  let clock = Date.UTC(2026, 11, 1, 10);
  return run({ clock: () => clock }, async (p) => {
    await app.newChat();
    await say("Greet by name");
    await until("queued", () => status() === "Waiting to start…");
    const id = last(p);
    p.emit(id, "status", { status: "running" });
    clock += 5_000;
    // Two at once wait together, not twice.
    p.ask(id, "permission", "r1");
    clock += 10_000;
    p.ask(id, "permission", "r2");
    await until("asked", () => view().permissions.length === 2);
    clock += 50_000;
    await act(() => actions.respondPermission(app.sessionOf(s().selectedWorkspace), "r1", "allow"));
    clock += 60_000;
    await act(() => actions.respondPermission(app.sessionOf(s().selectedWorkspace), "r2", "allow"));
    clock += 7_000;
    p.say(id, "Done.");
    p.emit(id, "turn_completed", { stopReason: "end_turn" });
    p.emit(id, "status", { status: "idle" });
    await until("ended", () => /Worked for/.test(main()));
    assert.match(main(), /Worked for 12s/);
    await reload(p);
    await until("the same after a reload", () => /Worked for 12s/.test(main()));
    // The next turn starts at nothing.
    await say("And in French");
    await until("queued", () => status() === "Waiting to start…" || status() === "Sending…");
    p.emit(id, "status", { status: "running" });
    clock += 9_000;
    p.emit(id, "turn_completed", { stopReason: "end_turn" });
    p.emit(id, "status", { status: "idle" });
    await until("ended", () => /Worked for 9s/.test(main()));
  });
});

test("the header never names one branch twice, and the first message brings no name that nobody chose", () =>
  run({}, async (p) => {
    await app.newChat();
    assert.match(header(), /\bmain\b/);
    assert.doesNotMatch(header(), /→/, "a draft that starts at the default branch goes nowhere yet");
    await say("Greet by name");
    await until("queued", () => status() === "Waiting to start…");
    assert.match(header(), /\bmain\b/);
    assert.doesNotMatch(header(), /→/, "nor does its task");
    assert.doesNotMatch(text(doc.body), /phantom/i, "neither in the header nor in the task list");
  }));

test("refused without a plan while nothing is on sale: the way to Billing instead of plans, beside Edit", () =>
  run({ billing: false }, async (p) => {
    await app.newChat();
    p.capacity.refuse = { status: 402, code: "plan_required", message: "raw server words", details: {} };
    p.accounts.plan = fake.plan("none");
    await say("Greet by name");
    await until("told", problem);
    await until("the plan is known", () => /Running tasks needs a Cloud plan/.test(main()));
    const actions_ = [...$("main [data-send-problem]").querySelectorAll("button")].map((b) => text(b));
    assert.deepEqual(actions_, ["Billing", "Edit"]);
    await click(button("Billing", $("main [data-send-problem]")));
    assert.equal(s().page, "billing");
    await act(async () => actions.selectWorkspace(s().selectedWorkspace));
    assert.equal(shown("Greet by name"), 1, "the message is still there");
  }));
