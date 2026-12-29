import assert from "node:assert/strict";
import test from "node:test";
import { webApp } from "./webApp.mjs";

// Web: the user's own Claude for Suneiro Cloud's Root. "Your AI plans" in the settings, what becomes of the token or key that is pasted there,
// and who pays for each model. The real store, transport and screens on the in-memory service (fakeRoot.ts). No real token or key is in here.
// Compare elements with ===: printing one in a failed assertion takes minutes.
const app = await webApp({ width: 390, height: 844 });
const { s, act, actions, api, fake, settle, until, text, $, button, doc, win } = app;
const { fakeRoot, ROOT_MODELS, CLAUDE_MODELS, CONNECT_CLAUDE } = await app.load("/src/dev/fakeRoot.ts");
test.after(() => app.stop());
// Without a size the virtual transcript has no rows.
for (const [name, large, small] of [["offsetHeight", 5000, 40], ["offsetWidth", 390, 390]])
  Object.defineProperty(win.HTMLElement.prototype, name, { configurable: true, get() { return /overflow/.test(this.className) ? large : small; } });

/** Of the form that the service asks for, and made up. */
const TOKEN = "sk-ant-oat-made-up-for-this-test-4711";
const KEY = "sk-ant-api-made-up-for-this-test-4711";
const OTHER = "sk-ant-oat-another-made-up-one-4712";
/** What both have, so that not even a part of one stays. */
const SECRET = "made-up-for-this-test";
const [FLASH] = ROOT_MODELS;
const [LARGE, SMALL] = CLAUDE_MODELS;
const PATH = "/v1/root/claude";
const TOKEN_HELP = "Run claude setup-token in your Terminal and paste the token here. Use a separate Claude account: Anthropic may block accounts whose tokens are used in other apps.";
const KEY_HELP = "A key costs money at Anthropic. Set a spending limit there first.";
const NOT_ACCEPTED = "Claude didn't accept this connection. Connect it again, or choose another model for Root.";
const ENDED = "Your Claude connection has ended. Connect it again.";
const NOT_WHOLE = "This is not a whole Anthropic API key or a whole token of claude setup-token. Copy it again.";
const UNAVAILABLE = "Claude connections are not available right now. Try again later.";
const UNCONFIRMED = "Suneiro Cloud didn't confirm this. Check your connection and try again.";
let runs = 1300;

