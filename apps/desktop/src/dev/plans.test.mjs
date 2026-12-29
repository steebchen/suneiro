import assert from "node:assert/strict";
import test from "node:test";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  checkoutUrl,
  isPlanLimitReached,
  isPlanRequired,
  PLANS,
  PLANS_URL,
  planFromCapabilities,
  planLimitReason,
  safePlansUrl,
  statusLabel,
  usageLabel,
  usePlanStore,
} from "../lib/plans.ts";
import * as plans from "../lib/plans.ts";
import { Paywall, PlanLimitNotice, PlanRequiredHint, PlanStatus } from "../components/Paywall.tsx";

// The stores as they are now, not as they started.
const useSyncExternalStore = React.useSyncExternalStore;
React.useSyncExternalStore = (subscribe, getSnapshot) => useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

// Exactly what crates/core/src/cloud/http.rs reports for Phantom's 402.
const PLAN_ERROR =
  "Suneiro Cloud needs an active plan; choose one to run cloud tasks (Suneiro Cloud plan_required, HTTP 402); the command was not accepted.";

// Exactly what crates/core/src/cloud/http.rs reports for Phantom's 402 plan_limit_reached.
const LIMIT_ERROR =
  "You've used all 50 cloud turns of the last 24 hours. Each turn comes back 24 hours after you used it. No plan has more turns (Suneiro Cloud plan_limit_reached, HTTP 402); the command was not accepted.";

test("catalog has no free plan and the three prices, all on sale", () => {
  assert.deepEqual(PLANS.map((p) => p.id), ["cloud-starter", "cloud-pro", "cloud-team"]);
  assert.deepEqual(PLANS.map((p) => p.priceDisplay), ["$19 a month", "$79 a month", "$199 a month"]);
  assert.deepEqual(plans.PLANS_ON_SALE, PLANS.map((p) => p.id));
  for (const plan of PLANS) {
    assert.equal(plan.pricePlaceholder, false);
    assert.equal(plan.limitsPlaceholder, true);
    assert.ok(plan.entitlements.maxConcurrentTasks >= 1);
    assert.doesNotMatch(plan.priceDisplay, /free|\$0/i);
  }
});

// What Phantom's production gives every account today, whatever its plan (`scripts/provision-production.ts`).
// Change it only together with steebchen/phantom#92 and steebchen/suneiro-waitlist#10.
const PRODUCTION = { maxConcurrentTasks: 2, dailyTurns: 50, maxTurnSeconds: 9000, maxModelRequests: 100 };

// The accounts service's numbers for each plan (`GET /v1/plans`, `suneiro-waitlist/src/plans.ts`).
const OWN = {
  "cloud-starter": { dailyModelRequests: 1_000, monthlySandboxMinutes: 10_000 },
  "cloud-pro": { dailyModelRequests: 3_000, monthlySandboxMinutes: 40_000 },
  "cloud-team": { dailyModelRequests: 6_500, monthlySandboxMinutes: 80_000 },
};

test("catalog mirrors production's limits", () => {
  assert.deepEqual(Object.fromEntries(PLANS.map((p) => [p.id, p.entitlements])), {
    "cloud-starter": { ...PRODUCTION, maxConcurrentTasks: 1, ...OWN["cloud-starter"] },
    "cloud-pro": { ...PRODUCTION, ...OWN["cloud-pro"] },
    "cloud-team": { ...PRODUCTION, ...OWN["cloud-team"] },
  });
});

test("no plan's text promises more than production and the accounts service give", () => {
  for (const { id, description, features } of PLANS) {
    const text = [description, ...features].join("\n");
    for (const [said, most] of [
      [/([\d,]+) cloud tasks?\b/g, PRODUCTION.maxConcurrentTasks],
      [/([\d,]+) turns\b/g, PRODUCTION.dailyTurns],
      [/([\d,]+) minutes per task\b/g, PRODUCTION.maxTurnSeconds / 60],
      [/([\d,]+) model requests if sooner\b/g, PRODUCTION.maxModelRequests],
      [/([\d,]+) model requests a day\b/g, OWN[id].dailyModelRequests],
      [/([\d,]+) sandbox minutes a month\b/g, OWN[id].monthlySandboxMinutes],
    ]) {
      const numbers = [...text.matchAll(said)].map((match) => Number(match[1].replaceAll(",", "")));
      assert.ok(numbers.length, `${id} names ${said}`);
      for (const number of numbers) assert.ok(number <= most, `${id}: ${number} is more than ${most} (${said})`);
    }
  }
});

