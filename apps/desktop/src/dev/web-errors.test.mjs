import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

// Web: what a customer reads for each error, instead of the code, the status or the class name.
const storage = () => {
  const map = new Map();
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k) };
};
globalThis.window ??= globalThis;
globalThis.localStorage = storage();
globalThis.sessionStorage = storage();
globalThis.addEventListener ??= () => {};
globalThis.document ??= { documentElement: { dataset: {} }, hidden: false, title: "", addEventListener: () => {} };

const root = fileURLToPath(new URL("../..", import.meta.url));
const server = await createServer({ root, mode: "web", logLevel: "silent", appType: "custom", server: { middlewareMode: true, hmr: false, watch: null } });
test.after(() => server.close());
const mod = (path) => server.ssrLoadModule(path);

const UNREACHABLE = "Suneiro Cloud can't be reached right now.";
/** Midnight UTC, when the day of the turns everybody shares ends, as the browser shows it. */
const renews = () => new Date(Math.ceil(Date.now() / 86_400_000) * 86_400_000).toLocaleString(undefined, { hour: "numeric", minute: "2-digit" });
/** As the web client says it, and as it did until 0.12.1. */
const suffixed = (message, code, status) => ["Suneiro Cloud", "Phantom"].map((name) => `${message} (${name} ${code}, HTTP ${status})`);

test("each code of the cloud has one sentence", async (t) => {
  const { errorText } = await mod("/src/lib/web/errorText.ts");
  const { PhantomError } = await mod("/src/lib/web/phantomTransport.ts");
  for (const [status, code, message, said] of [
    [403, "cloud_invite_required", "Suneiro Cloud is invite-only. Ask for an invitation", "Suneiro Cloud isn't open for your account yet."],
    [401, "unauthorized", "Unauthorized", "Your sign-in has expired. Sign in again."],
    [402, "plan_required", "Suneiro Cloud needs an active plan", "Suneiro Cloud needs an active plan."],
    [402, "plan_limit_reached", "Sandbox minutes of your plan used up for this billing period", "Sandbox minutes of your plan used up for this billing period."],
    [429, "daily_limit", "You've used all your cloud turns of the last 24 hours", "You've used all your cloud turns of the last 24 hours."],
    [429, "concurrency_limit", "You already run as many cloud tasks as you can at once", "You already run as many cloud tasks as you can at once."],
    [429, "project_budget_exhausted", "Project-wide beta capacity exhausted", `Suneiro Cloud is full right now. Try again in a few minutes. If it stays full for several hours, try again after ${renews()}.`],
    [503, "storage_pressure", "Upstream storage pressure", `${UNREACHABLE} Try again in a moment.`],
    [503, "source_verification_rate_limited", "GitHub is rate limiting source verification; retry in 1800 seconds", "GitHub is limiting requests right now. Try again in a few minutes."],
    [503, "source_verification_unavailable", "Could not reach GitHub to verify public source access; retry shortly", "GitHub can't be reached right now. Try again in a few minutes."],
    [502, "http_error", "Suneiro Cloud request failed (HTTP 502)", `${UNREACHABLE} Try again in a moment.`],
    [418, "http_error", "Suneiro Cloud request failed (HTTP 418)", "Suneiro Cloud couldn't do that. Try again."],
    [409, "turn_active", "Cancel the active turn first", "Cancel the active turn first."],
    [403, "native_sign_in_required", "Cloud growth requires a verified Ploy Auth sign-in or a configured operator key", "Sign in with your Suneiro account to do this."],
  ])
    await t.test(`${status} ${code}`, () => {
      for (const full of message.includes("HTTP") ? [message] : suffixed(message, code, status)) assert.equal(errorText(new PhantomError(status, code, full)), said);
    });
});

test("errors without a code: no network, a missing command, a bug, and the app's own sentences", async () => {
  const { errorText } = await mod("/src/lib/web/errorText.ts");
  const { UnsupportedCommand } = await mod("/src/lib/transport.ts");
  for (const message of ["Failed to fetch", "Load failed", "NetworkError when attempting to fetch resource."])
    assert.equal(errorText(new TypeError(message)), `${UNREACHABLE} Check your connection and try again.`);
  assert.equal(errorText(new TypeError("x is undefined")), "Something went wrong. Try again.");
  assert.equal(errorText(new UnsupportedCommand("open_terminal")), "This isn't available on the web. Use the desktop app.");
  assert.equal(errorText(new Error("Enter a title")), "Enter a title.");
  assert.equal(errorText(undefined), "Something went wrong. Try again.");
});

