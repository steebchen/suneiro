import assert from "node:assert/strict";
import test from "node:test";
import { webApp } from "./webApp.mjs";

// Web: an amount at API prices looks like a bill. Where the plan pays, the words beside it say that it is no extra charge,
// and only the task itself says who pays. And the web names no shortcut for Root, because ⌘0 belongs to the browser.
const app = await webApp({ width: 390, height: 844 });
const { s, act, actions, fake, until, settle, text, $, button, click, doc, win } = app;
const { fakeRoot } = await app.load("/src/dev/fakeRoot.ts");
test.after(() => app.stop());
// Without a size the virtual transcript has no rows.
for (const [name, large, small] of [["offsetHeight", 5000, 40], ["offsetWidth", 390, 390]])
  Object.defineProperty(win.HTMLElement.prototype, name, { configurable: true, get() { return /overflow/.test(this.className) ? large : small; } });

const WORDS = " at API prices, no extra charge";
const NOTE = "At API prices; subscription plans aren't billed per token.";
let runs = 1300;
const run = async (options, body) => {
  app.clearStorage();
  const p = fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("active"), ...options });
  p.start = async (prompt) => {
    const response = await p.fetch(`${p.endpoint}/v1/tasks`, { method: "POST", headers: { Authorization: `Bearer ${fake.FAKE_KEY}`, "Idempotency-Key": crypto.randomUUID() }, body: JSON.stringify({ source: { repositoryId: fake.FAKE_REPO.id, revision: fake.REVISION }, agent: { family: "claude" }, prompt }) });
    return (await response.json()).task.id;
  };
  try {
    await body(p);
  } finally {
    await app.close();
  }
};
/** What the agent reports for a turn: 12.0k tokens, with a cost or without one. */
const uses = (p, id, amount, currency = "USD") => p.emit(id, "usage", { model: "m", inputTokens: 11_000, outputTokens: 1_000, ...(amount === undefined ? {} : { cost: { amount, currency } }) });
/** A task that used this much, one turn after the other, open in the app. */
const chat = async (p, title, ...amounts) => {
  const id = await p.start(title);
  for (const amount of amounts) uses(p, id, amount);
  await look(p, title);
  return id;
};
const look = async (p, title) => {
  await app.open(p.endpoint, p.fetch);
  await app.openChat(title);
  await until("who pays", () => connection()?.taskId);
};
const connection = () => s().views[app.sessionOf(s().selectedWorkspace)]?.cloudConnection;
/** The one element with the amount, or the tokens. */
const amount = () => $("main [title^='This chat:']");
/** Its text, letter for letter. */
const says = () => amount()?.textContent ?? null;
const shows = (words) => until(words, () => says() === words).catch(() => assert.equal(says(), words));
/** On a phone it stands under the row with the model and Send. */
const ownLine = () => amount().classList.contains("order-last") && amount().classList.contains("basis-full");
const noWords = () => assert.doesNotMatch(doc.body.outerHTML, /extra charge/);

// ---- The amount ----

test("a Cloud chat the plan pays for says in words that its amount is no extra charge", () =>
  run({}, async (p) => {
    const id = await chat(p, "Fix the login", 0.42);
    await shows(`$0.42${WORDS}`);
    assert.equal(amount().title, `This chat: 12.0k tokens\n$0.42 as reported by the agent\n${NOTE}`, "the hover text stays");
    assert.ok(ownLine());
    // Beside turns whose cost the agent didn't report.
    uses(p, id);
    await until("the second turn", () => /24\.0k/.test(amount().title));
    assert.equal(says(), `$0.42${WORDS}`);
  }));

test("an amount under one cent says so, never $0.000", async () => {
  for (const [amounts, shown] of [
    [[0.0004], "under $0.01"],
    [[0.0099], "under $0.01"],
    [[0.004, 0.004], "under $0.01"],
    // The chat's sum counts, not each turn.
    [[0.004, 0.008], "$0.01"],
    [[0.01], "$0.01"],
    // One cent, though the sum of the two is 0.009999999999999998.
    [[0.001, 0.009], "$0.01"],
    [[0], "$0.00"],
  ])
    for (const [credentialSource, words] of [["ploy_ai", WORDS], ["api_key", ""]])
      await run({ credentialSource }, async (p) => {
        await chat(p, "Fix the login", ...amounts);
        await shows(`${shown}${words}`);
        assert.equal(amount().title.split("\n")[1], `${shown} as reported by the agent`);
        assert.doesNotMatch(doc.body.outerHTML, /\$0\.0\d\d/);
      });
});

test("a chat on the person's own key shows its amount without the words", () =>
  run({}, async (p) => {
    const [own, included] = [await p.start("On my key"), await p.start("Included")];
    p.tasks.get(own).agent.credentialSource = "api_key";
    uses(p, own, 0.42);
    uses(p, included, 0.17);
    await look(p, "On my key");
    await shows("$0.42");
    noWords();
    assert.ok(!ownLine(), "it stays in the row");
    // Each chat speaks for itself, in either order.
    await app.openChat("Included");
    await shows(`$0.17${WORDS}`);
    await app.openChat("On my key");
    await shows("$0.42");
    noWords();
  }));

