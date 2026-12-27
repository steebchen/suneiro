import assert from "node:assert/strict";
import { APP, browserTest, inApp, notice, openChat, REFRESH, refusal, settled, signInPage } from "./webAccounts.mjs";

// Web: a tab whose session becomes another account's, because another tab signed in. Nothing typed for the first
// account may go out as the other one. Through boot.ts and main.tsx, with the app's own store and a cloud for each account.
const TO_SWITCH = "To use another account, sign out first.";
const switched = (to) => `This tab switched to ${to}. Messages you hadn't sent were removed from this tab. ${TO_SWITCH}`;
const SWITCHED = switched("another account, because this browser is now signed in to it");
const SWITCHED_TO = (email) => switched(`${email}, because this browser is now signed in to that account`);

/** Everything a browser keeps for the page after this one. */
const kept = (tab, b) => [tab, b.local].flatMap((store) => [...Array(store.length)].map((_, i) => `${store.key(i)}=${store.getItem(store.key(i))}`)).join("\n");
/** Another tab signed in as `account`: from now on the cookie is that account's, and the token of A is refused. */
const signInElsewhere = (b, account = "user_c") => {
  b.session = account;
  b.ended.add("user_a");
};

/** The tab gave A up and loads again as C. Nothing of A went out with C's token or is left behind. */
async function movedToC(b, { tab, p, s }, words, text = SWITCHED) {
  await p.until("the tab loads again", () => p.reloads() > 0);
  await settled(300);
  assert.equal(p.reloads(), 1);
  for (const word of words) assert.ok(!p.text().includes(word), p.text());
  assert.ok(!p.doc.querySelector("main"));
  assert.deepEqual([s().drafts, s().sentDrafts, s().attachments, s().newTaskDraft], [{}, {}, {}, null]);
  // What a browser does before the page goes.
  p.doc.defaultView.dispatchEvent(new p.doc.defaultView.Event("pagehide"));
  assert.ok(!b.asked.includes("user_c"), "this page never uses the other account's token");
  for (const word of words) assert.ok(!kept(tab, b).includes(word), kept(tab, b));

  const next = await b.visit(tab, APP);
  await inApp(next);
  await next.until("which account it is", () => notice(next)?.textContent);
  assert.equal(notice(next).textContent, text);
  assert.equal(next.auth().subject, "user_c");
  await settled(300);
  for (const word of words) assert.ok(!next.text().includes(word), next.text());
  const asC = b.requests.filter((r) => r.account === "user_c");
  assert.ok(asC.length > 0);
  assert.deepEqual(asC.filter((r) => r.method !== "GET"), []);
  assert.equal(b.cloudOf("user_c").tasks.size, 0);
  assert.equal(next.reloads(), 0);

  // Said once.
  next.button("Close this message").click();
  await next.until("the message is gone", () => !notice(next));
  const later = await b.visit(tab, APP);
  await inApp(later);
  await settled();
  assert.ok(!notice(later));
}

browserTest(
  "another account while a chat is open: the tab drops everything of the first one and says which it is on",
  async (b) => {
    const chat = await openChat(b);
    signInElsewhere(b);
    void chat.api.cloudRefresh().catch(() => {});
    await movedToC(b, chat, ["Ada's"], SWITCHED_TO("carl@example.com"));
  },
  { user_a: "ada@example.com", user_c: "carl@example.com" },
);