test("every plan's text names its limits as upper limits, and only what Cloud has", () => {
  for (const { id, entitlements: limits, features } of PLANS)
    assert.deepEqual(
      features,
      [
        id === "cloud-starter" ? "Small cloud computers" : "Small, medium and large cloud computers",
        limits.maxConcurrentTasks === 1 ? "1 cloud task at a time" : `Up to ${limits.maxConcurrentTasks} cloud tasks at once`,
        `Up to ${limits.dailyTurns} turns and ${limits.dailyModelRequests.toLocaleString("en-US")} model requests a day`,
        `Up to ${limits.monthlySandboxMinutes.toLocaleString("en-US")} sandbox minutes a month`,
        `Up to ${limits.maxTurnSeconds / 60} minutes per task at a time, or ${limits.maxModelRequests} model requests if sooner`,
        "The model gpt-6-luna included",
      ],
      id,
    );
});

test("no plan's text promises credits: nothing counts or shows them", () => {
  for (const { id, ...plan } of PLANS) assert.doesNotMatch(JSON.stringify(plan), /credit/i, id);
});

const PER_TASK = "Up to 150 minutes per task at a time, or 100 model requests if sooner";

test("the time per task and its model requests are one sentence, the same on every plan", () => {
  for (const { id, features } of PLANS) assert.equal(features[4], PER_TASK, id);
});

test("without a plan the card says the server's minutes, and only then", () => {
  const caps = (status, maxExecutionSeconds) => ({
    plan: { planId: status === "none" ? null : "cloud-starter", status, currentPeriodEnd: null, entitled: status === "active", plansUrl: PLANS_URL },
    ...(maxExecutionSeconds === undefined ? {} : { limits: { maxExecutionSeconds } }),
  });
  for (const [what, capabilities, expected] of [
    ["the same as the copy", caps("none", 9000), PER_TASK],
    ["not reported", caps("none"), PER_TASK],
    ["reported as nonsense", caps("none", -1), PER_TASK],
    ["another number: nothing about the requests, which the server doesn't report", caps("none", 1800), "Up to 30 minutes per task at a time"],
    ["an ended plan", caps("canceled", 600), "Up to 10 minutes per task at a time"],
    ["the present plan's number is not the offered one's", caps("active", 1800), PER_TASK],
    ["the plan can't be read", { plan: { status: "unknown" }, limits: { maxExecutionSeconds: 1800 } }, PER_TASK],
    ["nothing read yet", null, PER_TASK],
  ]) {
    const store = usePlanStore.getState();
    store.reset();
    if (capabilities) store.setFromCapabilities(capabilities);
    const lines = [...renderToStaticMarkup(createElement(Paywall, {})).matchAll(/<li[^>]*>.*?<\/li>/gs)].map(([li]) => li.replace(/<[^>]+>/g, ""));
    assert.deepEqual(lines, PLANS.flatMap(({ features }) => features.map((feature) => (feature === PER_TASK ? expected : feature))), what);
  }
  usePlanStore.getState().reset();
});

test("recognizes plan_limit_reached and keeps only the core's explanation", () => {
  assert.equal(isPlanLimitReached(LIMIT_ERROR), true);
  assert.equal(isPlanLimitReached(new Error(LIMIT_ERROR)), true);
  assert.equal(isPlanRequired(LIMIT_ERROR), false);
  assert.equal(isPlanLimitReached(PLAN_ERROR), false);
  assert.equal(isPlanLimitReached("agent said plan_limit_reached"), false);
  assert.equal(
    planLimitReason(new Error(LIMIT_ERROR)),
    "You've used all 50 cloud turns of the last 24 hours. Each turn comes back 24 hours after you used it. No plan has more turns.",
  );
});