test("a task that doesn't say who pays, or names a payer this app doesn't know, gets no words", async () => {
  for (const credentialSource of [undefined, null, "claude_plan", "", "PLOY_AI", true, ["ploy_ai"]])
    await run({ credentialSource }, async (p) => {
      const id = await chat(p, "Fix the login", 0.42);
      await shows("$0.42");
      noWords();
      // The next answer names the payer: what was missing was only the word.
      p.tasks.get(id).agent.credentialSource = "ploy_ai";
      await look(p, "Fix the login");
      await shows(`$0.42${WORDS}`);
    });
  await run({}, async (p) => {
    const id = await chat(p, "Fix the login", 0.42);
    await shows(`$0.42${WORDS}`);
    // A task without an agent at all is no reason to go on saying it.
    p.tasks.get(id).agent = undefined;
    await act(() => app.api.connectSession(app.sessionOf(id)));
    await shows("$0.42");
    noWords();
  });
});

test("signing in with a Suneiro key, a plan or a stored key doesn't decide it", async () => {
  const agents = (credentialMode) => [{ family: "claude", available: true, models: ["claude-cheap"], images: true, credentialMode }];
  // The person's own key, with everything beside it that looks like the plan.
  await run({ credentialSource: "api_key", agents: agents("ploy_ai") }, async (p) => {
    await chat(p, "Fix the login", 0.42);
    assert.equal(p.accounts.plan.entitled, true);
    await shows("$0.42");
    noWords();
  });
  // The included model, with everything beside it that looks like a key: no plan any more, a stored key, and a Suneiro key to sign in.
  await run({ agents: agents("api_key"), features: { providerConnections: true }, session: undefined }, async (p) => {
    const id = await p.start("Fix the login");
    uses(p, id, 0.42);
    p.accounts.plan = fake.plan("none");
    await app.open(p.endpoint, p.fetch, () => button("Sign in to Suneiro Cloud"));
    // As the form behind "Use a tenant API key".
    await act(async () => {
      await app.api.cloudConnectKey(fake.FAKE_KEY);
      await actions.refreshCloudAccount();
    });
    await app.look();
    await until("signed in", () => s().cloudAccount?.connected && s().workspaces.length);
    assert.match(s().cloudAccount.subject, /^key:/);
    await app.openChat("Fix the login");
    await shows(`$0.42${WORDS}`);
  });
});

test("without a reported cost there is no amount and no words", async () => {
  await run({}, async (p) => {
    const id = await chat(p, "Fix the login");
    await until("the answer", () => app.messages().length === 2);
    assert.equal(says(), null, "nothing used");
    uses(p, id);
    await shows("12.0k tok");
    assert.ok(!ownLine(), "it stays in the row");
    noWords();
    uses(p, id, 0.42, "EUR");
    await shows("24.0k tok");
    noWords();
  });
  await run({}, async (p) => {
    const service = fakeRoot(p, async () => "Hello.", undefined, { atOnce: true });
    await app.open(p.endpoint, service.fetch);
    await until("Root", () => s().sessions.root);
    await act(async () => actions.openRoot());
    await until("its chat", () => s().views.root?.loaded && $("[data-composer]"));
    await act(() => actions.send("root", "What needs me?"));
    await shows("2.3k tok");
    assert.ok(!ownLine());
    noWords();
  });
});

test("the words are there after the first message, a reload, a lost connection and another turn", () =>
  run({ retentionDays: null }, async (p) => {
    let down = false;
    const net = (...args) => (down ? Promise.reject(new TypeError("Failed to fetch")) : p.fetch(...args));
    await app.open(p.endpoint, net);
    await app.newChat();
    assert.equal(says(), null, "a draft used nothing");
    await app.send("Fix the login");
    const id = [...p.tasks.keys()][0];
    uses(p, id, 0.2);
    await shows(`$0.20${WORDS}`);

    down = true;
    await until("offline", () => connection().connected === false);
    assert.equal(says(), `$0.20${WORDS}`);
    down = false;
    await until("back", () => connection().connected);
    assert.equal(says(), `$0.20${WORDS}`);

    await app.send("Now the tests");
    uses(p, id, 0.22);
    await shows(`$0.42${WORDS}`);
    await app.open(p.endpoint, net);
    await app.openChat("Fix the login");
    await shows(`$0.42${WORDS}`);

    // An archived chat has no message box, so no amount and no words. They are back with the box.
    await act(() => actions.archiveWorkspace(id));
    await act(() => actions.openArchived(id));
    await until("the archived chat", () => $("main") && button("Restore", $("main")) && app.messages().length === 4);
    assert.equal(says(), null);
    noWords();
    await click(button("Restore", $("main")));
    await until("the text box", () => $("[data-composer]"));
    await shows(`$0.42${WORDS}`);

    // The task is over, and so may be the plan: what it cost stays as it was.
    p.endSandbox(id, { keeps: true });
    p.accounts.plan = fake.plan("canceled");
    await app.open(p.endpoint, net);
    await app.openChat("Fix the login");
    await until("the end", () => s().views[app.sessionOf(id)].ended);
    await shows(`$0.42${WORDS}`);
  }));