/** The app with Root open. `allowed`: the account may connect Claude. `root` false: it starts without Root. */
async function run({ allowed = true, root = true, before }, body) {
  app.clearStorage();
  const p = fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("active") });
  const service = fakeRoot(p, () => "Hello.", undefined, { atOnce: true, claude: allowed });
  const r = {
    p, ...service,
    /** Every request of the app, whole. */
    log: [],
    lost: null,
    /** The next request of this method about Claude doesn't arrive (`request`), or its answer doesn't (`answer`). */
    lose: (method, what) => (r.lost = { method, what }),
    /** What the answers about Claude wait for. */
    hold: null,
    offline: false,
    fetch: async (url, init = {}) => {
      const { pathname } = new URL(String(url));
      const method = (init.method ?? "GET").toUpperCase();
      r.log.push({ method, path: pathname, url: String(url), headers: { ...init.headers }, body: init.body ?? null });
      if (r.offline) throw new TypeError("Failed to fetch");
      if (pathname !== PATH) return service.fetch(url, init);
      const cut = r.lost?.method === method ? r.lost.what : null;
      if (cut) r.lost = null;
      if (cut === "request") throw new TypeError("Failed to fetch");
      const answer = await service.fetch(url, init);
      if (r.hold) await r.hold;
      if (cut === "answer") throw new TypeError("Failed to fetch");
      return answer;
    },
    asked: (method) => r.log.filter((x) => x.path === PATH && x.method === method),
  };
  await before?.(r);
  const said = [];
  const real = {};
  for (const level of ["log", "info", "warn", "error", "debug"]) (real[level] = console[level]), (console[level] = (...args) => void said.push(args.map(String).join(" ")));
  try {
    await app.open(p.endpoint, r.fetch);
    if (root) await until("Root", () => s().sessions.root && s().rootModels);
    else assert.ok(!s().sessions.root);
    await body(r);
    assert.ok(!said.join("\n").includes(SECRET), "the console never has it");
  } finally {
    Object.assign(console, real);
    await app.close();
  }
}
const connected = (kind = "plan_token", state = "connected") => (r) => void (r.cloud.claude = { kind, addedAt: "2026-12-20T10:00:00.000Z", state });
const click = (el, what = "what to click") => (assert.ok(el, `${what} isn't there`), app.click(el));
const plans = () => $("main section[data-ai-plans]");
const page = () => $("main [data-claude-panel]");
const field = () => $("main section[data-ai-plans] input[type=password]");
const alertIn = (el) => text(el?.querySelector("[role=alert]"));
const radio = (name) => [...page().querySelectorAll("label")].find((l) => text(l) === name)?.querySelector("input[type=radio]");
const openSettings = () => act(async () => actions.openSettings());
const openPage = async () => {
  await openSettings();
  await until("the page", page);
};
const openRoot = async () => {
  await act(async () => actions.openRoot());
  await until("its chat", () => s().views.root?.loaded && s().views.root.cloudConnection?.taskId && $("[data-composer]"));
};
const type = (el, value) =>
  act(async () => {
    assert.ok(el, "no field to type in");
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value").set.call(el, value);
    el.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
const save = async (kind = "Claude plan token", secret = kind === "Anthropic API key" ? KEY : TOKEN) => {
  await click(radio(kind), kind);
  await type(field(), secret);
  await click(button("Save", page()), "Save");
};
const date = (iso) => new Date(iso).toLocaleDateString(undefined, { dateStyle: "medium" });
const plain = (words) => assert.doesNotMatch(words, /phantom|ploy|raw server|HTTP|_/i);

/** Whether this text is anywhere in what the page keeps: the store, or the transport. */
function holds(root, wanted) {
  const seen = new Set();
  const all = [root];
  while (all.length) {
    const x = all.pop();
    if (typeof x === "string" && x.includes(wanted)) return true;
    if (!x || typeof x !== "object" || seen.has(x) || x instanceof win.Node) continue;
    seen.add(x);
    if (x instanceof Map) all.push(...x.keys(), ...x.values());
    else if (x instanceof Set) all.push(...x);
    else all.push(...Object.keys(x), ...Object.values(x));
  }
  return false;
}
function nowhere(r, wanted = SECRET) {
  assert.ok(!doc.documentElement.outerHTML.includes(wanted), "in the page");
  for (const input of doc.querySelectorAll("input, textarea")) assert.ok(!input.value.includes(wanted), "in a field");
  assert.ok(!app.stored().includes(wanted), "in the browser's storage");
  assert.ok(!win.location.href.includes(wanted), "in the address");
  assert.ok(!holds(s(), wanted), "in the store");
  assert.ok(!holds(app.transport(), wanted), "in the transport");
  const requests = r.log.filter((x) => JSON.stringify(x).includes(wanted));
  assert.deepEqual(requests.map((x) => `${x.method} ${x.path}`), ["PUT /v1/root/claude"], "in one request only");
  const [{ body, ...rest }] = requests;
  assert.ok(!JSON.stringify(rest).includes(wanted), "only in its body");
}

// ---- Who sees it ----

test("an account that may not connect Claude sees nothing of it", () =>
  run({ allowed: false }, async (r) => {
    await openSettings();
    await until("asked", () => r.asked("GET").length === 1);
    await settle(30);
    assert.ok(!page());
    assert.match(text(plans()), /Suneiro AI Gateway/);
    assert.doesNotMatch(text($("main")), /Claude|Anthropic|Codex|ChatGPT/);
    await openRoot();
    assert.doesNotMatch(text($("main")), /Claude|Anthropic/);
  }));

test("without Root and without a connection nothing shows, also when it can't be read", () =>
  run({ root: false, before: (r) => (r.cloud.off = true) }, async (r) => {
    await openSettings();
    await settle(60);
    assert.ok(!plans());
    await act(async () => actions.openSettings(false));
    r.cloud.refuse.claudeRead = { status: 503, code: "cloud_unavailable" };
    await openSettings();
    await settle(60);
    assert.ok(!page());
    assert.equal(s().toast, null);
    assert.doesNotMatch(text($("main")), /Claude|Anthropic|Codex|ChatGPT/);
  }));

test("not known whether the account may: nothing shows, unless Root's models say so", async () => {
  const before = (r) => void (r.cloud.refuse.claudeRead = { status: 503, code: "cloud_unavailable" });
  await run({ allowed: false, before: (r) => { const { fetch } = r; r.fetch = (url, init) => (new URL(String(url)).pathname === PATH ? (r.log.push({ method: "GET", path: PATH }), Promise.reject(new TypeError("Failed to fetch"))) : fetch(url, init)); } }, async (r) => {
    await openSettings();
    await until("asked", () => r.asked("GET").length === 1);
    await settle(30);
    assert.ok(!page());
  });
  await run({ before }, async (r) => {
    await openPage();
    await until("told", () => alertIn(page()));
    assert.equal(alertIn(page()), "Suneiro Cloud can't be reached right now. Try again in a moment.");
    assert.ok(!field() && !radio("Claude plan token"), "nothing to paste into before anyone knows what is there");
    r.cloud.refuse = {};
    let go;
    r.hold = new Promise((done) => (go = done));
    await click(button("Try again", page()));
    await until("asked again", () => r.asked("GET").length === 2);
    assert.ok(page(), "the page stays meanwhile");
    await act(async () => go());
    await until("the choice", () => radio("Claude plan token"));
    assert.equal(alertIn(page()), null);
  });
});

test("the service has no place for connections: the account may, so the page says it", () =>
  run({ before: (r) => ((r.cloud.claudeModels = false), (r.cloud.refuse.claudeRead = { status: 503, code: "root_claude_unavailable" })) }, async () => {
    await openPage();
    assert.equal(alertIn(page()), UNAVAILABLE);
    assert.ok(!field());
  }));

// ---- Connect and disconnect ----

for (const [name, kind, secret, help, payer] of [
  ["Claude plan token", "plan_token", TOKEN, TOKEN_HELP, "your Claude plan"],
  ["Anthropic API key", "api_key", KEY, KEY_HELP, "your Anthropic key"],
])
  test(`${name}: pasted once, saved, and gone from the page; then only what it is, since when, its state and Disconnect`, () =>
    run({}, async (r) => {
      await openPage();
      assert.match(text(plans()), /^Your AI plans/);
      assert.ok(!field(), "first the choice");
      assert.ok(![...page().querySelectorAll("input[type=radio]")].some((x) => x.checked), "nothing is chosen for the user");
      await click(radio(name));
      assert.ok(text(page()).includes(help));
      assert.ok(!text(page()).includes(help === KEY_HELP ? TOKEN_HELP : KEY_HELP));
      assert.equal(field().autocomplete, "off");
      assert.ok(button("Save", page()).disabled, "nothing to save yet");
      await type(field(), "   ");
      assert.ok(button("Save", page()).disabled);
      await type(field(), `  ${secret}\n`);
      assert.ok(!doc.documentElement.outerHTML.includes(SECRET), "not even as an attribute while it is typed");
      await click(button("Save", page()));
      await until("connected", () => button("Disconnect", page()));
      const [put, ...more] = r.asked("PUT");
      assert.equal(more.length, 0);
      assert.deepEqual(JSON.parse(put.body), { kind, secret });
      const about = text($("[data-claude]"));
      assert.equal(about, `${name} Added ${date(r.cloud.claude.addedAt)} · Connected`);
      assert.ok(!field() && !radio(name));
      assert.ok(button("Disconnect", page()));
      nowhere(r);
      plain(text(page()));

      // The choice of the model knows it at once.
      await until("the models", () => s().rootModels.models.some((m) => m.id === LARGE.id && m.payer));
      await openRoot();
      await click($("main button[aria-haspopup=menu][aria-label^='Model:']"));
      assert.ok([...$("[role=menu]").querySelectorAll("[role^=menuitem]")].map(text).includes(`${LARGE.name} · ${payer}`));

      // After a reload the service says what is there, and never the secret.
      await app.close();
      await app.open(r.p.endpoint, r.fetch);
      await until("Root", () => s().sessions.root);
      await openPage();
      await until("still connected", () => text($("[data-claude]")) === about);
      nowhere(r);

      await click(button("Disconnect", page()));
      await until("the choice again", () => radio(name));
      assert.equal(r.cloud.claude, null);
      assert.equal(r.asked("DELETE").length, 1);
      assert.ok(!$("[data-claude]"));
      assert.ok(!field(), "nothing is chosen for the user");
      await until("the models", () => s().rootModels.models.at(-1).connect);
      nowhere(r);
    }));

test("a second click while it is saved sends nothing", () =>
  run({}, async (r) => {
    await openPage();
    let go;
    r.hold = new Promise((done) => (go = done));
    await save();
    await until("sent", () => r.asked("PUT").length === 1);
    assert.equal(field().value, "", "gone from the field as soon as it is sent");
    await act(async () => field().form.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true })));
    await settle(20);
    assert.equal(r.asked("PUT").length, 1);
    await act(async () => go());
    r.hold = null;
    await until("connected", () => button("Disconnect", page()));
    assert.equal(r.asked("PUT").length, 1);
  }));

