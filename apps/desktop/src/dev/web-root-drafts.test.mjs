import assert from "node:assert/strict";
import test from "node:test";
import { webApp } from "./webApp.mjs";

// Web: Root's answer while it is written (`drafts=1`), in the whole web app on the in-memory service (fakeRoot.ts). Where the order of
// the frames matters, the test sends them itself (`hand`), one by one, as the service's stream does.
// Compare elements with ===: printing one in a failed assertion takes minutes.
const app = await webApp({ width: 390, height: 844 });
const { s, act, actions, api, fake, settle, until, text, $, doc, win } = app;
const { fakeRoot } = await app.load("/src/dev/fakeRoot.ts");
const { readSse } = await app.load("/src/lib/web/phantomTransport.ts");
test.after(() => app.stop());
// Without a size the virtual transcript has no rows.
for (const [name, large, small] of [["offsetHeight", 5000, 40], ["offsetWidth", 390, 390]])
  Object.defineProperty(win.HTMLElement.prototype, name, { configurable: true, get() { return /overflow/.test(this.className) ? large : small; } });

const ANSWER = "Two tasks wait for you.";
const HALF = "Two tasks";
const chunk = (words, messageId = "m1") => ({ update: { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text: words } } });
const tool = (toolCallId) => ({ update: { sessionUpdate: "tool_call", toolCallId, title: "mcp__suneiro-root__list_chats", status: "completed", rawInput: {}, content: [{ type: "content", content: { type: "text", text: "{}" } }] } });
const ENDS = {
  turn_completed: { stopReason: "end_turn" },
  turn_failed: { code: "root_turn_timeout", message: "Root's turn took too long and was stopped." },
  cancelled: { stopReason: "cancelled" },
};
const USAGE = { model: "m", inputTokens: 1200, outputTokens: 80 };
let runs = 900;

