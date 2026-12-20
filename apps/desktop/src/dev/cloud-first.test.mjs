import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Cloud-first desktop: where new tasks run by default, and that every task says where it runs.
const memory = new Map();
globalThis.localStorage = { getItem: (k) => memory.get(k) ?? null, setItem: (k, v) => memory.set(k, String(v)), removeItem: (k) => memory.delete(k) };
const { defaultLocation, rememberLocation, LOCATION_LABEL, LOCATION_HINT } = await import("../lib/taskLocation.ts");
const { LocationTag } = await import("../components/LocationTag.tsx");
const { PlanStatus } = await import("../components/Paywall.tsx");

test("new tasks default to Cloud for a signed-in account with a plan, otherwise this Mac", () => {
  memory.clear();
  assert.equal(defaultLocation({ connected: true, planRequired: false }), "cloud");
  assert.equal(defaultLocation({ connected: true, planRequired: true }), "local", "no plan: never default into a refusal");
  assert.equal(defaultLocation({ connected: false, planRequired: false }), "local", "local work never needs a sign-in");
});

test("the last choice is remembered, and a remembered Cloud choice never blocks local work while signed out", () => {
  memory.clear();
  rememberLocation("local");
  assert.equal(defaultLocation({ connected: true, planRequired: false }), "local");
  rememberLocation("cloud");
  assert.equal(defaultLocation({ connected: true, planRequired: true }), "cloud", "the user chose Cloud last time");
  assert.equal(defaultLocation({ connected: false, planRequired: false }), "local");
});

test("tasks are labelled Cloud or This Mac with the shared wording", () => {
  assert.deepEqual(LOCATION_LABEL, { cloud: "Cloud", local: "This Mac" });
  assert.deepEqual(LOCATION_HINT, { cloud: "Runs in Suneiro Cloud", local: "Runs on your Mac" });
  assert.match(renderToStaticMarkup(createElement(LocationTag, { workspace: { path: "phantom://abc" } })), /Cloud/);
  assert.match(renderToStaticMarkup(createElement(LocationTag, { workspace: { path: "/Users/dev/repo" } })), /This Mac/);
});

test("a missing plan reads once, not twice", () => {
  const html = renderToStaticMarkup(createElement(PlanStatus, { current: { status: "none", planId: null, currentPeriodEnd: null, entitled: false, plansUrl: "https://suneiro.com/pricing" }, required: true, load: "loaded" }));
  assert.equal(html.match(/No plan/g)?.length, 1);
});