for (const [state, sentence] of [["not_accepted", NOT_ACCEPTED], ["ended", ENDED]])
  test(`a connection that is ${state}: its sentence, and the way to connect it again`, () =>
    run({ before: connected("api_key", state) }, async (r) => {
      await openPage();
      await until("the sentence", () => text(page()).includes(sentence));
      assert.equal(text($("[data-claude]")), `Anthropic API key Added ${date("2026-12-20T10:00:00.000Z")}`);
      assert.ok(button("Disconnect", page()));
      assert.ok(radio("Anthropic API key").checked, "the kind it was");
      await save("Claude plan token");
      await until("connected", () => /Connected$/.test(text($("[data-claude]"))));
      assert.match(text($("[data-claude]")), /^Claude plan token/);
      assert.ok(!text(page()).includes(sentence) && !field());
      assert.equal(r.asked("DELETE").length, 0, "the new one takes its place");
      nowhere(r);
    }));

test("saved, but Claude doesn't accept it: the page says so at once", () =>
  run({}, async (r) => {
    r.cloud.claudeState = "not_accepted";
    await openPage();
    await save();
    await until("the sentence", () => text(page()).includes(NOT_ACCEPTED));
    assert.ok(field() && !field().value);
    nowhere(r);
  }));

// ---- What goes wrong ----

for (const [what, refusal, sentence] of [
  ["Claude refuses it", { status: 409, code: "claude_refused" }, NOT_ACCEPTED],
  ["it has ended", { status: 409, code: "claude_reconnect" }, ENDED],
  ["Claude can't be reached", { status: 503, code: "claude_unreachable" }, "Claude can't be reached right now. Ask again in a moment."],
  ["it isn't whole", { status: 400, code: "invalid_claude_connection" }, NOT_WHOLE],
  ["the service has no place for it", { status: 503, code: "root_claude_unavailable" }, UNAVAILABLE],
  ["the account has no room", { status: 507, code: "storage_pressure" }, "Suneiro Cloud can't store anything new right now. Try again later."],
  ["the service says something new", { status: 400, code: "a_new_code" }, "Suneiro Cloud didn't take this. Check it, then paste it again."],
  ["the sign-in may not", { status: 403, code: "forbidden" }, "Your sign-in isn't allowed to do that."],
  ["too many tries", { status: 429, code: "rate_limited" }, "Too many requests. Wait a minute, then try again."],
  ["the service has a fault", { status: 500, code: "internal_error" }, UNCONFIRMED],
])
  test(`refused, because ${what}: a sentence of ours, nothing of the provider's, and the field is empty`, () =>
    run({}, async (r) => {
      r.cloud.refuse.claude = { ...refusal, message: `raw server words: invalid x-api-key ${SECRET}` };
      await openPage();
      await save();
      await until("told", () => alertIn(page()));
      assert.equal(alertIn(page()), sentence);
      assert.equal(field().value, "");
      assert.ok(button("Save", page()).disabled);
      assert.doesNotMatch(text(doc.body), /x-api-key|raw server|a_new_code/);
      nowhere(r);
      r.cloud.refuse = {};
      await settle(30);
      assert.equal(r.asked("PUT").length, 1, "never again by itself");
      await save("Claude plan token", OTHER);
      await until("connected", () => button("Disconnect", page()));
      assert.equal(alertIn(page()), null);
    }));

