import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ChromeBar, ChromeButton } from "../components/ChromeUse.tsx";
import { chromeCallLabel, handleChromeEvents, useChrome } from "../lib/chrome.ts";

// Server rendering reads a store's initial state.
const show = (state) => Object.assign(useChrome.getInitialState(), { available: true, extensionUrl: null, status: null, asking: null, ...state });
const status = (extra = {}) => ({ sessionId: "s", phase: "waiting", origin: null, notice: null, ready: true, ...extra });
const bar = (state, sessionId = "s") => {
  show(state);
  return renderToStaticMarkup(createElement(ChromeBar, { sessionId }));
};
const button = (sessionId = "s") => renderToStaticMarkup(createElement(ChromeButton, { sessionId }));

test("nothing is shown until the user asks, and where Chrome isn't available", () => {
  assert.equal(bar({}), "");
  assert.match(button(), /aria-pressed="false"/);
  show({ available: false });
  assert.equal(button(), "");
});

test("the question says what the agent gets and what it can't do before the switch", () => {
  const html = bar({ asking: "s" });
  for (const text of [/go to the model of this chat/, /approve every click and every entry/, /can’t see pictures or layout/, /Through Suneiro it can’t see/, /may have its own browser tool, as Codex does, which can see your other tabs and doesn’t ask here/, /Turn on Chrome/, /Not now/]) assert.match(html, text);
  assert.doesNotMatch(html, /It stops there/);
  assert.match(bar({ asking: "s", status: status({ sessionId: "other" }) }), /Chrome is on in “another chat”. It stops there/);
});

test("while it's on, the chat shows the state and always offers Stop", () => {
  assert.match(bar({ status: status({ ready: false, notice: "Sharing ended in Chrome." }) }), /No tab is shared yet.*Sharing ended in Chrome\. .*next message.*>Stop</s);
  assert.match(bar({ status: status({ phase: "shared", origin: "http://localhost:3000" }) }), /Sharing http:\/\/localhost:3000.*>Stop</s);
  assert.match(bar({ status: status({ phase: "approval", origin: "http://localhost:3000" }) }), /Waiting for your approval in Chrome.*>Stop</s);
  assert.match(button(), /aria-pressed="true"/);
  assert.equal(bar({ status: status() }, "other"), "", "other chats don't show it");
});

test("the extension is offered before and after the switch, only when there is a store page", () => {
  const extensionUrl = "https://chromewebstore.google.com/detail/klejncpipagdmepgngpeklbmhmkjkbfg";
  for (const state of [{ asking: "s" }, { status: status() }]) {
    assert.match(bar({ ...state, extensionUrl }), />Get the extension</);
    assert.doesNotMatch(bar({ ...state, extensionUrl: null }), /Get the extension/);
  }
});

test("the tools read as words with every agent's naming, and other tools are left alone", () => {
  assert.equal(chromeCallLabel("mcp__suneiro-computer__suneiro_computer_observe", {}), "Read the shared tab");
  assert.equal(chromeCallLabel("suneiro-computer_suneiro_computer_act", { action: "fill", text: "Buy milk" }), "Enter “Buy milk” in the shared tab");
  assert.equal(chromeCallLabel("mcp.suneiro-computer.suneiro_computer_act", { arguments: { action: "press", key: "Enter" } }), "Press Enter in the shared tab");
  assert.equal(chromeCallLabel("suneiro_computer_act", undefined), "Act in the shared tab");
  assert.equal(chromeCallLabel("Read file", {}), null);
});

test("the state follows the core's events", () => {
  handleChromeEvents([{ type: "chrome", status: status({ phase: "approval" }) }]);
  assert.equal(useChrome.getState().status.phase, "approval");
  handleChromeEvents([{ type: "chrome", status: null }]);
  assert.equal(useChrome.getState().status, null);
});

test("the commands the UI calls exist in the desktop app", () => {
  const tauri = readFileSync(new URL("../../src-tauri/src/lib.rs", import.meta.url), "utf8");
  const api = readFileSync(new URL("../lib/api.ts", import.meta.url), "utf8");
  for (const command of ["chrome_info", "set_chrome"]) {
    assert.ok(tauri.includes(`chrome::${command},`), command);
    assert.ok(api.includes(`"${command}"`), command);
  }
});
