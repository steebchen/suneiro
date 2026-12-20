import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  checkoutUrl,
  isPlanRequired,
  PLANS,
  PLANS_URL,
  planFromCapabilities,
  safePlansUrl,
  statusLabel,
  usePlanStore,
} from "../lib/plans.ts";
import { Paywall, PlanStatus } from "../components/Paywall.tsx";

// Exactly what crates/core/src/cloud/http.rs reports for Phantom's 402.
const PLAN_ERROR =
  "Suneiro Cloud needs an active plan; choose one to run cloud tasks (Phantom plan_required, HTTP 402); the command was not accepted.";

test("catalog has no free plan and only placeholder prices", () => {
  assert.deepEqual(PLANS.map((p) => p.id), ["cloud-pro", "cloud-team"]);
  for (const plan of PLANS) {
    assert.equal(plan.pricePlaceholder, true);
    assert.ok(plan.entitlements.maxConcurrentTasks >= 1);
    assert.doesNotMatch(plan.priceDisplay, /free|\$0/i);
  }
});

test("recognizes only Phantom's plan_required refusal", () => {
  assert.equal(isPlanRequired(PLAN_ERROR), true);
  assert.equal(isPlanRequired(new Error(PLAN_ERROR)), true);
  assert.equal(isPlanRequired("Suneiro Cloud access is not open for this account yet (Phantom cloud_invite_required, HTTP 403)"), false);
  assert.equal(
    isPlanRequired("Verify your email address (check your inbox for the Ploy link), then sign in again (Phantom email_verification_required, HTTP 403)"),
    false,
  );
  assert.equal(isPlanRequired("agent said plan_required"), false);
  assert.equal(isPlanRequired(undefined), false);
});

test("checkout opens only suneiro.com with the chosen plan", () => {
  assert.equal(checkoutUrl("cloud-pro"), "https://suneiro.com/pricing?plan=cloud-pro&source=desktop");
  assert.equal(checkoutUrl("cloud-team", "https://evil.example/pay"), "https://suneiro.com/pricing?plan=cloud-team&source=desktop");
  assert.equal(safePlansUrl("javascript:alert(1)"), PLANS_URL);
  assert.equal(safePlansUrl("https://suneiro.com/pricing?x=1"), "https://suneiro.com/pricing?x=1");
});

test("reads the plan Phantom advertises in capabilities", () => {
  assert.equal(planFromCapabilities({ agents: [] }), null);
  assert.equal(planFromCapabilities({ plan: { status: "gold" } }), null);
  assert.deepEqual(planFromCapabilities({ plan: { status: "unknown", plansUrl: "https://suneiro.com/pricing" } }), {
    status: "unknown",
    plansUrl: "https://suneiro.com/pricing",
  });
  const plan = planFromCapabilities({
    plan: { planId: "cloud-pro", status: "trialing", currentPeriodEnd: "2027-02-01T00:00:00Z", entitled: true, plansUrl: "https://evil.example" },
  });
  assert.deepEqual(plan, {
    status: "trialing",
    planId: "cloud-pro",
    currentPeriodEnd: "2027-02-01T00:00:00Z",
    entitled: true,
    plansUrl: PLANS_URL,
  });
  assert.equal(statusLabel(plan), "Trial");
});

test("plan store requires a plan without an entitled one and after a 402", () => {
  const store = usePlanStore.getState();
  store.reset();
  store.setFromCapabilities({ plan: { planId: "cloud-pro", status: "active", currentPeriodEnd: null, entitled: true, plansUrl: PLANS_URL } });
  assert.equal(usePlanStore.getState().required, false);
  assert.equal(usePlanStore.getState().current?.status, "active");

  store.setFromCapabilities({ plan: { planId: null, status: "none", currentPeriodEnd: null, entitled: false, plansUrl: PLANS_URL } });
  assert.equal(usePlanStore.getState().required, true);

  store.setFromCapabilities({ plan: { status: "unknown", plansUrl: PLANS_URL } });
  assert.equal(usePlanStore.getState().required, false, "an unreachable plan service is not a paywall");

  assert.equal(store.noteError("Phantom concurrency_limit (HTTP 429)"), false);
  assert.equal(usePlanStore.getState().required, false);
  assert.equal(store.noteError(PLAN_ERROR), true);
  assert.equal(usePlanStore.getState().required, true);

  store.reset();
  assert.deepEqual(
    { current: usePlanStore.getState().current, required: usePlanStore.getState().required, load: usePlanStore.getState().load },
    { current: null, required: false, load: "idle" },
  );
});

test("plan load finishes whether Phantom advertises a plan, none, or fails", () => {
  const store = usePlanStore.getState();
  store.reset();
  store.startLoading();
  assert.equal(usePlanStore.getState().load, "loading");
  store.setFromCapabilities({ agents: [] });
  assert.equal(usePlanStore.getState().load, "loaded", "capabilities without a plan still finish loading");
  assert.equal(usePlanStore.getState().current, null);

  store.reset();
  store.startLoading();
  store.loadFailed(new Error("Phantom unreachable"));
  assert.equal(usePlanStore.getState().load, "failed");
  assert.equal(usePlanStore.getState().required, false);

  store.reset();
  store.startLoading();
  store.loadFailed(PLAN_ERROR);
  assert.equal(usePlanStore.getState().load, "loaded");
  assert.equal(usePlanStore.getState().required, true);
  store.reset();
});

test("plan status row never spins once capabilities answered or failed", () => {
  const render = (props) => renderToStaticMarkup(createElement(PlanStatus, props));
  assert.match(render({ current: null, required: false, load: "loading" }), /animate-spin/);
  assert.equal(render({ current: null, required: false, load: "loaded" }), "", "no plan advertised hides the row");
  const failed = render({ current: null, required: false, load: "failed" });
  assert.match(failed, /Plan info unavailable/);
  assert.doesNotMatch(failed, /animate-spin/);
  assert.match(render({ current: null, required: true, load: "failed" }), /No plan/);
  const active = render({
    current: { status: "active", planId: "cloud-pro", currentPeriodEnd: null, entitled: true, plansUrl: PLANS_URL },
    required: false,
    load: "loaded",
  });
  assert.match(active, /Cloud Pro/);
  assert.match(active, /Active/);
  assert.doesNotMatch(active, /animate-spin/);
});

test("paywall renders every plan with a Choose plan action and placeholder price", () => {
  const html = renderToStaticMarkup(createElement(Paywall, {}));
  for (const plan of PLANS) assert.match(html, new RegExp(plan.name));
  assert.equal(html.match(/Choose plan/g)?.length, PLANS.length);
  assert.match(html, /Price TBA/);
  assert.match(html, /needs an active plan/);
});