test("a key in place of a token, and one that is cut off: not saved, and the page says what to do", () =>
  run({}, async (r) => {
    await openPage();
    for (const wrong of [KEY, "sk-ant-oat-short"]) {
      await save("Claude plan token", wrong);
      await until("told", () => alertIn(page()) === NOT_WHOLE);
      assert.equal(field().value, "");
      assert.equal(r.cloud.claude, null);
      await type(field(), "s");
      assert.equal(alertIn(page()), null, "gone with the next try");
    }
  }));

test("saved, but the answer is lost: what the service has counts, and nothing is sent twice", () =>
  run({}, async (r) => {
    await openPage();
    r.lose("PUT", "answer");
    await save();
    await until("connected", () => button("Disconnect", page()));
    assert.equal(alertIn(page()), null);
    assert.equal(r.asked("PUT").length, 1);
    nowhere(r);
  }));

test("it never got there: the page says that nobody confirmed it", () =>
  run({}, async (r) => {
    await openPage();
    r.lose("PUT", "request");
    await save();
    await until("told", () => alertIn(page()) === UNCONFIRMED);
    assert.equal(field().value, "");
    assert.equal(r.cloud.claude, null);
    r.offline = true;
    await save("Claude plan token", OTHER);
    await until("told again", () => r.asked("PUT").length === 2 && alertIn(page()) === UNCONFIRMED);
    assert.ok(radio("Claude plan token"), "the page stays");
  }));

test("disconnect: refused, lost, and gone already", () =>
  run({ before: connected() }, async (r) => {
    await openPage();
    r.cloud.refuse.claude = { status: 409, code: "root_busy" };
    await click(button("Disconnect", page()));
    await until("told", () => alertIn(page()) === "Root is still working on something. Try again in a moment.");
    assert.ok($("[data-claude]"), "it is still there");
    r.cloud.refuse = {};
    r.lose("DELETE", "request");
    await click(button("Disconnect", page()));
    await until("told", () => alertIn(page()) === UNCONFIRMED);
    assert.ok($("[data-claude]"));
    r.lose("DELETE", "answer");
    await click(button("Disconnect", page()));
    await until("gone", () => !$("[data-claude]"));
    assert.equal(alertIn(page()), null);
    // Another tab was faster.
    await save();
    await until("connected", () => button("Disconnect", page()));
    r.cloud.claude = null;
    await click(button("Disconnect", page()));
    await until("gone", () => !$("[data-claude]"));
    assert.equal(alertIn(page()), null);
  }));

test("the account may no longer: the page goes", () =>
  run({}, async (r) => {
    await openPage();
    r.cloud.claudeAllowed = false;
    await save();
    await until("gone", () => !page());
    assert.equal(s().toast.text, "Connecting Claude isn't available for your account.");
    assert.equal(s().page, "settings");
    nowhere(r);
  }));

// ---- Root isn't there for it ----

const NOT_IN_USE = "This connection is stored but not used, and you can remove it.";
const ADDED = "2026-12-20T10:00:00.000Z";
/** The page has the connection, that nobody uses it, and the way to remove it. Nothing else. */
const isOutOfUse = (kind) => {
  assert.equal(text(page()), `${kind} Added ${date(ADDED)}${NOT_IN_USE}Disconnect`);
  assert.ok(!page().querySelector("form, input, [role=alert]"), "nothing to connect again with");
};
const OUT_OF_USE = {
  "Root is off for the account": { root: false, before: (r) => (r.cloud.off = true) },
  "the account is off the list": { allowed: false },
  "the service has no key": { before: (r) => (r.cloud.claudeKey = false) },
};
for (const [what, { before, ...options }] of Object.entries(OUT_OF_USE))
  for (const [state, kind, name] of [["connected", "api_key", "Anthropic API key"], ["not_accepted", "plan_token", "Claude plan token"], ["ended", "plan_token", "Claude plan token"]])
    test(`${what}, and a connection is stored (${state}): it says that nobody uses it, and it can be removed`, () =>
      run({ ...options, before: (r) => (before?.(r), connected(kind, state)(r)) }, async (r) => {
        await openPage();
        isOutOfUse(name);
        await click(button("Disconnect", page()));
        await until("gone", () => !page());
        assert.equal(r.cloud.claude, null);
        assert.equal(r.asked("DELETE").length, 1);
        assert.equal(s().toast, null, "without an error");
        assert.equal(s().page, "settings");
        assert.doesNotMatch(text($("main")), /Claude|Anthropic|Codex|ChatGPT/);
      }));

test("out of use, and disconnecting it: refused, lost, and gone already", () =>
  run({ root: false, before: (r) => ((r.cloud.off = true), connected("api_key")(r)) }, async (r) => {
    await openPage();
    r.cloud.refuse.claude = { status: 429, code: "rate_limited" };
    await click(button("Disconnect", page()));
    await until("told", () => alertIn(page()) === "Too many requests. Wait a minute, then try again.");
    r.cloud.refuse = {};
    r.lose("DELETE", "request");
    await click(button("Disconnect", page()));
    await until("told", () => alertIn(page()) === UNCONFIRMED);
    assert.ok($("[data-claude]"), "it is still there");
    r.lose("DELETE", "answer");
    await click(button("Disconnect", page()));
    await until("gone", () => !page());
    assert.equal(s().toast, null);
    // Another tab was faster: the service answers 404 then.
    connected("api_key")(r);
    await act(async () => actions.openSettings(false));
    await openPage();
    r.cloud.claude = null;
    await click(button("Disconnect", page()));
    await until("gone", () => !page());
    assert.equal(s().toast, null);
  }));

