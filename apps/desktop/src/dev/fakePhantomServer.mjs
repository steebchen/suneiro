/**
 * Serves the in-memory fake Phantom over HTTP (with CORS) so the web build can run
 * against it in a real browser:
 *
 *   npx tsx src/dev/fakePhantomServer.mjs              # http://127.0.0.1:8787
 *   VITE_SUNEIRO_CLOUD_ENDPOINT=http://127.0.0.1:8787 pnpm --filter desktop dev:web
 *
 * Development only: it listens on 127.0.0.1 (never other network interfaces) and
 * answers CORS only for local dev origins, because its key is fixed and
 * `/__approve` is unauthenticated.
 *
 * Sign in with "Use a tenant API key" and the key `phantom-test-key`. The public
 * repository is a real public GitHub repository (the web resolves its head with the
 * GitHub REST API). `POST /__approve` approves pending private-repository consents,
 * as the user would on the broker page. A message starting with `fail:<launch>` (see
 * `launch` in fakePhantom.ts, e.g. `fail:turn-fails`) makes that task fail that way.
 *
 * Accounts and billing:
 * - FAKE_SESSION=1 signs every tab in through the refresh cookie route (as a returning user).
 * - FAKE_BILLING=1 turns the billing routes on; FAKE_PLAN=none|active|past_due|canceled|trialing
 *   picks the first plan (default active; "off" reports none at all).
 * - `POST /__plan?status=active&cancel=1` changes the plan, as a webhook would. The hosted
 *   pages are on https://billing.test, which does not exist: open the app's return
 *   address by hand (`/?checkout=success`, `/?checkout=canceled`, `/?billing=return`).
 *
 * FAKE_PRIVATE=off is a service that can't connect private repositories (as production),
 * FAKE_RETENTION=7 or `forever` what it says about keeping chats (default: nothing), and
 * `POST /__expire` ends every task's storage period and deletes its events.
 * `POST /__full` makes Suneiro Cloud full (429 for every new task), `POST /__full?on=0` ends that. `minutes=25` lets every
 * task there is hold its place that long, `limit=dailyTurns` (or `sandboxes`) is the reason that Phantom will send.
 *
 * Chats: FAKE_LEGACY=1 is the build before server titles (100ba1e). `POST /__archive?unavailable=1`
 * makes stored histories unreadable (0 ends it), `POST /__sandbox?task=<id>&keeps=1&reason=runner_stopped` ends a task's sandbox (both optional) and
 * `POST /__forget?repo=<id>` takes a repository away from the account (all of them without `repo`).
 * A message starting with `fail:waits` starts a task that stays queued. `POST /__status?status=provisioning&step=sandbox`
 * (then `repository`, `agent`; `status=ready`, `running`) moves the newest task on, and `POST /__say?text=Hello` lets its agent speak.
 */
import { createServer } from "node:http";
import { FAKE_REPO, PRIVATE_REPO, fakePhantom, plan } from "./fakePhantom.ts";

const HOST = "127.0.0.1";
const port = Number(process.env.PORT ?? 8787);
const endpoint = `http://${HOST}:${port}`;
const phantom = fakePhantom({
  endpoint,
  clock: Date.now,
  legacy: !!process.env.FAKE_LEGACY,
  privateAvailable: process.env.FAKE_PRIVATE !== "off",
  ...(process.env.FAKE_RETENTION ? { retentionDays: process.env.FAKE_RETENTION === "forever" ? null : Number(process.env.FAKE_RETENTION) } : {}),
  launch: (body) => /^fail:([a-z-]+)/.exec(body.prompt)?.[1],
  plan: process.env.FAKE_PLAN === "off" ? undefined : plan(process.env.FAKE_PLAN ?? "active"),
  billing: !!process.env.FAKE_BILLING,
  session: process.env.FAKE_SESSION ? { subject: "user_2f6c1b7e90d44a5f" } : undefined,
});
phantom.repositories[0] = { ...FAKE_REPO, url: process.env.FAKE_PUBLIC_REPO ?? "https://github.com/octocat/Hello-World", label: "octocat/Hello-World", permissions: ["read", "publish"] };
// FAKE_PRIVATE_CONNECTED=1 starts with the private repository already connected (skips the consent step).
if (process.env.FAKE_PRIVATE_CONNECTED) phantom.repositories.push({ ...PRIVATE_REPO });

