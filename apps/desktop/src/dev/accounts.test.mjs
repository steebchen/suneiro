import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AccountList } from "../components/AgentAccounts.tsx";
import { AccountSwitch } from "../components/ChatAccount.tsx";
import { applyEvents, emptyTranscript } from "../lib/transcript.ts";
import { handleAccountEvents, moved, useAccounts } from "../lib/accounts.ts";

const account = (id, email, extra = {}) => ({ id, email, organization: "o", plan: "max", signedIn: true, subscription: true, limits: { windows: [], checkedAt: null, unavailable: false, paid: false }, ...extra });
const list = [account("own", "own@example.test"), account("a", "a@example.test"), account("b", "b@example.test")];
const render = (accounts) => renderToStaticMarkup(createElement(AccountList, { provider: "claude", accounts, onRun() {} }));

test("moving an account keeps every account and stops at both ends", () => {
  assert.deepEqual(moved(list, "b", -1), ["own", "b", "a"]);
  assert.deepEqual(moved(list, "own", 1), ["a", "own", "b"]);
  assert.equal(moved(list, "own", -1), null);
  assert.equal(moved(list, "b", 1), null);
  assert.equal(moved(list, "missing", 1), null);
});

test("accounts are shown in the user's order with their number", () => {
  const html = render([list[2], list[0], list[1]]);
  const order = ["b@example.test", "own@example.test", "a@example.test"].map((email) => html.indexOf(email));
  assert.ok(order.every((at, i) => at > 0 && (i === 0 || at > order[i - 1])), String(order));
  assert.equal((html.match(/aria-label="Move up"/g) ?? []).length, 3);
  assert.match(html, /also used in your terminal/);
  assert.match(html, /Add account/);
});

test("a signed-out account offers a new sign-in, and a billed key is named as such", () => {
  const html = render([account("own", null, { signedIn: false }), account("a", "a@example.test", { subscription: false })]);
  assert.match(html, /Not signed in/);
  assert.match(html, />Sign in</);
  assert.match(html, /API key, billed per use/);
});

test("the list and each chat's account follow the core's events", () => {
  handleAccountEvents([{ type: "accounts", provider: "claude", accounts: list }, { type: "sessionAccount", sessionId: "s", accountId: "a" }]);
  assert.equal(useAccounts.getState().lists.claude, list);
  assert.equal(useAccounts.getState().sessions.s, "a");
});

test("a switch is part of the conversation and says which limit was reached", () => {
  const event = { type: "accountSwitched", sessionId: "s", from: "a@example.test", to: "b@example.test", limit: "5h", resetsAt: Date.now() + 3600_000, modelFrom: null, modelTo: null, ts: 1 };
  const { items } = applyEvents(emptyTranscript(), [{ type: "userMessage", sessionId: "s", text: "hi", ts: 0 }, event]);
  assert.equal(items[1].kind, "account");
  assert.match(renderToStaticMarkup(createElement(AccountSwitch, { item: items[1] })), /a@example.test reached its 5h limit \(resets .*Now using b@example.test/);
  const other = renderToStaticMarkup(createElement(AccountSwitch, { item: { ...items[1], modelFrom: "Opus", modelTo: "Sonnet" } }));
  assert.match(other, /Now using b@example.test, on Sonnet instead of Opus/);
  const back = renderToStaticMarkup(createElement(AccountSwitch, { item: { ...items[1], limit: null } }));
  assert.doesNotMatch(back, /limit/);
  assert.match(back, /Now using b@example.test/);
});

test("every account command the UI calls exists in the desktop app", () => {
  const tauri = readFileSync(new URL("../../src-tauri/src/lib.rs", import.meta.url), "utf8");
  const api = readFileSync(new URL("../lib/api.ts", import.meta.url), "utf8");
  for (const command of ["accounts", "session_accounts", "refresh_accounts", "begin_sign_in", "finish_sign_in", "order_accounts", "sign_out_account"]) {
    assert.ok(tauri.includes(`accounts::${command},`), command);
    assert.ok(api.includes(`"${command}"`), command);
  }
});