test("a plan limit refusal records the limit, not the no-plan paywall", () => {
  const store = usePlanStore.getState();
  store.reset();
  assert.equal(store.noteError(LIMIT_ERROR), true);
  assert.equal(usePlanStore.getState().required, false);
  assert.match(usePlanStore.getState().limitReached ?? "", /^You've used all 50 cloud turns/);
  store.reset();
  assert.equal(usePlanStore.getState().limitReached, null);
});

// Exactly what crates/core/src/cloud/http.rs reports for the limit that a larger plan raises.
const MINUTES_ERROR =
  "Sandbox minutes of your plan used up for this billing period (2405 of 2400 minutes); they reset at 2027-02-05 12:30 UTC (Suneiro Cloud plan_limit_reached, HTTP 402); the command was not accepted.";

test("a limit offers only the plans that raise it", () => {
  const shown = (error, currentPlanId) => renderToStaticMarkup(createElement(Paywall, { limitReason: planLimitReason(error), currentPlanId, compact: true }));
  const html = shown(MINUTES_ERROR, "cloud-starter");
  assert.match(html, /Plan limit reached/);
  assert.match(html, /they reset at 2027-02-05 12:30 UTC\.</);
  assert.match(html, /Your plan: Cloud Starter/);
  assert.equal(html.match(/<button[^>]*>Upgrade/g)?.length, 2);
  assert.doesNotMatch(html, /needs an active plan|Up to 2,400 sandbox/);
  const upgrades = (error, planId) => shown(error, planId).match(/<button[^>]*>Upgrade/g)?.length ?? 0;
  assert.match(shown(MINUTES_ERROR, "cloud-pro"), /Your plan: Cloud Pro.*Cloud Team/s);
  assert.deepEqual(["cloud-pro", "cloud-team"].map((id) => upgrades(MINUTES_ERROR, id)), [1, 0]);
  // Cloud Team runs no more tasks at once than Cloud Pro.
  const tasks = "Your plan runs 2 cloud tasks at a time; wait for one to finish (Suneiro Cloud plan_limit_reached, HTTP 402); the command was not accepted.";
  assert.deepEqual(["cloud-starter", "cloud-pro", "cloud-team"].map((id) => upgrades(tasks, id)), [2, 0, 0]);
});

test("the turn limit offers no plan and names no reset at midnight, since every plan has the same turns", () => {
  const store = usePlanStore.getState();
  for (const planId of ["cloud-starter", "cloud-pro", "cloud-team", null]) {
    store.reset();
    if (planId) usePlanStore.setState({ current: { status: "active", planId, currentPeriodEnd: null, entitled: true, plansUrl: PLANS_URL } });
    const html = renderToStaticMarkup(createElement(PlanLimitNotice, { text: LIMIT_ERROR }));
    assert.match(html.replaceAll("&#x27;", "'"), /You've used all 50 cloud turns of the last 24 hours\. Each turn comes back 24 hours after you used it\. No plan has more turns\.</);
    assert.match(html, /Your message was not sent\. Send it again later\.</);
    assert.doesNotMatch(html, /<button|upgrade|UTC|Price/i, String(planId));
  }
  store.reset();
});

test("reads plan usage from capabilities and labels enforced limits", () => {
  const plan = planFromCapabilities({
    plan: {
      planId: "cloud-pro",
      status: "active",
      currentPeriodEnd: null,
      entitled: true,
      plansUrl: PLANS_URL,
      usage: {
        turnsToday: 12,
        sandboxMinutesThisPeriod: 3400,
        periodStart: "2027-01-01T00:00:00.000Z",
        periodEnd: "2027-02-01T00:00:00.000Z",
        limits: { maxConcurrentTasks: 3, monthlySandboxMinutes: 9000, dailyTurns: 400, maxTurnSeconds: 600 },
      },
    },
  });
  assert.equal(usageLabel(plan.usage), "12 / 400 turns today · 3,400 / 9,000 sandbox min");
  const html = renderToStaticMarkup(createElement(PlanStatus, { current: plan, required: false, load: "loaded" }));
  assert.match(html, /12 \/ 400 turns today/);
  assert.equal(planFromCapabilities({ plan: { status: "active", entitled: true, usage: { turnsToday: -1 } } }).usage, undefined);
});

test("the limit prompt clears once fresh capabilities show the limit reset", () => {
  const caps = (turnsToday, entitled = true) => ({
    plan: {
      planId: "cloud-starter",
      status: "active",
      currentPeriodEnd: null,
      entitled,
      plansUrl: PLANS_URL,
      usage: {
        turnsToday,
        sandboxMinutesThisPeriod: 10,
        periodStart: "2027-01-01T00:00:00.000Z",
        periodEnd: "2027-02-01T00:00:00.000Z",
        limits: { maxConcurrentTasks: 1, monthlySandboxMinutes: 2400, dailyTurns: 100, maxTurnSeconds: 600 },
      },
    },
  });
  const store = () => usePlanStore.getState();
  store().reset();
  store().noteError(LIMIT_ERROR);
  // Still used up: the prompt stays.
  store().startLoading();
  store().setFromCapabilities(caps(100));
  assert.match(store().limitReached ?? "", /^You've used all 50 cloud turns/);
  // A new UTC day: usage is under the limit again.
  store().startLoading();
  store().setFromCapabilities(caps(0));
  assert.equal(store().limitReached, null);
  // A refusal noted while a read is in flight is newer than its capabilities.
  store().startLoading();
  store().noteError(LIMIT_ERROR);
  store().setFromCapabilities(caps(0));
  assert.match(store().limitReached ?? "", /^You've used all 50 cloud turns/);
  // Concurrency is not in usage: a later read drops it; a lapsed plan drops any.
  store().noteError("Your plan runs 1 cloud task at a time; wait for it to finish (Phantom plan_limit_reached, HTTP 402)");
  store().startLoading();
  store().setFromCapabilities(caps(100));
  assert.equal(store().limitReached, null);
  store().noteError(LIMIT_ERROR);
  store().startLoading();
  store().setFromCapabilities(caps(100, false));
  assert.equal(store().limitReached, null);
  store().reset();
});

test("the day's model requests: the web says what the core says, and the notice stays until the time in it", () => {
  const web = (details) => plans.accountLimitText("plan_limit_reached", { limit: "dailyModelRequests", ...details });
  const said = "You've used all 2000 model requests of your plan for today";
  // The same as in crates/core/src/cloud/http.rs.
  assert.equal(web({ used: 2040, allowed: 2000, resetsAt: "2027-01-16T00:00:00.000Z" }), `${said}. You can go on from 2027-01-16 00:00 UTC`);
  assert.equal(web({ allowed: "many", resetsAt: "tomorrow" }), "You've used all model requests of your plan for today");
  assert.equal(plans.accountLimitText("plan_limit_reached", { limit: "gold" }), "A limit of your Suneiro Cloud plan is reached");

  const store = () => usePlanStore.getState();
  const active = { plan: { planId: "cloud-starter", status: "active", entitled: true, currentPeriodEnd: null, plansUrl: PLANS_URL } };
  const kept = (text) => {
    store().reset();
    store().noteError(refused("Suneiro Cloud", text, "plan_limit_reached", 402));
    store().startLoading();
    store().setFromCapabilities(active);
    return store().limitReached;
  };
  const at = (ms) => web({ allowed: 2000, resetsAt: new Date(ms).toISOString() });
  const later = at(Date.now() + 3_600_000);
  assert.equal(kept(later), `${later}.`);
  assert.equal(kept(at(Date.now() - 3_600_000)), null);
  assert.equal(kept(web({})), null);
  store().reset();

  const html = renderToStaticMarkup(createElement(Paywall, { limitReason: `${later}.`, currentPlanId: "cloud-starter", compact: true }));
  assert.match(html, /Cloud Pro.*Upgrade/s, "a larger plan has more of them");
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

test("paywall offers the three plans with their prices, and each keeps its name", () => {
  const html = renderToStaticMarkup(createElement(Paywall, {}));
  assert.deepEqual(PLANS.filter((plan) => html.includes(plan.name)).map((plan) => plan.id), plans.PLANS_ON_SALE);
  assert.equal(html.match(/Choose plan/g)?.length, 3);
  const hint = renderToStaticMarkup(createElement(PlanRequiredHint));
  assert.deepEqual(PLANS.filter((plan) => hint.includes(plan.name)).map((plan) => plan.id), plans.PLANS_ON_SALE);
  for (const plan of PLANS) {
    const status = renderToStaticMarkup(createElement(PlanStatus, { current: { status: "active", planId: plan.id, currentPeriodEnd: null, entitled: true, plansUrl: PLANS_URL }, required: false, load: "loaded" }));
    assert.match(status, new RegExp(plan.name));
  }
  for (const { priceDisplay } of PLANS) assert.ok(html.includes(priceDisplay), priceDisplay);
  assert.match(html, /needs an active plan/);
});

/** The two ways that the core and the web client have ended a refusal. Chats keep the old one for good. */
const NAMES = ["Phantom", "Suneiro Cloud"];
const refused = (name, words, code, status = 429) => `${words} (${name} ${code}, HTTP ${status}); the command was not accepted.`;

test("a refusal means the same with the old suffix and with the new one", () => {
  for (const [is, code] of [
    [plans.isInviteRequired, "cloud_invite_required"],
    [plans.isPlanRequired, "plan_required"],
    [plans.isCloudFull, "project_budget_exhausted"],
    [plans.isPlanLimitReached, "plan_limit_reached"],
    [plans.isAccountLimit, "daily_limit"],
    [plans.isAccountLimit, "concurrency_limit"],
  ])
    for (const name of NAMES) {
      assert.equal(is(refused(name, "No", code)), true, `${name} ${code}`);
      assert.equal(is(new Error(refused(name, "No", code))), true, `${name} ${code}`);
      assert.equal(is(refused(name, "No", `other_${code}`)), false, `${name} other_${code}`);
      assert.equal(is(refused("Somebody", "No", code)), false, code);
      assert.equal(is(`${name} ${code}`), false, `only the whole suffix counts: ${code}`);
    }
  for (const name of NAMES) {
    assert.equal(plans.accountChangesLimit(refused(name, "You've added repositories or changed connections too often. Try again in 3 minutes", "account_changes_rate_limited")), "You've added repositories or changed connections too often. Try again in 3 minutes.");
    assert.equal(plans.accountChangesLimit(refused(name, "server text", "account_changes_rate_limited")), null);
    assert.equal(plans.planLimitReason(refused(name, "Your plan runs 1 cloud task at a time; wait for it to finish", "plan_limit_reached", 402)), "Your plan runs 1 cloud task at a time; wait for it to finish.");
    usePlanStore.getState().reset();
    assert.equal(usePlanStore.getState().noteError(refused(name, "No plan", "plan_required", 402)), true, name);
    assert.equal(usePlanStore.getState().required, true, name);
    usePlanStore.getState().reset();
  }
});

test("a stored error is shown in Suneiro's name, and nothing else is changed", () => {
  const { customerText } = plans;
  for (const [stored, shown] of [
    ["Suneiro Cloud needs an active plan; choose one to run cloud tasks (Phantom plan_required, HTTP 402); the command was not accepted.", "Suneiro Cloud needs an active plan; choose one to run cloud tasks (Suneiro Cloud plan_required, HTTP 402); the command was not accepted."],
    ["Cancel the active turn first (Phantom turn_active, HTTP 409)", "Cancel the active turn first (Suneiro Cloud turn_active, HTTP 409)"],
    ["Phantom http_error (HTTP 409); command was not retried", "Suneiro Cloud refused this (http_error, HTTP 409); it was not retried."],
    ["Phantom execution_allocation_ending (HTTP 409); This task is about to end. Its history stays. Command was not retried.", "Suneiro Cloud refused this (execution_allocation_ending, HTTP 409); This task is about to end. Its history stays. It was not retried."],
    ["Phantom rejected this tenant key (HTTP 403)", "Suneiro Cloud rejected this key (HTTP 403)"],
    ["A tenant-scoped Phantom key is required", "A tenant-scoped Suneiro Cloud key is required"],
    ["Invalid Phantom event envelope", "Invalid Suneiro Cloud event envelope"],
    ["Verify your email address (check your inbox for the Ploy link), then sign in again (Phantom email_verification_required, HTTP 403); the command was not accepted.", "Verify your email address (check your inbox for the link), then sign in again (Suneiro Cloud email_verification_required, HTTP 403); the command was not accepted."],
    // What the browser makes of the web client's own error class.
    ["PhantomError: No access (Phantom not_found, HTTP 404)", "No access (Suneiro Cloud not_found, HTTP 404)"],
    // The server's own words, which some screens pass on.
    ["PhantomError: Cloud growth requires a verified Ploy Auth sign-in or a configured operator key (Suneiro Cloud native_sign_in_required, HTTP 403)", "Sign in with your Suneiro account to do this (Suneiro Cloud native_sign_in_required, HTTP 403)"],
    ["Error: Phantom unauthorized (HTTP 401); command was not retried", "Error: Suneiro Cloud refused this (unauthorized, HTTP 401); it was not retried."],
  ]) {
    assert.equal(customerText(stored), shown);
    assert.equal(customerText(shown), shown, "it is new already");
  }
  for (const own of [
    "Phantom of the Opera",
    "Phantom rejected the offer (HTTP is not involved)",
    "src/phantom.ts: class PhantomError extends Error",
    "I renamed PhantomError: it is CloudError now",
    "The branch phantom/1a2b3c4d is on GitHub (Phantom, HTTP 200)",
    "The Ploy link is in the README",
    "",
  ])
    assert.equal(customerText(own), own);
});