/** One stream of Root's events, as far as the test sends it. */
function wire(url, signal, events) {
  let control;
  const encoder = new TextEncoder();
  let sent = Number(url.searchParams.get("after"));
  const w = {
    url,
    open: true,
    body: new ReadableStream({ start: (c) => void (control = c) }),
    push: (frame) => w.open && control.enqueue(encoder.encode(frame)),
    raw: (frame) => act(async () => {
      w.push(frame);
      await new Promise((go) => setTimeout(go, 5));
    }),
    frame: (step, words) => `event: draft\ndata: ${JSON.stringify({ turnId: events.findLast((e) => e.type === "user_message").turnId, step, text: words })}\n\n`,
    draft: (step, words) => w.raw(w.frame(step, words)),
    /** Every row that this stream hasn't sent yet, each in a frame of its own. */
    rows: () => w.raw(events.filter((e) => e.seq > sent).map((e) => ((sent = e.seq), `id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)).join("")),
    end: () => ((w.open = false), act(async () => control.close())),
    fail: () => ((w.open = false), act(async () => control.error(new TypeError("network error")))),
  };
  signal.addEventListener("abort", () => {
    if (w.open) control.error(signal.reason);
    w.open = false;
  });
  return w;
}

/** The app with Root open. `r.frames`: what the store had after every update, so that nothing shows only for a moment. */
async function run({ hand = false, open = true, ...options }, body) {
  app.clearStorage();
  const p = fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("active"), billing: true });
  const thinking = [];
  const model = { turn: (_said, _call, write) => new Promise((go) => ((r.write = write), thinking.push(go))) };
  const service = fakeRoot(p, (...args) => model.turn(...args), undefined, { atOnce: true, ...options });
  const r = {
    p, model, hand, ...service, frames: [], streams: [], wires: [], offline: false,
    wire: () => r.wires.at(-1),
    think: (said = ANSWER) => act(async () => thinking.shift()(said)),
    fetch: async (url, init = {}) => {
      const at = new URL(String(url));
      if (r.offline && at.pathname.startsWith("/v1/root")) throw new TypeError("Failed to fetch");
      if (/\/events$/.test(at.pathname) && init.headers?.Accept === "text/event-stream") {
        r.streams.push(at);
        if (r.hand && at.pathname.startsWith("/v1/root")) {
          r.wires.push(wire(at, init.signal, service.events));
          return new Response(r.wire().body, { headers: { "Content-Type": "text/event-stream" } });
        }
      }
      return service.fetch(url, init);
    },
  };
  const stop = app.useStore.subscribe(({ views: { root } }) => {
    if (root) r.frames.push({ draft: root.draft?.text ?? null, said: root.transcript.items.filter((it) => it.kind === "assistant").map((it) => it.text), end: root.transcript.items.some((it) => it.kind === "turnEnd" || it.kind === "error") });
  });
  try {
    r.t = await app.open(p.endpoint, r.fetch);
    await until("Root", () => s().sessions.root && (!hand || r.wire()));
    if (open) await openRoot();
    await body(r);
  } finally {
    stop();
    await app.close();
  }
}
const openRoot = async () => {
  await act(async () => actions.openRoot());
  await until("its chat", () => s().views.root?.loaded && s().views.root.cloudConnection?.taskId && composer());
};
const composer = () => $("[data-composer]");
const main = () => text($("main"));
const shown = () => text($("main [data-root-draft]"));
const working = () => text($("main [data-cloud-status]"));
const items = (kind) => s().views.root.transcript.items.filter((it) => it.kind === kind);
const said = () => items("assistant").map((it) => it.text);
const draft = () => s().views.root?.draft?.text ?? null;
/** The user's message is there, and Root works on it. */
const say = async (r, words = "What needs me?") => {
  const before = items("user").length;
  await act(async () => void actions.send("root", words));
  await until("it is taken", () => r.events.some((e) => e.type === "user_message" && e.payload.text === words) && r.write);
  if (r.hand) await r.wire().rows();
  await until("Root works", () => items("user").length === before + 1 && s().views.root.state === "running");
  await settle(20);
};
const asked = async (r) => {
  await say(r);
  await r.wire().draft(1, HALF);
  assert.equal(draft(), HALF);
  r.frames.length = 0;
};
/** Sends rows one by one, as the stream does: each is an update of its own. */
const store = async (r, ...rows) => {
  for (const [type, payload] of rows) r.cloud.emit(type, payload);
  await r.wire().rows();
};
/** What is on the screen now: the stored texts, then the draft. */
const texts = () => [...said(), ...(draft() === null ? [] : [`(${draft()})`])];
/** The same after every update since the last call, each state once. */
const seen = (r) => {
  const all = r.frames.splice(0).map((f) => [...f.said, ...(f.draft === null ? [] : [`(${f.draft})`])].join(" | "));
  return all.filter((x, i) => x !== all[i - 1]);
};
/** From the first draft to the end there was always one text: never both, never none. */
const never = (r) => {
  assert.ok(r.frames.length);
  for (const f of r.frames) assert.equal((f.draft === null ? 0 : 1) + f.said.length, 1, `both or neither: ${JSON.stringify(r.frames)}`);
};

// ---- Asking for it ----

test("every connection of Root's stream asks for drafts, also each next one, and no task's does", () =>
  run({}, async (r) => {
    const root = () => r.streams.filter((u) => u.pathname === "/v1/root/events");
    await until("several streams", () => root().length > 3);
    r.offline = true;
    await until("it is offline", () => s().views.root.cloudConnection.connected === false);
    const before = root().length;
    r.offline = false;
    await until("it is back", () => root().length > before + 2);
    assert.deepEqual([...new Set(root().map((u) => u.searchParams.get("drafts")))], ["1"]);
    assert.ok(root().every((u) => /^\d+$/.test(u.searchParams.get("after"))));
    await app.newChat("Add a dark theme");
    const tasks = r.streams.filter((u) => u.pathname.startsWith("/v1/tasks/"));
    assert.ok(tasks.length);
    assert.ok(tasks.every((u) => !u.searchParams.has("drafts")));
  }));

test("an older service without drafts: everything as before", () =>
  run({ drafts: false }, async (r) => {
    await say(r);
    await act(async () => r.write(HALF));
    await settle(40);
    assert.deepEqual([draft(), shown(), working().startsWith("Waiting for the model…")], [null, null, true]);
    await r.think();
    await until("answered", () => said().length === 1 && s().views.root.state === "idle");
    assert.deepEqual(said(), [ANSWER]);
    assert.ok(r.frames.every((f) => f.draft === null));
  }));

// ---- Reading it ----

const frames = (parts) => new ReadableStream({ start: (c) => (parts.forEach((x) => c.enqueue(new TextEncoder().encode(x))), c.close()) });
test("a draft's frame is no event, also when it comes in pieces, and any other name reads as before", async () => {
  const row = (seq) => ({ schemaVersion: 1, id: `e${seq}`, taskId: "t", seq, ts: "2026-12-01T00:00:00Z", type: "status", payload: {} });
  const all = `: keepalive\n\nid: 1\nevent: status\ndata: ${JSON.stringify(row(1))}\n\nevent: draft\r\ndata: ${JSON.stringify({ turnId: "t1", step: 1, text: "a\n\nb" })}\r\n\r\nevent:draft\ndata: no JSON\n\nevent: brand_new\ndata: ${JSON.stringify(row(2))}\n\ndata: ${JSON.stringify(row(3))}\n\n`;
  const read = async (...args) => {
    const out = [];
    for await (const e of readSse(frames(all.match(/[^]{1,7}/g)), ...args)) out.push(e);
    return out;
  };
  const drafts = [];
  assert.deepEqual(await read((d) => drafts.push(d)), [row(1), row(2), row(3)]);
  assert.deepEqual(drafts, [{ turnId: "t1", step: 1, text: "a\n\nb" }]);
  assert.deepEqual(await read(), [row(1), row(2), row(3)], "nobody asked for it");
});

test("a draft reaches neither the log nor the cursor nor what the browser keeps, and a broken one nothing at all", () =>
  run({ hand: true }, async (r) => {
    await say(r);
    const { log, history } = r.t.root;
    const before = [log.cursor, history.length, r.wires.length];
    await r.wire().draft(1, HALF);
    assert.deepEqual([draft(), shown()], [HALF, HALF]);
    const { turnId } = r.events.at(-1);
    for (const broken of ["no JSON", "null", "7", "{}", JSON.stringify({ turnId, step: 1 }), JSON.stringify({ turnId, step: "2", text: "x" }), JSON.stringify({ step: 2, text: "x" }), JSON.stringify({ turnId, step: 2, text: ["x"] })])
      await r.wire().raw(`event: draft\ndata: ${broken}\n\n`);
    assert.equal(draft(), HALF);
    assert.deepEqual([r.t.root.log.cursor, r.t.root.history.length, r.wires.length], before);
    assert.equal(s().views.root.cloudConnection.connected, true);
    assert.ok(!app.stored().includes(HALF));
    // A name this app doesn't know, with a row: it counts, as before.
    r.cloud.emit("not_yet_known", {});
    await r.wire().rows();
    assert.deepEqual([r.t.root.log.cursor, draft(), r.wires.length], [before[0] + 1, HALF, before[2]]);
  }));

test("a draft in a task's stream does nothing", () =>
  run({}, async (r) => {
    const { fetch } = r.p;
    r.p.fetch = async (url, init) => {
      const answer = await fetch(url, init);
      if (!/\/v1\/tasks\/[^/]+\/events/.test(String(url)) || init?.headers?.Accept !== "text/event-stream") return answer;
      return new Response(frames([`event: draft\ndata: ${JSON.stringify({ turnId: "t", step: 1, text: "Not here" })}\n\n`, await answer.text()]), { headers: { "Content-Type": "text/event-stream" } });
    };
    await app.newChat("Add a dark theme");
    await settle(40);
    const [id] = Object.keys(s().views).filter((k) => k !== "root");
    assert.equal(s().views[id].cloudConnection.connected, true);
    assert.doesNotMatch(JSON.stringify(s().views), /Not here/);
  }));

// ---- Showing it ----

test("the text grows where the answer will be, as Markdown, while the app says that Root works", () =>
  run({}, async (r) => {
    await say(r);
    assert.match(working(), /^Waiting for the model…/);
    await act(async () => r.write("Two **tasks**"));
    await until("the first words", () => shown() === "Two tasks");
    assert.equal(text($("main [data-root-draft] .md strong")), "tasks");
    assert.match(working(), /^Working…/);
    assert.ok($("main button[title='Stop (Esc)']"));
    assert.ok($("[data-root-draft]").compareDocumentPosition($("[data-cloud-status]")) & 4, "above what Root is doing");
    // The whole text again, not a piece more: it can also change.
    await act(async () => r.write("Two **tasks** wait"));
    await until("more", () => shown() === "Two tasks wait");
    await act(async () => r.write("One task waits"));
    await until("another text", () => shown() === "One task waits");
    r.frames.length = 0;
    await r.think();
    await until("answered", () => s().views.root.state === "idle");
    assert.deepEqual([said(), draft(), shown()], [[ANSWER], null, null], "only the stored answer counts");
    never(r);
  }));

test("the fake service: a look between two texts, each step with its own draft and usage", () =>
  run({}, async (r) => {
    let go;
    r.model.turn = async (_said, call, write) => {
      write("I'll");
      await new Promise((next) => (go = next));
      write("I'll look.");
      await call("list_projects", {});
      write(HALF);
      await new Promise((next) => (go = next));
      return ANSWER;
    };
    await act(async () => void actions.send("root", "What needs me?"));
    await until("the first draft", () => shown() === "I'll");
    await act(async () => go());
    await until("the second draft", () => shown() === HALF);
    assert.deepEqual(texts(), ["I'll look.", `(${HALF})`]);
    await act(async () => go());
    await until("answered", () => s().views.root.state === "idle");
    assert.deepEqual(texts(), ["I'll look.", ANSWER]);
    const kind = (e) => e.payload.update?.sessionUpdate ?? e.type;
    assert.deepEqual(r.events.map(kind).filter((k) => k !== "status"), ["user_message", "usage", "agent_message_chunk", "tool_call", "usage", "agent_message_chunk", "turn_completed"]);
  }));

test("a draft is drawn by what draws the stored answer, which also makes its HTML safe", () =>
  run({ hand: true }, async (r) => {
    const words = "## Tasks\n\n1. **One** `npm test`\n\n```sh\nls\n```\n\n<b>bold</b>";
    await say(r);
    await r.wire().draft(1, words);
    const { innerHTML } = $("main [data-root-draft] .md");
    assert.match(innerHTML, /<strong>One<\/strong> <code>npm test<\/code>/);
    await store(r, ["usage", USAGE], ["acp", chunk(words)]);
    const stored = [...doc.querySelectorAll("main .md")];
    assert.deepEqual([stored.length, shown()], [1, null]);
    assert.ok(stored[0].innerHTML === innerHTML, "the same HTML");
  }));

test("a text of a later step takes the place of the earlier one, and an earlier one never comes back", () =>
  run({ hand: true }, async (r) => {
    await asked(r);
    await r.wire().draft(2, "I looked.");
    assert.equal(shown(), "I looked.");
    await r.wire().draft(1, `${HALF} wait`);
    assert.equal(shown(), "I looked.");
    await r.wire().draft(2, "I");
    assert.equal(shown(), "I", "the whole text, also when it is shorter");
    await r.wire().draft(3, "");
    assert.equal(shown(), null, "nothing written yet");
  }));

// ---- Its end ----

for (const [end, payload] of Object.entries(ENDS))
  test(`${end}: closes the turn, and the stored answer had taken the draft's place in one update`, () =>
    run({ hand: true }, async (r) => {
      await asked(r);
      await store(r, ["usage", USAGE]);
      assert.deepEqual(texts(), [`(${HALF})`], "what it used is not its text");
      assert.equal(r.t.root.log.cursor, r.events.length, "it was read");
      await store(r, ["acp", chunk(ANSWER)]);
      assert.deepEqual([texts(), shown()], [[ANSWER], null], "at once, and not only at the turn's end");
      assert.equal(main().split(ANSWER).length, 2, "once on the screen");
      await store(r, [end, payload]);
      never(r);
      // Of a turn that is over nothing is shown, whatever step it names.
      for (const step of [1, 2, 9]) await r.wire().draft(step, HALF);
      assert.deepEqual(texts(), [ANSWER]);
    }));

// ---- Real turns: for each call of the model `usage`, its text if there is any, then a row for each tool ----

test("a look first, then the answer: the answer is there while it is written", () =>
  run({ hand: true }, async (r) => {
    await asked(r);
    await store(r, ["usage", USAGE]);
    assert.deepEqual(texts(), [`(${HALF})`]);
    await store(r, ["acp", tool("call-1")]);
    assert.deepEqual(texts(), [], "the step is over, and has no text");
    await r.wire().draft(2, "One");
    await r.wire().draft(2, "One task");
    assert.equal(shown(), "One task");
    await store(r, ["usage", USAGE], ["acp", chunk("One task waits.")], ["turn_completed", ENDS.turn_completed]);
    assert.deepEqual(seen(r), [`(${HALF})`, "", "(One)", "(One task)", "One task waits."]);
  }));

test("a first step without a word: the answer after it is there while it is written", () =>
  run({ hand: true }, async (r) => {
    await say(r);
    await store(r, ["usage", USAGE], ["acp", tool("call-1")], ["acp", tool("call-2")]);
    await r.wire().draft(2, HALF);
    assert.equal(shown(), HALF);
    r.frames.length = 0;
    await store(r, ["usage", USAGE], ["acp", chunk(ANSWER)], ["turn_completed", ENDS.turn_completed]);
    never(r);
    assert.deepEqual(texts(), [ANSWER]);
  }));

test("a text in the first step, too: each takes the place of its own draft", () =>
  run({ hand: true }, async (r) => {
    await asked(r);
    await store(r, ["usage", USAGE], ["acp", chunk("Two tasks. I'll look.", "m1")], ["acp", tool("call-1")]);
    await r.wire().draft(2, "One");
    assert.deepEqual(items("tool").length, 1);
    await store(r, ["usage", USAGE], ["acp", chunk("One is done.", "m2")], ["turn_completed", ENDS.turn_completed]);
    assert.deepEqual(seen(r), [`(${HALF})`, "Two tasks. I'll look.", "Two tasks. I'll look. | (One)", "Two tasks. I'll look. | One is done."]);
    assert.deepEqual(s().views.root.transcript.items.map((it) => it.kind).slice(0, 4), ["user", "assistant", "tool", "assistant"]);
  }));

test("eight steps: every one has its draft", () =>
  run({ hand: true }, async (r) => {
    await say(r);
    for (let step = 1; step <= 8; step++) {
      await r.wire().draft(step, `Step ${step}`);
      assert.equal(shown(), `Step ${step}`);
      await store(r, ["usage", USAGE], ["acp", chunk(`Step ${step} is done.`, `m${step}`)], ["acp", tool(`call-${step}`)]);
      assert.deepEqual([draft(), said().length], [null, step]);
    }
  }));

test("a cut-off answer and its second try: the partial text is stored, and the new one is written after it", () =>
  run({ hand: true }, async (r) => {
    await asked(r);
    await store(r, ["usage", USAGE], ["acp", chunk("Two tasks wa", "m1")]);
    assert.deepEqual(texts(), ["Two tasks wa"]);
    await r.wire().draft(2, HALF);
    assert.equal(shown(), HALF, "the newest row is a text, and the turn isn't over");
    await store(r, ["usage", USAGE], ["acp", chunk(ANSWER, "m2")], ["turn_completed", ENDS.turn_completed]);
    assert.deepEqual(seen(r), [`(${HALF})`, "Two tasks wa", `Two tasks wa | (${HALF})`, `Two tasks wa | ${ANSWER}`]);
  }));

test("a call that left no text and its second try: the new draft takes the place of the old one, or the end does", () =>
  run({ hand: true }, async (r) => {
    await asked(r);
    await store(r, ["usage", USAGE]);
    await r.wire().draft(2, "One");
    assert.deepEqual(texts(), ["(One)"]);
    await store(r, ["usage", USAGE], ["turn_failed", ENDS.turn_failed]);
    assert.deepEqual(seen(r), [`(${HALF})`, "(One)", ""]);
  }));

test("a call that left no text, and a second try too short for a draft: the old draft stays until the text is there", () =>
  run({ hand: true }, async (r) => {
    await asked(r);
    await store(r, ["usage", USAGE], ["usage", USAGE], ["acp", chunk(ANSWER)], ["turn_completed", ENDS.turn_completed]);
    assert.deepEqual(seen(r), [`(${HALF})`, ANSWER]);
  }));

test("the second call fails: its draft goes, the first text stays", () =>
  run({ hand: true }, async (r) => {
    await asked(r);
    await store(r, ["usage", USAGE], ["acp", chunk("I'll look.", "m1")], ["acp", tool("call-1")]);
    await r.wire().draft(2, "One");
    await store(r, ["turn_failed", ENDS.turn_failed]);
    assert.deepEqual(seen(r), [`(${HALF})`, "I'll look.", "I'll look. | (One)", "I'll look."]);
    assert.match(main(), /Root's turn took too long and was stopped\./);
  }));

// The service counts a step when it starts a call, and stores `usage` only for one that came through: a step can be missing in the rows.

test("the first call was refused, and the second one answers: each text once, also with a late draft", () =>
  run({ hand: true }, async (r) => {
    await say(r);
    r.frames.length = 0;
    await r.wire().draft(2, HALF);
    await store(r, ["usage", USAGE], ["acp", chunk("I'll look.", "m1")]);
    await r.wire().draft(2, `${HALF} wait`);
    await store(r, ["acp", tool("call-1")]);
    await r.wire().draft(2, `${HALF} wait`);
    await r.wire().draft(3, "One");
    await store(r, ["usage", USAGE], ["acp", chunk("One is done.", "m2")]);
    await r.wire().draft(3, "One is");
    await store(r, ["turn_completed", ENDS.turn_completed]);
    assert.deepEqual(seen(r), [`(${HALF})`, "I'll look.", "I'll look. | (One)", "I'll look. | One is done."]);
  }));

test("a call that is refused after it had begun to write: the next one's text takes the place of its own draft", () =>
  run({ hand: true }, async (r) => {
    await asked(r);
    await r.wire().draft(2, "One");
    await store(r, ["usage", USAGE], ["acp", chunk("One is done.")]);
    for (const step of [1, 2]) await r.wire().draft(step, "One is");
    await store(r, ["turn_completed", ENDS.turn_completed]);
    assert.deepEqual(seen(r), ["(One)", "One is done."]);
  }));

test("another copy of the service took the turn over, and its text comes without a draft: the old draft goes", () =>
  run({ hand: true }, async (r) => {
    await asked(r);
    await store(r, ["usage", USAGE], ["acp", chunk(ANSWER)]);
    await r.wire().draft(1, `${HALF} wait`);
    await store(r, ["turn_completed", ENDS.turn_completed]);
    assert.deepEqual(seen(r), [`(${HALF})`, ANSWER]);
  }));

test("a late draft of a step that is stored: nothing of it shows, whichever row came last", () =>
  run({ hand: true }, async (r) => {
    await asked(r);
    for (const row of [["usage", USAGE], ["acp", chunk(ANSWER)], ["acp", tool("call-1")]]) {
      await store(r, row);
      const before = texts();
      await r.wire().draft(1, `${HALF} wait`);
      assert.deepEqual(texts(), before);
    }
    // No draft of the second step came in time.
    await store(r, ["usage", USAGE], ["acp", chunk("One is done.", "m2")]);
    await r.wire().draft(2, "One");
    assert.deepEqual(texts(), [ANSWER, "One is done."]);
  }));

for (const [end, payload] of Object.entries(ENDS))
  test(`${end} during a draft: it goes, and a late one doesn't come back`, () =>
    run({ hand: true }, async (r) => {
      await asked(r);
      await store(r, [end, payload]);
      assert.deepEqual(texts(), []);
      if (end === "turn_failed") assert.match(main(), /Root's turn took too long and was stopped\./);
      await r.wire().draft(1, `${HALF} wait`);
      await r.wire().draft(2, HALF);
      assert.deepEqual(texts(), []);
      assert.deepEqual(seen(r), [""]);
    }));

test("the rows of another turn, a tool of this step and a note leave the draft, and show at once", () =>
  run({ hand: true }, async (r) => {
    await asked(r);
    r.cloud.emit("acp", tool("call-1"));
    r.cloud.emit("note", { noteId: "n1", chatId: "c1", project: "octo/hello", title: "Fix it", kind: "finished", text: "Done." });
    for (const [end, payload] of [["usage", USAGE], ...Object.entries(ENDS)]) {
      r.cloud.emit(end, payload);
      r.events.at(-1).turnId = "another-turn";
    }
    await r.wire().rows();
    assert.equal(draft(), HALF);
    assert.deepEqual([items("tool").length, items("rootNote").length], [1, 1]);
    assert.ok(items("turnEnd").length);
    // A note belongs to no turn, so it is not what follows the usage.
    await store(r, ["usage", USAGE], ["note", { noteId: "n2", chatId: "c1", project: "octo/hello", title: "Fix it", kind: "finished", text: "Done." }]);
    assert.equal(draft(), HALF);
  }));

test("a draft that comes after the stored text is not shown next to it", () =>
  run({ hand: true }, async (r) => {
    await say(r);
    await store(r, ["usage", USAGE], ["acp", chunk(ANSWER)]);
    assert.deepEqual(said(), [ANSWER], "without a draft the text shows at once, as before");
    await r.wire().draft(1, HALF);
    assert.deepEqual([draft(), said()], [null, [ANSWER]]);
  }));

test("stopped: the draft goes with the turn, and the next answer has its own", () =>
  run({}, async (r) => {
    await say(r);
    await act(async () => r.write(HALF));
    await until("the draft", () => shown() === HALF);
    await app.click($("main button[title='Stop (Esc)']"));
    await until("stopped", () => s().views.root.state === "idle" && items("turnEnd").length === 1);
    assert.deepEqual([draft(), shown(), said()], [null, null, []]);
    await say(r, "And now?");
    assert.equal(draft(), null);
    await act(async () => r.write("Nothing"));
    await until("the next draft", () => shown() === "Nothing");
  }));

test("Root is idle and every row is read: no draft stays, whatever ended the turn", () =>
  run({}, async (r) => {
    await say(r);
    await act(async () => r.write(HALF));
    await until("the draft", () => draft() === HALF);
    // No text, and nothing after the usage names the turn.
    const { events } = r;
    const push = events.push.bind(events);
    events.push = (e) => push({ ...e, ...(["turn_completed", "status"].includes(e.type) ? { turnId: null } : {}) });
    await r.think("");
    await until("idle", () => s().views.root.state === "idle" && draft() === null);
    assert.deepEqual([said(), shown()], [[], null]);
  }));

// ---- Between two connections ----

test("the stream ends and opens again: the draft stays, and the next one takes its place", () =>
  run({ hand: true }, async (r) => {
    await asked(r);
    for (const how of ["end", "fail"]) {
      const { length } = r.wires;
      await r.wire()[how]();
      await until(`a new stream after ${how}`, () => r.wires.length > length);
      await settle(20);
      assert.deepEqual([draft(), shown()], [HALF, HALF]);
      assert.equal(r.wire().url.searchParams.get("drafts"), "1");
    }
    never(r);
    await r.wire().draft(1, `${HALF} wait`);
    assert.equal(shown(), `${HALF} wait`);
  }));

test("without a connection the draft stays, and nobody says that Root works", () =>
  run({ hand: true }, async (r) => {
    await asked(r);
    r.offline = true;
    await r.wire().fail();
    await until("offline", () => s().views.root.cloudConnection.connected === false);
    assert.deepEqual([shown(), working()], [HALF, ""]);
  }));

for (const how of ["end", "fail"])
  test(`the turn ended between two connections (${how}): only the rows, in one update`, () =>
    run({ hand: true }, async (r) => {
      await asked(r);
      const { length } = r.wires;
      await r.think();
      await r.wire()[how]();
      await until("a new stream", () => r.wires.length > length);
      await r.wire().rows();
      await until("answered", () => said().length === 1);
      assert.deepEqual([draft(), said(), shown()], [null, [ANSWER], null]);
      never(r);
      await until("idle", () => s().views.root.state === "idle");
      assert.equal(items("turnEnd").length, 1);
    }));

for (const how of ["end", "fail"])
  test(`the stream breaks between the usage and the text (${how}): the draft stays until the text is there`, () =>
    run({ hand: true }, async (r) => {
      await asked(r);
      await store(r, ["usage", USAGE]);
      const { length } = r.wires;
      await r.wire()[how]();
      await until("a new stream", () => r.wires.length > length);
      await settle(20);
      assert.deepEqual(texts(), [`(${HALF})`]);
      await r.wire().draft(1, `${HALF} wait`);
      assert.deepEqual(texts(), [`(${HALF})`], "the step is closed on the next connection, too");
      await store(r, ["acp", chunk(ANSWER)], ["turn_completed", ENDS.turn_completed]);
      never(r);
      assert.deepEqual(texts(), [ANSWER]);
    }));

test("rows that are read twice, by the stream and by a sync, count once", () =>
  run({ hand: true }, async (r) => {
    await asked(r);
    await store(r, ["usage", USAGE], ["acp", tool("call-1")]);
    const usage = r.events.find((e) => e.type === "usage");
    await r.wire().raw(`id: ${usage.seq}\nevent: usage\ndata: ${JSON.stringify(usage)}\n\n`);
    await r.wire().draft(2, "One");
    assert.equal(shown(), "One");
  }));

test("nothing followed the usage: the next message removes the draft", () =>
  run({ hand: true }, async (r) => {
    await asked(r);
    await store(r, ["usage", USAGE]);
    r.cloud.emit("user_message", { text: "And now?" });
    r.events.at(-1).turnId = "next-turn";
    await r.wire().rows();
    assert.deepEqual(texts(), []);
    await r.wire().draft(1, "Nothing");
    assert.deepEqual(texts(), ["(Nothing)"], "its steps count from the start");
  }));

test("Root is opened while it writes the second step: its draft is there, and the answer comes once", () =>
  run({ hand: true, open: false }, async (r) => {
    await until("it is connected", () => s().views.root.cloudConnection?.connected);
    r.fetch(`${r.p.endpoint}/v1/root/messages`, { method: "POST", headers: { Authorization: `Bearer ${fake.FAKE_KEY}`, "Idempotency-Key": crypto.randomUUID() }, body: JSON.stringify({ prompt: "From another tab" }) });
    await until("Root writes", () => r.write);
    await store(r, ["usage", USAGE], ["acp", tool("call-1")]);
    await r.wire().draft(2, HALF);
    await openRoot();
    assert.deepEqual([shown(), said(), items("user").length], [HALF, [], 1]);
    await store(r, ["usage", USAGE], ["acp", chunk(ANSWER)]);
    assert.deepEqual([shown(), said()], [null, [ANSWER]]);
  }));

// ---- Whose it is ----

/** The draft of the account that is about to leave. */
const secret = async (r) => {
  await say(r);
  await r.wire().draft(1, "The bank keys are");
  assert.equal(shown(), "The bank keys are");
};
const nothingLeft = () => {
  assert.doesNotMatch(JSON.stringify(s()), /The bank keys/);
  assert.doesNotMatch(text(doc.body), /The bank keys/);
  assert.ok(!app.stored().includes("The bank keys"));
};

test("signed out: nothing of the draft stays, also not of one that was on its way", () =>
  run({ hand: true }, async (r) => {
    await secret(r);
    const old = r.wire();
    await act(async () => {
      // In the same moment, so the stream has it before it is closed.
      old.push(old.frame(1, "The bank keys are here"));
      await api.cloudSignOut();
    });
    await until("signed out", () => !s().sessions.root);
    nothingLeft();
    await settle(30);
    assert.equal(old.open, false, "its stream is closed");
    nothingLeft();
  }));

test("another account in the same tab: the draft goes with the chat, at once", () =>
  run({ hand: true }, async (r) => {
    await secret(r);
    await act(async () => {
      r.t.emit({ type: "cloudAccount", account: { ...s().cloudAccount, subject: "someone-else" } });
      assert.doesNotMatch(JSON.stringify(s()), /The bank keys/);
      // Without a chat there is no place for one that still comes.
      r.t.emit({ type: "rootDraft", sessionId: "root", draft: { turnId: "t", step: 1, text: "The bank keys" } });
      assert.equal(s().views.root, undefined);
    });
  }));

test("the chat was deleted on another device: its draft goes with it", () =>
  run({}, async (r) => {
    await say(r);
    await act(async () => r.write(HALF));
    await until("the draft", () => draft() === HALF);
    const old = r.cloud.taskId;
    await act(async () => r.cloud.remove());
    await until("the new chat", () => s().views.root?.cloudConnection?.taskId === r.cloud.taskId && r.cloud.taskId !== old);
    assert.deepEqual([draft(), shown(), s().views.root.transcript.items.length], [null, null, 0]);
  }));