test("Root goes and comes back while the page is open: the page follows", () =>
  run({ before: connected("plan_token", "ended") }, async (r) => {
    await openPage();
    assert.ok(text(page()).includes(ENDED) && field());
    r.cloud.off = true;
    await until("no Root", () => !s().sessions.root);
    await until("out of use", () => page() && text(page()).includes(NOT_IN_USE));
    isOutOfUse("Claude plan token");
    r.cloud.off = false;
    await act(async () => actions.loadCloudRoot());
    await until("Root", () => s().sessions.root);
    await until("in use", () => page() && text(page()).includes(ENDED));
    assert.ok(field());
    assert.ok(!text(page()).includes(NOT_IN_USE));
  }));

test("off the list while it is connected again: what is stored stays removable", () =>
  run({ before: connected("plan_token", "ended") }, async (r) => {
    await openPage();
    r.cloud.claudeAllowed = false;
    // Refused, and nobody can say what is stored now: the page keeps what it knows.
    r.cloud.refuse.claudeRead = { status: 503, code: "cloud_unavailable" };
    await save();
    await until("told", () => s().toast?.text === "Connecting Claude isn't available for your account.");
    assert.ok(button("Disconnect", page()));
    nowhere(r);
    r.cloud.refuse = {};
    await save("Claude plan token", OTHER);
    await until("out of use", () => page() && text(page()).includes(NOT_IN_USE));
    isOutOfUse("Claude plan token");
    assert.equal(s().toast.text, "Connecting Claude isn't available for your account.");
    nowhere(r, OTHER);
  }));

test("a service from before `inUse`: without Root, or off the list, there is no page", async () => {
  const old = (r) => ((r.cloud.claudeAnytime = false), connected()(r));
  for (const options of [{ root: false, before: (r) => ((r.cloud.off = true), old(r)) }, { allowed: false, before: old }])
    await run(options, async () => {
      await openSettings();
      await settle(60);
      assert.ok(!page());
      assert.equal(s().toast, null);
    });
  await run({ before: old }, async (r) => {
    await openPage();
    assert.match(text($("[data-claude]")), /Connected$/);
    // Taken off the list while the page is open.
    r.cloud.claudeAllowed = false;
    await click(button("Disconnect", page()));
    await until("gone", () => !page());
    assert.equal(s().toast.text, "Connecting Claude isn't available for your account.");
  });
});

test("signed out while it is saved: the next account sees nothing of it", () =>
  run({}, async (r) => {
    await openPage();
    let go;
    r.hold = new Promise((done) => (go = done));
    await save();
    await until("sent", () => r.asked("PUT").length === 1);
    await act(async () => void (await api.cloudSignOut()));
    await act(async () => go());
    await settle(30);
    assert.ok(!page());
    assert.ok(!doc.documentElement.outerHTML.includes(SECRET) && !app.stored().includes(SECRET) && !holds(s(), SECRET) && !holds(app.transport(), SECRET));
  }));

test("Settings preserves Gateway Luna, persists explicit Claude selection and requires an explicit return after disconnect", () =>
  run({ before: (r) => {
    r.cloud.models = [{ id: "gpt-6-luna", name: "GPT-6 Luna" }, FLASH];
    r.cloud.model = "gpt-6-luna";
  } }, async (r) => {
    const selected = () => text(plans().querySelector('[aria-pressed="true"]'));
    const changes = () => r.log.filter((x) => x.method === "PATCH" && x.path === "/v1/root").map((x) => JSON.parse(x.body).model);
    await openPage();
    assert.match(text(plans()), /Suneiro AI GatewayDefault.*Claude Optional/);
    assert.doesNotMatch(text(plans()), /Codex|ChatGPT|Phantom/i);
    assert.equal(selected(), "GPT-6 Luna");
    await save();
    await until("Claude model", () => button(LARGE.name, page()));
    assert.equal(selected(), "GPT-6 Luna");
    assert.deepEqual(changes(), []);
    await click(button(LARGE.name, page()));
    await until("chosen", () => selected() === LARGE.name);
    await app.close();
    await app.open(r.p.endpoint, r.fetch);
    await until("restored", () => s().rootModels?.model.id === LARGE.id);
    await openPage();
    assert.equal(selected(), LARGE.name);
    await click(button("Disconnect", page()));
    await until("unavailable", () => !s().rootModels.offered);
    assert.ok(!plans().querySelector('[aria-pressed="true"]'));
    assert.match(text(plans()), /won’t switch automatically/);
    assert.deepEqual(changes(), [LARGE.id]);
    await click(button("GPT-6 Luna", plans()));
    await until("back on Gateway", () => selected() === "GPT-6 Luna");
    assert.deepEqual(changes(), [LARGE.id, "gpt-6-luna"]);
    nowhere(r);
  }));

// ---- Who pays ----

const picker = () => $("main button[aria-haspopup=menu][aria-label^='Model:']");
const choices = () => [...$("[role=menu][aria-label=\"Choose Root's model\"]").querySelectorAll("[role^=menuitem]")];
/** What the message box says about the model. */
const box = () => text($("main [data-root-model]")?.parentElement);