test("the words are plain text for touch and screen readers", () =>
  run({}, async (p) => {
    const id = await chat(p, "Fix the login", 0.42);
    await shows(`$0.42${WORDS}`);
    const el = amount();
    assert.deepEqual([el.tagName, el.childElementCount, el.getAttribute("aria-label"), el.getAttribute("role")], ["SPAN", 0, null, null], "the amount and the words are one text");
    assert.equal([...doc.querySelectorAll("main *")].filter((e) => !e.childElementCount && /extra charge/.test(e.textContent)).length, 1, "said once");
    // Neither hidden from anyone nor read out after every turn.
    for (let at = el; at; at = at.parentElement) {
      assert.ok(!at.hasAttribute("aria-hidden") && !at.hasAttribute("hidden") && !at.hasAttribute("aria-live"), at.outerHTML.slice(0, 120));
      assert.doesNotMatch(at.getAttribute("role") ?? "", /status|alert|log|marquee|timer/);
      assert.doesNotMatch(String(at.className), /sr-only|(^| )(hidden|invisible|opacity-0)( |$)/);
    }
    uses(p, id, 0.08);
    await shows(`$0.50${WORDS}`);
    assert.ok(amount() === el, "the same element, with the new sum");
  }));

// ---- The shortcut that the web doesn't have ----

/** A cloud with Root, one without, and one that says nothing about it. */
const ROOT = { on: (p) => fakeRoot(p, async () => "Hello.", undefined, { atOnce: true }).fetch, off: (p) => p.fetch, missing: (p) => p.fetch };
const eachRoot = async (body) => {
  for (const [is, net] of Object.entries(ROOT))
    await run(is === "off" ? { features: { root: false } } : {}, async (p) => {
      await app.open(p.endpoint, net(p));
      if (is === "on") await until("Root", () => s().sessions.root);
      else await settle(30);
      assert.equal(s().cloudFeatures.root, { on: true, off: false, missing: undefined }[is]);
      await body(is);
    });
};
const press = (key) => act(async () => void win.dispatchEvent(new win.KeyboardEvent("keydown", { key, metaKey: true, bubbles: true, cancelable: true })));
const rootButton = () => [...doc.querySelectorAll("button")].find((b) => /^Root/.test(b.title));

test("the web's shortcuts never name Open Root", () =>
  eachRoot(async (is) => {
    await press("/");
    const rows = [...doc.querySelectorAll("kbd")].filter((k) => k.closest(".fixed.inset-0")).map((k) => [k.textContent, k.previousElementSibling.textContent]);
    assert.deepEqual(rows, [
      ["⌘K", "Command palette"], ["⌘N", "New workspace"], ["⇧⌘N", "New workspace from a branch or PR"], ["⇧⌘O", "Add repository"], ["⌘1 – ⌘9", "Go to workspace"],
      ["⌘O", "Open workspace in editor"], ["⌘,", "Settings"], ["⌘/", "Keyboard shortcuts"],
      ["⌘T", "New chat"], ["⌘W", "Close chat"], ["⇧⌘[  ⇧⌘]", "Previous / next chat"], ["⌘F", "Find in chat"],
      ["↩", "Send (queues while the agent works)"], ["⌘↩  ⌃↩", "Stop and send now, where offered"], ["⇧↩", "New line"], ["Esc", "Stop the agent"], ["⇧⇥", "Turn Plan on or off"], ["⇧⌘/", "Cycle effort"], ["⇧⌘E", "Toggle fast mode"],
      ["@  /", "Mention a file / run a command"], ["↑  ↓", "Earlier prompts"], ["⌘V", "Paste an image"],
      ["↑ ↓  j k", "Next / previous file"], ["V", "Mark file as viewed"],
    ], is);
    assert.doesNotMatch(doc.body.outerHTML, /⌘0|Open Root/, is);
    // The key is the browser's.
    await press("0");
    assert.notEqual(s().page, "root");
  }));

test("the web's command list has Root only while it is on, and without a key", () =>
  eachRoot(async (is) => {
    assert.equal(rootButton()?.title, is === "on" ? "Root" : undefined, "the sidebar's button");
    await press("k");
    const entries = [...doc.querySelectorAll(".fixed.inset-0 [data-index]")];
    assert.ok(entries.some((b) => /Home: all workspaces/.test(b.textContent)), "the list is there");
    const root = entries.filter((b) => /root/i.test(b.textContent));
    assert.deepEqual(root.map((b) => b.textContent), is === "on" ? ["Root: ask about all chats"] : [], is);
    assert.doesNotMatch(doc.body.outerHTML, /⌘0/, is);
    assert.ok(entries.some((b) => b.textContent === "Settings⌘,"), "the others keep theirs");
    if (is !== "on") return;
    await click(root[0]);
    assert.equal(s().page, "root");
  }));