test("the browser's own question to GitHub, when GitHub limits it or fails", async () => {
  const { errorText } = await mod("/src/lib/web/errorText.ts");
  const { githubResolver } = await mod("/src/lib/web/github.ts");
  const ask = (status, headers) => githubResolver(async () => new Response("{}", { status, headers }))({ owner: "octo", name: "hello" }, null, null).then(() => assert.fail("it worked"), errorText);
  const limited = "GitHub is limiting requests right now. Try again in a few minutes.";
  assert.equal(await ask(403, { "x-ratelimit-remaining": "0" }), limited);
  assert.equal(await ask(403, { "retry-after": "60" }), limited);
  assert.equal(await ask(429, {}), limited);
  assert.equal(await ask(500, {}), "GitHub can't be reached right now. Try again in a few minutes.");
});

test("signing in: each way it can fail", async (t) => {
  const { errorText, isSignInAgain } = await mod("/src/lib/web/errorText.ts");
  const { WebAuth } = await mod("/src/lib/web/webAuth.ts");
  const paths = { clientId: "c", authorizePath: "/a", tokenPath: "/t", refreshPath: "/r", signOutPath: "/s" };
  const known = (more = {}) => Response.json({ schemaVersion: 1, authentication: { mode: "bearer", web: paths, ...more } });
  const auth = (answer) => new WebAuth({ endpoint: "https://phantom.test", redirectUri: "https://app.test/", storage: storage(), fetch: async (input) => answer(new URL(String(input)).pathname) });
  const failure = (promise) => promise.then(() => assert.fail("it worked"), (e) => e);
  const callback = async (a) => {
    const state = new URL(await a.pageUrl("signIn")).searchParams.get("state");
    return failure(a.complete(new URL(`https://app.test/?code=c&state=${state}`)));
  };
  for (const [name, error, said] of [
    ["another browser", () => failure(auth(() => known()).complete(new URL("https://app.test/?code=c&state=s"))), "Sign in once more to continue in this browser."],
    ["cancelled", () => failure(auth(() => known()).complete(new URL("https://app.test/?error=access_denied&state=s"))), "Sign-in was cancelled or refused."],
    ["the code is refused", () => callback(auth((path) => (path === "/t" ? Response.json({}, { status: 400 }) : known()))), "Sign-in didn't finish. Try again."],
    ["the cloud is down", () => failure(auth(() => new Response("", { status: 503 })).pageUrl("signIn")), `${UNREACHABLE} Try again in a moment.`],
    ["no network", () => failure(auth(() => { throw new TypeError("Failed to fetch"); }).pageUrl("signIn")), `${UNREACHABLE} Check your connection and try again.`],
    ["no sign-in for browsers", () => failure(auth(() => Response.json({ schemaVersion: 1 })).pageUrl("signIn")), "Signing in isn't available right now. Try again later."],
    ["no accounts", () => failure(auth(() => known()).pageUrl("resetPassword")), "This page isn't available right now. Try again later."],
    ["no new accounts", () => failure(auth(() => known({ ployAuth: { path: "/_ploy/auth", signup: false } })).pageUrl("signUp")), "Creating an account isn't available right now. Try again later."],
  ])
    await t.test(name, async () => {
      const e = await error();
      assert.equal(errorText(e), said);
      assert.equal(isSignInAgain(e), name === "another browser");
    });
});

test("the web never says that tasks on this Mac keep working", async () => {
  const [{ CloudInviteHint }, { CloudAccessPendingNotice, PlanRequiredHint }] = await Promise.all(["/src/components/CloudSettings.tsx", "/src/components/Paywall.tsx"].map(mod));
  for (const component of [CloudInviteHint, CloudAccessPendingNotice, PlanRequiredHint]) assert.doesNotMatch(renderToStaticMarkup(createElement(component)), /this Mac/, component.name);
});