test("before a connection: Claude leads to the page, and nothing is chosen", () =>
  run({}, async (r) => {
    await openRoot();
    assert.equal(box(), `${FLASH.name} · included in Suneiro Cloud`);
    assert.equal(picker().getAttribute("aria-label"), `Model: ${FLASH.name} · included in Suneiro Cloud`);
    await click(picker());
    assert.deepEqual(choices().map(text), [...ROOT_MODELS.map((m) => `${m.name} · included in Suneiro Cloud`), `${CONNECT_CLAUDE.name} · connect Claude`]);
    await click(choices().at(-1));
    await until("the page", () => s().page === "settings" && page());
    await until("the keyboard is there", () => doc.activeElement === plans().querySelector("h3"));
    assert.equal(r.log.filter((x) => x.method === "PATCH").length, 0);
    assert.equal(r.cloud.model, FLASH.id);
    // Only this way in moves the page.
    await openRoot();
    await openPage();
    await settle(20);
    assert.ok(doc.activeElement !== plans().querySelector("h3"));
  }));

test("the message box says who pays, for every kind of payer", () =>
  run({ before: connected() }, async (r) => {
    await openRoot();
    const pick = async (model, payer) => {
      await click(picker());
      await click(choices().find((c) => text(c) === `${model.name} · ${payer}`), `${model.name} · ${payer}`);
      await until(payer, () => r.cloud.model === model.id && box() === `${model.name} · ${payer}`);
    };
    await pick(LARGE, "your Claude plan");
    await pick(FLASH, "included in Suneiro Cloud");
    r.cloud.claude.kind = "api_key";
    await pick(ROOT_MODELS[1], "included in Suneiro Cloud");
    await pick(SMALL, "your Anthropic key");
    // One that this app doesn't know is never called included.
    r.cloud.models[0] = { ...FLASH, payer: "someone_new" };
    await pick(ROOT_MODELS[1], "included in Suneiro Cloud");
    await pick(FLASH, "not included in Suneiro Cloud");
    plain(box());
  }));

test("one model and no menu: it says who pays, too", () =>
  run({ allowed: false, before: (r) => void r.cloud.models.splice(1) }, async () => {
    await openRoot();
    assert.ok(!picker());
    assert.equal(box(), `${FLASH.name} · included in Suneiro Cloud`);
  }));