browserTest("another account while text is typed: in the chat, for a new task, and with an image", async (b) => {
  const chat = await openChat(b);
  const { actions, s, sessionId, api } = chat;
  actions.setDraft(sessionId, "Ada's unsent words");
  actions.setAttachments(sessionId, [await api.saveAttachment("image/png", "iVBORw0KGgo=")]);
  // As kept for a reload or a hosted page.
  chat.p.doc.defaultView.dispatchEvent(new chat.p.doc.defaultView.Event("pagehide"));
  await settled();
  assert.match(kept(chat.tab, b), /Ada's unsent words/);
  chat.tab.setItem("suneiro.web.billingResult", "success");
  signInElsewhere(b);
  await api.cloudRefresh().catch(() => {});
  assert.deepEqual(s().drafts, {});
  await movedToC(b, chat, ["Ada's"]);
});

browserTest("another account while a message is on its way: it is given up, not sent as the other one", async (b) => {
  const chat = await openChat(b);
  signInElsewhere(b);
  await chat.actions.send(chat.sessionId, "Ada's message on its way");
  // It did go out once, as A, and was refused.
  assert.deepEqual(b.requests.filter((r) => r.body.includes("on its way")).map((r) => r.account), ["user_a"]);
  await movedToC(b, chat, ["Ada's"]);
});

browserTest("another account while a message waits for the new token", async (b) => {
  const chat = await openChat(b);
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let asked = false;
  b.answer = async (path) => {
    if (path !== REFRESH) return;
    asked = true;
    await held;
  };
  signInElsewhere(b);
  void chat.api.cloudRefresh().catch(() => {});
  await chat.p.until("the refresh", () => asked);
  const sent = chat.actions.send(chat.sessionId, "Ada's waiting message");
  await settled();
  release();
  await sent;
  b.answer = () => undefined;
  assert.deepEqual(b.requests.filter((r) => r.body.includes("waiting message")), []);
  await movedToC(b, chat, ["Ada's"]);
});

browserTest("another account with messages queued: neither the one whose turn it is nor the next goes out", async (b) => {
  const chat = await openChat(b);
  const { actions, s, sessionId, p } = chat;
  await p.until("the turn's end", () => s().views[sessionId].state !== "running");
  const { useStore } = await p.server.ssrLoadModule("/src/lib/store.ts");
  const queued = ["Ada's queued message", "Ada's second one"].map((text) => ({ text, images: [] }));
  useStore.setState({ views: { ...s().views, [sessionId]: { ...s().views[sessionId], queued } } });
  signInElsewhere(b);
  // What the end of a turn does.
  actions.flushQueue(sessionId);
  await p.until("the tab loads again", () => p.reloads() > 0);
  assert.deepEqual(b.requests.filter((r) => /queued message|second one/.test(r.body)).map((r) => r.account), ["user_a"]);
  assert.deepEqual(s().views[sessionId].queued, []);
  actions.flushQueue(sessionId);
  await movedToC(b, chat, ["Ada's"]);
});

browserTest("another account with a message unconfirmed: sending it again doesn't send it as the other one", async (b) => {
  const chat = await openChat(b);
  const { actions, s, sessionId, cloud } = chat;
  cloud.network.lose = "request";
  cloud.network.noLookup = true;
  await actions.send(sessionId, "Ada's unconfirmed message");
  // The app still has it, for the user to send again.
  await chat.p.until("the message", () => chat.p.text().includes("unconfirmed message") || s().drafts[sessionId]?.includes("unconfirmed message"));
  signInElsewhere(b);
  await actions.send(sessionId, "Ada's unconfirmed message");
  await movedToC(b, chat, ["Ada's"]);
});

for (const [what, state, before] of [
  ["a refused message", "refused", (cloud) => (cloud.capacity.refuse = { status: 429, code: "concurrency_limit", message: "internal", details: {} })],
  ["an unconfirmed message", "unsure", (cloud) => Object.assign(cloud.network, { lose: "request", noLookup: true })],
])
  browserTest(`another account, then "Try again" under ${what}: the button sends nothing as the other one`, async (b) => {
    const chat = await openChat(b);
    const { actions, s, sessionId, cloud, p } = chat;
    before(cloud);
    await actions.send(sessionId, "Ada's message to try again");
    const again = () => p.button("Try again", p.doc.querySelector("[data-send-problem]") ?? p.doc.createElement("i"));
    await p.until("the button", again);
    assert.equal(s().views[sessionId].outgoing.state, state);
    // From here on the cloud would take it.
    cloud.capacity.refuse = undefined;
    cloud.network.noLookup = false;
    signInElsewhere(b);
    const { length } = b.requests;
    again().click();
    await p.until("the tab loads again", () => p.reloads() > 0);
    assert.ok(b.requests.length > length, "the button did ask the cloud");
    assert.deepEqual([...new Set(b.requests.filter((r) => r.body.includes("to try again")).map((r) => r.account))], ["user_a"]);
    await movedToC(b, chat, ["Ada's"]);
  });

browserTest(
  "the account ID decides, not the address",
  async (b) => {
    const chat = await openChat(b);
    // The same account with a new address: only a new token.
    b.emails.user_a = "ada@new.example.com";
    let once = true;
    b.answer = (path) => (path === "/v1/capabilities" && once ? ((once = false), refusal(401, "unauthorized")) : undefined);
    await chat.api.cloudRefresh();
    await settled();
    assert.equal(once, false);
    assert.equal(chat.p.reloads(), 0);
    assert.equal(chat.p.auth().email, "ada@new.example.com");
    assert.ok(chat.p.text().includes("Ada's first request"));
    // Another account with the same address is another account.
    b.emails.user_c = "ada@new.example.com";
    signInElsewhere(b);
    void chat.api.cloudRefresh().catch(() => {});
    await movedToC(b, chat, ["Ada's"], SWITCHED_TO("ada@new.example.com"));
  },
  { user_a: "ada@example.com" },
);

browserTest("signed out elsewhere, then another account: a late request of this page doesn't use it", async (b) => {
  const chat = await openChat(b);
  b.ended.add("user_a");
  b.session = null;
  await chat.api.cloudRefresh().catch(() => {});
  await signInPage(chat.p);
  b.session = "user_c";
  const { webAuth } = await chat.p.server.ssrLoadModule("/src/lib/web/boot.ts");
  await assert.rejects(webAuth.token());
  await movedToC(b, chat, ["Ada's"]);
});

// The other tab says so itself: this one moves at once, although nothing asks for a token and its own still works.
browserTest("another tab signs in as another account while text is typed here", async (b) => {
  const chat = await openChat(b);
  chat.actions.setDraft(chat.sessionId, "Ada's unsent words");
  await b.signsInBeside("user_c");
  await movedToC(b, chat, ["Ada's"]);
});

browserTest("another tab signs in as another account with messages queued here: none goes out", async (b) => {
  const chat = await openChat(b);
  const { s, sessionId, p, actions } = chat;
  await p.until("the turn's end", () => s().views[sessionId].state !== "running");
  const { useStore } = await p.server.ssrLoadModule("/src/lib/store.ts");
  useStore.setState({ views: { ...s().views, [sessionId]: { ...s().views[sessionId], queued: [{ text: "Ada's queued message", images: [] }] } } });
  await b.signsInBeside("user_c");
  await p.until("the tab loads again", () => p.reloads() > 0);
  actions.flushQueue(sessionId);
  await movedToC(b, chat, ["Ada's"]);
  assert.deepEqual(b.requests.filter((r) => r.body.includes("queued message")), []);
});

browserTest("another tab signs in as another account while a message of this one is on its way: it stays Ada's", async (b) => {
  const chat = await openChat(b);
  let arrive;
  const held = new Promise((resolve) => (arrive = resolve));
  let posted = false;
  b.answer = async (path, init) => {
    if (init.method !== "POST" || !path.endsWith("/messages")) return;
    posted = true;
    await held;
  };
  const sent = chat.actions.send(chat.sessionId, "Ada's message on its way");
  await chat.p.until("the message to leave", () => posted);
  await b.signsInBeside("user_c");
  await chat.p.until("the tab loads again", () => chat.p.reloads() > 0);
  arrive();
  await sent;
  b.answer = () => undefined;
  assert.deepEqual(b.requests.filter((r) => r.body.includes("on its way")).map((r) => r.account), ["user_a"]);
  await movedToC(b, chat, ["Ada's"]);
});