/** CORS for local dev servers only (http://localhost:<port> or http://127.0.0.1:<port>). */
const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

createServer(async (req, res) => {
  const origin = typeof req.headers.origin === "string" && LOCAL_ORIGIN.test(req.headers.origin) ? req.headers.origin : null;
  const cors = {
    ...(origin ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" } : {}),
    // As Phantom: credentials only on the cookie routes.
    ...(origin && req.url?.startsWith("/v1/web-auth/") ? { "Access-Control-Allow-Credentials": "true" } : {}),
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, Idempotency-Key, X-Phantom-Web",
  };
  if (req.method === "OPTIONS") return res.writeHead(204, cors).end();
  if (req.url === "/__approve" && req.method === "POST") {
    for (const [id, consent] of phantom.consents) if (consent.status === "pending") phantom.approve(id);
    return res.writeHead(204, cors).end();
  }
  if (req.url?.startsWith("/__plan") && req.method === "POST") {
    const query = new URL(req.url, endpoint).searchParams;
    const status = query.get("status") ?? "active";
    phantom.accounts.plan = status === "off" ? undefined : status === "unknown" ? { status, plansUrl: "https://suneiro.com/pricing" } : plan(status, query.has("cancel") ? { cancelAtPeriodEnd: query.get("cancel") === "1" } : {});
    if (query.has("billing")) phantom.accounts.billing = query.get("billing") === "1";
    return res.writeHead(204, cors).end();
  }
  if (req.url?.startsWith("/__full") && req.method === "POST") {
    const query = new URL(req.url, endpoint).searchParams;
    phantom.capacity.full = query.get("on") !== "0";
    phantom.capacity.why = query.has("limit") ? { limit: query.get("limit") } : undefined;
    if (query.has("minutes")) for (const task of phantom.tasks.values()) task.executionExpiresAt = Date.now() + Number(query.get("minutes")) * 60_000;
    return res.writeHead(204, cors).end();
  }
  if (req.url === "/__expire" && req.method === "POST") {
    for (const id of phantom.tasks.keys()) phantom.expire(id);
    return res.writeHead(204, cors).end();
  }
  const control = new URL(req.url, endpoint);
  if (req.method === "POST" && ["/__archive", "/__sandbox", "/__forget"].includes(control.pathname)) {
    const query = control.searchParams;
    if (control.pathname === "/__archive") phantom.archive.unavailable = query.get("unavailable") === "1";
    else if (control.pathname === "/__sandbox") phantom.endSandbox(query.get("task"), { keeps: query.get("keeps") === "1", ...(query.get("reason") ? { reason: query.get("reason") } : {}) });
    else phantom.repositories.splice(0, Infinity, ...phantom.repositories.filter((r) => query.has("repo") && r.id !== query.get("repo")));
    return res.writeHead(204, cors).end();
  }
  if (req.method === "POST" && ["/__status", "/__say"].includes(control.pathname)) {
    const query = Object.fromEntries(control.searchParams);
    const id = query.task ?? [...phantom.tasks.keys()].at(-1);
    if (control.pathname === "/__say") phantom.say(id, query.text ?? "Hello");
    else phantom.emit(id, "status", { status: query.status ?? "running", ...(query.step ? { step: query.step } : {}) });
    return res.writeHead(204, cors).end();
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const headers = Object.fromEntries(Object.entries(req.headers).flatMap(([k, v]) => (typeof v === "string" ? [[k, v]] : [])));
  const response = await phantom.fetch(`${endpoint}${req.url}`, { method: req.method, headers, body: chunks.length ? Buffer.concat(chunks).toString("utf8") : undefined });
  res.writeHead(response.status, { ...cors, "Content-Type": response.headers.get("content-type") ?? "application/json" });
  res.end(Buffer.from(await response.arrayBuffer()));
}).listen(port, HOST, () => console.log(`fake Phantom on ${endpoint} (key phantom-test-key, local only)`));