test("Root's Claude model without its connection: the notice says what is missing, and the text stays", () =>
  run({ before: (r) => (connected()(r), (r.cloud.model = LARGE.id)) }, async (r) => {
    await openRoot();
    await until("Claude", () => box() === `${LARGE.name} · your Claude plan`);
    r.cloud.claude.state = "ended";
    await type($("[data-composer]"), "What needs me?");
    await act(async () => void $("[data-composer]").dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    await until("told", () => $("[data-model-gone]"));
    const notice = $("[data-model-gone]");
    assert.equal(text(notice.querySelector("p")), `${LARGE.name} needs your Claude connection. Connect Claude again, or choose another model to go on.`);
    assert.equal($("[data-composer]").value, "What needs me?");
    assert.doesNotMatch(box(), /included|your Claude plan/, "nobody pays for a model that can't answer");
    assert.deepEqual([...notice.querySelectorAll("button")].map(text), ["Connect Claude", ...ROOT_MODELS.map((m) => `${m.name} · included in Suneiro Cloud`)]);
    await click(button("Connect Claude", notice));
    await until("the page", () => page() && text(page()).includes(ENDED));
    await save();
    await until("connected", () => /Connected$/.test(text($("[data-claude]"))));
    await openRoot();
    await until("it goes on", () => !$("[data-model-gone]") && box() === `${LARGE.name} · your Claude plan`);
    assert.equal($("[data-composer]").value, "What needs me?");
    assert.ok(!r.events.some((e) => e.type === "user_message"), "never by itself");
  }));

const sayWithout = async (r) => {
  await type($("[data-composer]"), "What needs me?");
  await act(async () => void $("[data-composer]").dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
  await until("told", () => $("[data-model-gone]") && $("main [data-root-line]") && r.events.some((e) => e.type === "model_unavailable"));
};
const lines = () => [...doc.querySelectorAll("main [data-root-line]")].map(text);
const NEEDS = `${LARGE.name} needs your Claude connection.`;
const NOT_OFFERED = `${LARGE.name} is no longer offered in Suneiro Cloud.`;

for (const state of ["ended", "not_accepted", "disconnected"])
  test(`the line in the chat when Claude is ${state}: the model needs the connection, also once it is back`, () =>
    run({ before: (r) => (connected()(r), (r.cloud.model = LARGE.id)) }, async (r) => {
      await openRoot();
      if (state === "disconnected") r.cloud.claude = null;
      else r.cloud.claude.state = state;
      await sayWithout(r);
      assert.deepEqual(lines(), [NEEDS]);
      assert.doesNotMatch(text($("main")), /no longer offered/);
      // Find in chat finds what is there to see.
      await act(async () => void win.dispatchEvent(new win.KeyboardEvent("keydown", { key: "f", metaKey: true, bubbles: true })));
      const find = $("[placeholder='Find in chat']");
      await type(find, "needs your claude");
      assert.match(text(find.parentElement), /1\/1/);
      await type(find, "no longer offered");
      assert.doesNotMatch(text(find.parentElement), /1\/1/);
      // The line stays when the user has connected Claude again, also after a reload.
      await openPage();
      await save();
      await until("connected", () => /Connected$/.test(text($("[data-claude]"))));
      await openRoot();
      await until("it goes on", () => !$("[data-model-gone]") && box() === `${LARGE.name} · your Claude plan`);
      assert.deepEqual(lines(), [NEEDS]);
      await app.close();
      await app.open(r.p.endpoint, r.fetch);
      await openRoot();
      await until("the line", () => lines().length === 1 && s().rootModels);
      assert.deepEqual(lines(), [NEEDS]);
    }));

/** The app from the start, with what the service has by now. */
const reload = async (r) => {
  await app.close();
  await app.open(r.p.endpoint, r.fetch);
  await openRoot();
  await until("the lines", () => lines().length && s().rootModels);
};
/** Another model, from the notice. */
const goOnWith = async (model) => {
  await click(button(`${model.name} · included in Suneiro Cloud`, $("[data-model-gone]")), model.name);
  await until("chosen", () => !$("[data-model-gone]") && box() === `${model.name} · included in Suneiro Cloud`);
};
const CHANGED = `Model changed to ${FLASH.name}.`;

for (const state of ["ended", "not_accepted", "disconnected"])
  test(`Claude is ${state}, and the user goes on with another model: the line still says that the model needed the connection`, () =>
    run({ before: (r) => (connected()(r), (r.cloud.model = LARGE.id)) }, async (r) => {
      await openRoot();
      if (state === "disconnected") r.cloud.claude = null;
      else r.cloud.claude.state = state;
      await sayWithout(r);
      assert.deepEqual(lines(), [NEEDS]);
      await goOnWith(FLASH);
      await until("the change", () => lines().length === 2);
      assert.deepEqual(lines(), [NEEDS, CHANGED]);
      await reload(r);
      assert.deepEqual(lines(), [NEEDS, CHANGED]);
      // Off the list, nothing of Claude is in Root's models at all.
      r.cloud.claudeAllowed = false;
      await reload(r);
      assert.deepEqual(lines(), [NEEDS, CHANGED]);
      await act(async () => void win.dispatchEvent(new win.KeyboardEvent("keydown", { key: "f", metaKey: true, bubbles: true })));
      await type($("[placeholder='Find in chat']"), "needs your claude");
      assert.match(text($("[placeholder='Find in chat']").parentElement), /1\/1/);
    }));

test("a Claude model that was no longer offered, and is back: the line doesn't turn into one about the connection", () =>
  run({ before: (r) => (connected()(r), (r.cloud.model = LARGE.id)) }, async (r) => {
    await openRoot();
    r.cloud.claudeModels = false;
    await sayWithout(r);
    assert.equal(r.events.find((e) => e.type === "model_unavailable").payload.model.payer, "claude_plan", "the payer alone doesn't say why");
    assert.deepEqual(lines(), [NOT_OFFERED]);
    r.cloud.claudeModels = true;
    await reload(r);
    assert.deepEqual(lines(), [NOT_OFFERED]);
  }));

test("a service that doesn't say who paid: the line goes by the list, as before", () =>
  run({ before: (r) => ((r.cloud.claudeReasons = false), connected()(r), (r.cloud.model = LARGE.id)) }, async (r) => {
    await openRoot();
    r.cloud.claude.state = "ended";
    await sayWithout(r);
    assert.deepEqual(r.events.find((e) => e.type === "model_unavailable").payload, { model: LARGE });
    assert.deepEqual(lines(), [NEEDS]);
    connected()(r);
    await reload(r);
    assert.deepEqual(lines(), [NEEDS]);
    r.cloud.claudeModels = false;
    await reload(r);
    assert.deepEqual(lines(), [NOT_OFFERED]);
  }));

test("a Claude model that is really no longer offered: the line and the notice say that", () =>
  run({ before: (r) => (connected()(r), (r.cloud.model = LARGE.id)) }, async (r) => {
    await openRoot();
    r.cloud.claudeModels = false;
    await sayWithout(r);
    assert.deepEqual(lines(), [NOT_OFFERED]);
    assert.equal(text($("[data-model-gone] p")), `${NOT_OFFERED} Choose another model to go on.`);
    assert.doesNotMatch(text($("main")), /Claude connection/);
  }));

// ---- A plan token in place of a key, and the other way round ----

const PAID = { plan_token: "your Claude plan", api_key: "your Anthropic key" };
const KINDS = { plan_token: "Claude plan token", api_key: "Anthropic API key" };
const PAYER_CHANGED = `Who pays for ${LARGE.name} has changed. Choose it again, or another model, to go on.`;
const patches = (r) => r.log.filter((x) => x.method === "PATCH" && x.path === "/v1/root");
const notice = () => $("main [data-model-gone]");
const pays = (kind) => button(`${LARGE.name} · ${PAID[kind]}`, notice());
/** The chat is on a model that this kind of connection pays. */
const paidBy = (kind) => ({ before: (r) => (connected(kind)(r), (r.cloud.model = LARGE.id)) });

for (const [from, to] of [["plan_token", "api_key"], ["api_key", "plan_token"]])
  test(`${KINDS[to]} in place of the other: the model is still offered, and the user says that it is paid like that from now on`, () =>
    run(paidBy(from), async (r) => {
      await openRoot();
      await until("Claude", () => box() === `${LARGE.name} · ${PAID[from]}`);
      await type($("[data-composer]"), "What needs me?");
      await openPage();
      await click(button("Disconnect", page()));
      await until("the choice", () => radio(KINDS[to]));
      await save(KINDS[to]);
      await until("connected", () => /Connected$/.test(text($("[data-claude]"))));
      await openRoot();
      await until("told", notice);
      assert.equal(text(notice().querySelector("p")), PAYER_CHANGED);
      assert.doesNotMatch(text($("main")), /no longer offered/);
      assert.doesNotMatch(box(), /your|included/, "nobody pays until the user says so");
      assert.deepEqual([...notice().querySelectorAll("button")].map(text), [...ROOT_MODELS.map((m) => `${m.name} · included in Suneiro Cloud`), ...CLAUDE_MODELS.map((m) => `${m.name} · ${PAID[to]}`)]);
      // The menu doesn't say that it is chosen already.
      await click(picker());
      assert.deepEqual(choices().map((c) => c.getAttribute("aria-checked")), choices().map(() => "false"));
      await click(picker());
      assert.equal(patches(r).length, 0, "never by itself");
      await click(pays(to));
      await until("it goes on", () => !notice() && box() === `${LARGE.name} · ${PAID[to]}`);
      assert.deepEqual(patches(r).map((x) => JSON.parse(x.body)), [{ model: LARGE.id }]);
      assert.equal($("[data-composer]").value, "What needs me?");
      assert.ok(!r.events.some((e) => e.type === "user_message"), "nothing is sent by itself");
      await act(async () => void $("[data-composer]").dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
      await until("sent", () => r.events.some((e) => e.type === "user_message"));
    }));

test("changed on another device, and only the message finds out: it comes back, and the notice says why", () =>
  run(paidBy("plan_token"), async (r) => {
    await openRoot();
    connected("api_key")(r);
    await sayWithout(r);
    assert.equal(text(notice().querySelector("p")), PAYER_CHANGED);
    assert.equal($("[data-composer]").value, "What needs me?");
    assert.ok(!$("main [data-send-problem]"), "in one place only");
    assert.doesNotMatch(text($("main")), /no longer offered/);
    await reload(r);
    assert.equal(text(notice().querySelector("p")), PAYER_CHANGED);
  }));

test("a model that is no longer offered, with another payer for the rest: it isn't called a change of the payer", () =>
  run(paidBy("plan_token"), async (r) => {
    await openRoot();
    connected("api_key")(r);
    r.cloud.claudeModels = false;
    await sayWithout(r);
    assert.equal(text(notice().querySelector("p")), `${NOT_OFFERED} Choose another model to go on.`);
  }));

test("the choice of the same model that never arrives: it says so, and is no success", () =>
  run(paidBy("plan_token"), async (r) => {
    connected("api_key")(r);
    let down = false;
    await app.close();
    await app.open(r.p.endpoint, async (url, init) => {
      if (down && init?.method === "PATCH") throw new TypeError("Failed to fetch");
      return r.fetch(url, init);
    });
    await openRoot();
    await until("told", notice);
    down = true;
    await click(pays("api_key"));
    await until("said", () => s().toast);
    assert.match(s().toast.text, /^The model wasn't changed\. Suneiro Cloud can't be reached right now\./);
    assert.equal(text(notice().querySelector("p")), PAYER_CHANGED);
    down = false;
    await click(pays("api_key"));
    await until("it goes on", () => !notice() && box() === `${LARGE.name} · your Anthropic key`);
  }));

test("chosen again in another tab while this one still reads: the notice goes here, too", () =>
  run(paidBy("plan_token"), async (r) => {
    connected("api_key")(r);
    // Holds one answer about Root that is from before the choice.
    let hold = false;
    let go = null;
    await app.close();
    await app.open(r.p.endpoint, async (url, init) => {
      const answer = await r.fetch(url, init);
      if (hold && (init?.method ?? "GET") === "GET" && new URL(String(url)).pathname === "/v1/root") {
        hold = false;
        await new Promise((done) => (go = done));
      }
      return answer;
    });
    await openRoot();
    await until("told", notice);
    hold = true;
    void actions.reconnectCloud("root");
    await until("it reads", () => go);
    const answer = await r.fetch(`${r.p.endpoint}/v1/root`, { method: "PATCH", headers: { Authorization: `Bearer ${fake.FAKE_KEY}`, "Idempotency-Key": crypto.randomUUID() }, body: JSON.stringify({ model: LARGE.id }) });
    assert.ok(answer.ok);
    await settle(50);
    await act(async () => go());
    await until("it goes on", () => !notice() && box() === `${LARGE.name} · your Anthropic key`);
  }));

// ---- In the chat ----

const FAILURES = {
  claude_reconnect: ENDED,
  claude_refused: NOT_ACCEPTED,
  claude_limit_reached: "Your Claude usage limit is reached. Wait until it resets, or choose another model.",
  claude_unreachable: "Claude can't be reached right now. Ask again in a moment.",
  claude_unreadable: "Root's answer could not be read. Ask again.",
  claude_request_refused: "Claude can't answer this request. Ask for less at once, or choose another model for Root.",
  claude_thinking_unsupported: "Root can't use its tools with this Claude model yet. Choose another model for Root.",
};
test("an answer that failed, and a message that was refused: the fixed sentence for each reason", () =>
  run({ before: connected() }, async (r) => {
    await openRoot();
    for (const [code, message] of Object.entries(FAILURES)) {
      r.cloud.fail = { code, message };
      await act(async () => void actions.send("root", `Ask ${code}`));
      await until(code, () => [...doc.querySelectorAll("main [role=alert]")].map(text).includes(message));
    }
    for (const [i, [code, message]] of Object.entries(FAILURES).entries()) {
      r.cloud.refuse.message = { status: 409, code, message: "raw server words" };
      if (i) await click(button("Try again", $("main [data-send-problem]")), "Try again");
      else await act(async () => void actions.send("root", "Hello?"));
      await until(`refused with ${code}`, () => text($("main [data-send-problem]"))?.startsWith(`Not sent. ${message}`));
    }
    assert.doesNotMatch(text($("main")), /raw server/);
  }));
