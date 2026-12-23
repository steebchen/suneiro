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
 * FAKE_PRIVATE=off is a service that can't connect private repositories (as production),
 * FAKE_RETENTION=7 or `forever` what it says about keeping chats (default: nothing), and
 * `POST /__expire` ends every task's storage period and deletes its events.
 */
import { createServer } from "node:http";
import { FAKE_REPO, PRIVATE_REPO, fakePhantom } from "./fakePhantom.ts";

const HOST = "127.0.0.1";
const port = Number(process.env.PORT ?? 8787);
const endpoint = `http://${HOST}:${port}`;
const phantom = fakePhantom({
  endpoint,
  privateAvailable: process.env.FAKE_PRIVATE !== "off",
  ...(process.env.FAKE_RETENTION ? { retentionDays: process.env.FAKE_RETENTION === "forever" ? null : Number(process.env.FAKE_RETENTION) } : {}),
  launch: (body) => /^fail:([a-z-]+)/.exec(body.prompt)?.[1],
  plan: { status: "active", planId: "cloud-pro", currentPeriodEnd: "2027-01-20T00:00:00.000Z", entitled: true, plansUrl: "https://suneiro.com/pricing" },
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
  if (req.url === "/__expire" && req.method === "POST") {
    for (const id of phantom.tasks.keys()) phantom.expire(id);
    return res.writeHead(204, cors).end();
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const headers = Object.fromEntries(Object.entries(req.headers).flatMap(([k, v]) => (typeof v === "string" ? [[k, v]] : [])));
  const response = await phantom.fetch(`${endpoint}${req.url}`, { method: req.method, headers, body: chunks.length ? Buffer.concat(chunks).toString("utf8") : undefined });
  res.writeHead(response.status, { ...cors, "Content-Type": response.headers.get("content-type") ?? "application/json" });
  res.end(Buffer.from(await response.arrayBuffer()));
}).listen(port, HOST, () => console.log(`fake Phantom on ${endpoint} (key phantom-test-key, local only)`));
