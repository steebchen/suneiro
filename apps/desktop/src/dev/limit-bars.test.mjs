import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LimitBars, until } from "../components/LimitBars.tsx";

const HOUR = 3600_000;
const limit = (extra) => ({ key: "k", label: "weekly", used: 49, resetsAt: Date.now() + 24 * HOUR - 5_000, out: false, ...extra });
const render = (windows, extra = {}) =>
  renderToStaticMarkup(createElement(LimitBars, { signedIn: true, limits: { windows, checkedAt: Date.now(), unavailable: false, paid: false, ...extra } }));

test("a bar shows the reported percent and the time to the reset", () => {
  const html = render([limit()]);
  assert.match(html, /width:49%/);
  assert.match(html, /49%<\/span>/);
  assert.match(html, /24h/);
});

test("a used-up limit says out", () => {
  const html = render([limit({ used: 97, out: true })]);
  assert.match(html, />out</);
  assert.match(html, /width:100%/);
});

test("a number the provider did not report is never drawn as a percentage", () => {
  const html = render([limit({ label: "5h", used: null, resetsAt: null })]);
  assert.match(html, /not reported/);
  assert.doesNotMatch(html, /width:|\d%</);
});

test("a number from before the reset is not shown as current", () => {
  const html = render([limit({ used: 100, out: true, resetsAt: Date.now() - 1000 })]);
  assert.match(html, />reset</);
  assert.doesNotMatch(html, /width:|>out</);
});

test("logins without plan limits and unread limits say so", () => {
  assert.match(render([], { unavailable: true }), /no plan limits/);
  assert.match(render([], { checkedAt: null }), /not read yet/);
  assert.match(render([limit()], { paid: true }), /paid credits/);
});

test("the time left is rounded up", () => {
  assert.equal(until(59_000), "1m");
  assert.equal(until(61 * 60_000), "2h");
  assert.equal(until(70 * HOUR), "70h");
  assert.equal(until(73 * HOUR), "4d");
});
