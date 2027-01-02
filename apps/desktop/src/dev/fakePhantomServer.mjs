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
 * Pull requests: FAKE_PUBLISH=1 is a cloud that offers them (public repositories only), with a GitHub of its own. FAKE_REASON=connected_later
 * (or access_ended) is a task that can't open one, and FAKE_CONNECTED=0 a repository that isn't connected. What the next step does:
 * `POST /__publish?step=commit|push|pr` with `fails=before|after` (its work), `code=…`, `silent=1` (no result until `do=finish`), `interrupted=1` or
 * `cleanup=1`. `slow=2000` keeps every step waiting that long. `do=change` changes the files, `minutes=9` is what is left of every task's machine.
 * Changes: `POST /__changes?do=break` lets every live view fail (`message=…`, `code=…`), `do=silent` leaves it without an answer, `do=works` ends both, and
 * `do=save` saves the newest task's changes now (or those of `task=<id>`; `do=save&nothing=1`: there are none any more).
 * Connecting: `POST /__approve?public=1` connects the public repository until in 30 days (without `public`: a private one), `POST /__revoke?reason=link_expired`
 * ends a waiting link, and `POST /__connect?status=403&code=repository_identity_required` refuses the next ones (without `code`: no more).
 * `slow=5000` lets the address of GitHub take that long, and `POST /__approve?several=3` connects three public ones in one go.
 *
 * Chats: FAKE_LEGACY=1 is the build before server titles (100ba1e). `POST /__archive?unavailable=1`
 * makes stored histories unreadable (0 ends it). FAKE_ARCHIVE_DAYS=30 deletes archived chats after that many days (`off`: the server knows
 * about it, but deletes none; without it: a server from before that), and `POST /__archive?age=27` moves the archiving of the newest archived
 * chat (or `task=<id>`) that many days into the past; one over its date is deleted three hours later. `POST /__sandbox?task=<id>&keeps=1&reason=runner_stopped` ends a task's sandbox (both optional) and
 * `do=limit` lets it reach its time limit (`lost=1`: its machine stops answering), `do=requests` lets it use up its model requests, `do=paused` (or `gone`) says that its files are kept (or not), and `do=fail` that it couldn't be continued.
 * `do=stopped`, `failed` or `exited` ends it before its limit instead: the cloud's look after a Stop, a failed turn, or the end of the agent's program.
 * `do=files` says which files that pause cost (`message=…`, `off=1`: commit and push are refused now, `off=0`: not any more), and `do=noStart` ends a task that waits because its machine never became ready. With `limited=1` that and `do=fail` say that no machine can be started for a while.
 * `POST /__forget?repo=<id>` takes a repository away from the account (all of them without `repo`).
 * A message starting with `fail:waits` starts a task that stays queued. `POST /__status?status=provisioning&step=sandbox`
 * (then `repository`, `agent`; `status=ready`, `running`) moves the newest task on, and `POST /__say?text=Hello` lets its agent speak.
 *
 * Models: FAKE_MODELS=1 offers one named model, as production, 2 two of one agent, 3 also another agent's. `POST /__models?gone=<id>`
 * withdraws one (`back=<id>` offers it again). Without FAKE_MODELS they are two agents with one model each and without names, as from an older service.
 * Machines: FAKE_MACHINES=1 offers three for the user's tasks, with the smallest as the default. Without it there is nothing to choose, as from an older service.
 *
 * Messages while a turn runs: FAKE_RUNS=1 lets every turn run until `POST /__turn?do=finish` (or `fail`), and FAKE_QUEUE=1 does that and keeps
 * the waiting messages in the cloud (`features.messageQueue`). `do=stopSlowly` makes a stop take until `do=stopped`, `do=noPlace` leaves the next message without a place
 * (`limit=dailyTurns`: refused for the day) until `do=place`, `do=holdRanOut` ends every editor's hold, `do=queueOff` switches the queue off as an operator does (`do=queueOn`: on again), and `do=ask` asks a question. All are about the newest task, or `task=<id>`.
 *
 * Several repositories: FAKE_REPOSITORIES=1 lets one task have up to four, and starts with the private repository connected. `POST /__forget?repo=github_77` takes that one away.
 *
 * What a turn used: `POST /__usage?usd=0.42&tokens=12000` reports it in the newest task (or `task=<id>`); without `usd` only the
 * tokens, and `context=28500` fills the context window, too. FAKE_PAYER=api_key makes new tasks run on the user's own key
 * (default: `ploy_ai`, the included model); any other word is a payer the app doesn't know, `none` leaves it out.
 *
 * Root: FAKE_ROOT=1 offers the Root chat (`fakeRoot.ts`), FAKE_ROOT_MODELS=1 with one model, `none` as a service from before the
 * choice. It answers a message after a second, one that contains "slowly" after ten, and one that contains "in detail" with a long
 * text over eight, after a look at the projects. What it writes meanwhile is there for whoever asks (`drafts=1`); FAKE_ROOT_DRAFTS=0 is a service from before that. It answers `Start a task in <project> to <what>` with a card.
 * `POST /__root?do=withdraw&model=<id>` (the model in use without `model`; `tell=1` says it in the chat at once), `do=fail&code=…&message=…` (the
 * next answer), `do=refuse&on=message|model|delete|answer|memory|memories&status=429&code=root_limit_reached&scope=account` (`do=allow` ends it),
 * `do=delete` (as on another device), `do=event&type=compacted`, `do=off`, `do=on`, and
 * `do=note&kind=finished|failed|waiting|question&text=…` (of the newest task, or `task=<id>`). Root answers a note, unless its limit is
 * reached (`do=refuse&code=root_limit_reached`), its model is gone or it is busy. FAKE_ROOT_NOTES=0 is a service from before the rows.
 * FAKE_ROOT_CLAUDE=1 lets the account connect its own Claude: a made-up text does, `sk-ant-api` or `sk-ant-oat` and
 * 20 characters more, and nothing is sent to Anthropic. Never paste a real token or key. `do=claude&state=connected|not_accepted|ended` (`kind=api_key`; `state=none` takes it away, `next=not_accepted` is for the next one),
 * and `listed=0` takes the account off the list (`listed=1`: back on it). A stored one can still be removed then, and with `do=off`.
 * `do=refuse&on=claude&code=claude_refused` refuses a change, and `on=claudeRead` the page.
 * What Root remembers: it saves the words after "Remember that". `do=save&text=…&project=1&source=task&task=<id>` adds an entry (all but the
 * text optional; `task` is the chat it came from, and deleting that takes it along), `do=event&type=compacted` and
 * `do=event&type=memory_reset` are the rows about Root's own memory, `do=refuse&on=memory&status=507&code=root_memory_full` refuses every
 * change of an entry, and `on=memories` the list.
 */
import { createServer } from "node:http";
import { FAKE_REPO, PRIVATE_REPO, fakePhantom, plan } from "./fakePhantom.ts";
import { fakeRoot, ROOT_MODELS } from "./fakeRoot.ts";
import { FROM_CHATS } from "../lib/root.ts";

const HOST = "127.0.0.1";
const port = Number(process.env.PORT ?? 8787);
const endpoint = `http://${HOST}:${port}`;
const named = (family, ...models) => ({ family, available: true, images: true, models: models.map(([id]) => id), modelDetails: models.map(([id, name]) => ({ id, name })) });
const LUNA = ["gpt-6-luna", "GPT-6 Luna"];
const ASTRA = ["gpt-6-astra", "GPT-6 Astra"];
const agents = { 1: [named("codex", LUNA)], 2: [named("codex", LUNA, ASTRA)], 3: [named("codex", LUNA, ASTRA), named("claude", ["claude-haiku-5", "Claude Haiku 5"])] }[process.env.FAKE_MODELS];
const runs = !!(process.env.FAKE_RUNS || process.env.FAKE_QUEUE);
const features = process.env.FAKE_QUEUE ? { messageQueue: true } : undefined;
const publish = !!process.env.FAKE_PUBLISH;
const several = !!process.env.FAKE_REPOSITORIES;
const phantom = fakePhantom({
  publish,
  ...(agents ? { agents } : {}),
  endpoint,
  clock: Date.now,
  legacy: !!process.env.FAKE_LEGACY,
  ...(process.env.FAKE_ARCHIVE_DAYS ? { archiveDays: Number(process.env.FAKE_ARCHIVE_DAYS) || null } : {}),
  privateAvailable: process.env.FAKE_PRIVATE !== "off",
  ...(process.env.FAKE_RETENTION ? { retentionDays: process.env.FAKE_RETENTION === "forever" ? null : Number(process.env.FAKE_RETENTION) } : {}),
  launch: (body) => /^fail:([a-z-]+)/.exec(body.prompt)?.[1] ?? (runs ? "keeps-running" : undefined),
  ...(runs ? { repliesRun: true } : {}),
  ...(publish ? { features: { ...features, privateRepositories: false } } : {}),
  ...(process.env.FAKE_QUEUE ? { features: Object.assign(features, publish ? { privateRepositories: false } : {}), limits: { maxQueuedMessages: 5 } } : {}),
  ...(several ? { features: { ...features, multiRepositoryTasks: true }, limits: { maxTaskRepositories: 4, ...(process.env.FAKE_QUEUE ? { maxQueuedMessages: 5 } : {}) } } : {}),
  plan: process.env.FAKE_PLAN === "off" ? undefined : plan(process.env.FAKE_PLAN ?? "active"),
  billing: !!process.env.FAKE_BILLING,
  ...(process.env.FAKE_MACHINES ? { machineSizes: { selected: "small", options: [{ id: "small", cpus: 2, memoryGb: 4, goodFor: "Small changes, docs and light scripts" }, { id: "medium", cpus: 4, memoryGb: 8, goodFor: "Most projects: installs, tests and normal builds" }, { id: "large", cpus: 8, memoryGb: 16, goodFor: "Big builds, large monorepos and several services at once" }] } } : {}),
  ...(process.env.FAKE_PAYER ? { credentialSource: process.env.FAKE_PAYER === "none" ? undefined : process.env.FAKE_PAYER } : {}),
  session: process.env.FAKE_SESSION ? { subject: "user_2f6c1b7e90d44a5f" } : undefined,
});
phantom.repositories[0] = { ...FAKE_REPO, url: process.env.FAKE_PUBLIC_REPO ?? "https://github.com/octocat/Hello-World", label: "octocat/Hello-World", permissions: process.env.FAKE_CONNECTED === "0" ? ["read"] : ["read", "publish"], ...(publish && process.env.FAKE_CONNECTED !== "0" ? { connectedUntil: Date.now() + 30 * 86_400_000 } : {}) };
// The default branch of the repository above.
phantom.publishing.bases.add("master");
if (process.env.FAKE_REASON) Object.assign(phantom.publishing, { available: false, reason: process.env.FAKE_REASON });
/** What every live view does (`/__changes`); null: it works. */
let liveView = null;
/** How long each step takes (`slow`). */
let slow = 0;
// FAKE_PRIVATE_CONNECTED=1 starts with the private repository already connected (skips the consent step).
if (process.env.FAKE_PRIVATE_CONNECTED || several) phantom.repositories.push({ ...PRIVATE_REPO });

const LONG = `Two of your tasks need you, and one is done.

**Waiting for you**

1. **octocat/Hello-World · Add a dark theme** asks whether the theme should follow the system.
2. **octocat/Hello-World · Fix the sign-in** wants to run \`npm test\`.

**Done**

- *Update the README* finished an hour ago. It changed one file and has no open question.

I'd start with the sign-in, because its answer takes a second. The theme can wait until you know what you want. Shall I tell the first task to follow the system?`;
const pause = (ms) => new Promise((go) => setTimeout(go, ms));
/** Writes it word by word. */
const write = async (words, ms, show) => {
  const parts = words.split(/(?<=\s)/);
  for (let i = 1; i <= parts.length; i++) {
    show(parts.slice(0, i).join(""));
    await pause(ms / parts.length);
  }
  return words;
};

/** Root's model: a script that knows one command. */
const answer = async (text, call, show) => {
  await pause(1_000);
  if (/in detail/i.test(text)) {
    await write("I'll look at your projects first.", 1_000, show);
    await call("list_projects", {});
    await pause(500);
    return write(LONG, 6_000, show);
  }
  if (/slowly/i.test(text)) await pause(9_000);
  if (text.startsWith(FROM_CHATS)) return "One of your tasks has news. Open it to see more.";
  const [, fact] = /^remember that (.+)$/is.exec(text) ?? [];
  if (fact) {
    const kept = await call("remember", { text: fact, kind: "preference" });
    return kept.error ? `I didn't save that: ${kept.error}` : "I'll keep that in mind.";
  }
  const [, project, prompt] = /^start a task in (\S+) to (.+)$/is.exec(text) ?? [];
  if (!prompt) return "Nothing needs you right now.";
  const { projects } = await call("list_projects", {});
  const found = projects.find((x) => x.name.toLowerCase().includes(project.toLowerCase()));
  if (!found) return `I don't know a project called ${project}.`;
  const held = await call("start_chat", { projectId: found.projectId, prompt });
  return held.held ? "I'll start it once you allow it." : `That didn't work: ${held.error}`;
};
const offered = { 1: ROOT_MODELS.slice(0, 1), none: null }[process.env.FAKE_ROOT_MODELS];
const root = process.env.FAKE_ROOT ? fakeRoot(phantom, answer, undefined, { atOnce: true, clock: Date.now, noteRows: process.env.FAKE_ROOT_NOTES !== "0", drafts: process.env.FAKE_ROOT_DRAFTS !== "0", claude: !!process.env.FAKE_ROOT_CLAUDE, ...(offered === undefined ? {} : { models: offered }) }) : null;
const controlRoot = ({ cloud, notes }, q) => {
  switch (q.do) {
    case "withdraw":
      return cloud.withdraw(q.model ?? cloud.model, q.tell === "1");
    case "fail":
      return void (cloud.fail = { code: q.code ?? "root_turn_timeout", message: q.message ?? "Root's turn took too long and was stopped." });
    case "refuse":
      return void (cloud.refuse[q.on ?? "message"] = { status: Number(q.status ?? 409), code: q.code ?? "root_busy", details: q.scope ? { scope: q.scope } : {} });
    case "allow":
      return void (cloud.refuse = {});
    case "delete":
      return cloud.remove();
    case "event":
      return void cloud.emit(q.type ?? "compacted", {});
    case "save":
      return void cloud.save(q.text ?? "Use tabs, not spaces.", { source: q.source, ...(q.project ? { projectId: phantom.repositories[0].id } : {}), chats: q.task ? [q.task] : [] });
    case "claude":
      if (q.next) cloud.claudeState = q.next;
      if (q.listed) cloud.claudeAllowed = q.listed === "1";
      if (q.state) cloud.claude = q.state === "none" ? null : { kind: q.kind ?? "plan_token", addedAt: new Date().toISOString(), state: q.state };
      return;
    case "note":
      // Its turn goes on after this answer.
      return void notes([{ taskId: q.task ?? [...phantom.tasks.keys()].at(-1), kind: q.kind ?? "finished", text: q.text ?? "Done." }]).catch(console.error);
    case "off":
    case "on":
      return void (cloud.off = q.do === "off");
  }
};

/** CORS for local dev servers only (http://localhost:<port> or http://127.0.0.1:<port>). */
const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

createServer(async (req, res) => {
  const origin = typeof req.headers.origin === "string" && LOCAL_ORIGIN.test(req.headers.origin) ? req.headers.origin : null;
  const cors = {
    ...(origin ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" } : {}),
    // As Phantom: credentials only on the cookie routes.
    ...(origin && req.url?.startsWith("/v1/web-auth/") ? { "Access-Control-Allow-Credentials": "true" } : {}),
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, Idempotency-Key, X-Phantom-Web",
  };
  if (req.method === "OPTIONS") return res.writeHead(204, cors).end();
  if (req.url?.startsWith("/__approve") && req.method === "POST") {
    const several = Number(new URL(req.url, endpoint).searchParams.get("several") ?? 0);
    if (several) {
      const chosen = Array.from({ length: several }, (_, i) => (i ? { ...PRIVATE_REPO, id: `github_90${i}`, label: `octo/project-${i}`, url: `https://github.com/octo/project-${i}`, visibility: "public" } : { ...phantom.repositories[0] }));
      for (const [id, consent] of phantom.consents) if (consent.status === "pending") phantom.approveAll(id, chosen);
      return res.writeHead(204, cors).end();
    }
    const isPublic = new URL(req.url, endpoint).searchParams.has("public");
    for (const [id, consent] of phantom.consents) if (consent.status === "pending") phantom.approve(id, isPublic ? { ...phantom.repositories[0] } : undefined, isPublic ? Date.now() + 30 * 86_400_000 : undefined);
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
    if (control.pathname === "/__archive" && query.has("age")) {
      const task = phantom.tasks.get(query.get("task")) ?? [...phantom.tasks.values()].findLast((t) => t.status === "archived");
      if (task) task.archivedAt = Date.now() - Number(query.get("age")) * 86_400_000;
    } else if (control.pathname === "/__archive") phantom.archive.unavailable = query.get("unavailable") === "1";
    else if (control.pathname === "/__sandbox" && query.has("do")) {
      const id = query.get("task") ?? [...phantom.tasks.keys()].at(-1);
      if (query.get("do") === "limit") phantom.reachLimit(id, { lost: query.get("lost") === "1" });
      else if (query.get("do") === "fail") phantom.continueFails(id, query.get("limited") === "1" ? "limited" : "failed");
      else if (query.get("do") === "noStart") phantom.startFails(id, query.get("limited") === "1" ? "limited" : "failed");
      else if (query.get("do") === "files") {
        if (query.has("off")) phantom.publishing.compared = query.get("off") !== "1";
        if (query.has("message") || !query.has("off")) phantom.filesAfterPause(id, { ...(query.get("message") ? { message: query.get("message") } : {}), compared: phantom.publishing.compared });
      }
      else if (query.get("do") === "requests") phantom.requestsUsedUp(id);
      else if (["failed", "exited", "stopped"].includes(query.get("do"))) phantom.endsEarly(id, query.get("do"));
      else phantom.pauseDone(id, { gone: query.get("do") === "gone" });
    } else if (control.pathname === "/__sandbox") phantom.endSandbox(query.get("task") ?? [...phantom.tasks.keys()].at(-1), { keeps: query.get("keeps") === "1", ...(query.get("reason") ? { reason: query.get("reason") } : {}) });
    else phantom.repositories.splice(0, Infinity, ...phantom.repositories.filter((r) => query.has("repo") && r.id !== query.get("repo")));
    return res.writeHead(204, cors).end();
  }
  if (req.method === "POST" && ["/__status", "/__say", "/__usage"].includes(control.pathname)) {
    const query = Object.fromEntries(control.searchParams);
    const id = query.task ?? [...phantom.tasks.keys()].at(-1);
    if (control.pathname === "/__say") phantom.say(id, query.text ?? "Hello");
    else if (control.pathname === "/__usage") {
      if (query.context) phantom.emit(id, "acp", { update: { sessionUpdate: "usage_update", used: Number(query.context), size: 1_000_000 } });
      phantom.emit(id, "usage", { inputTokens: Number(query.tokens ?? 12_000), outputTokens: 0, ...(query.usd ? { cost: { amount: Number(query.usd), currency: "USD" } } : {}) });
    } else phantom.emit(id, "status", { status: query.status ?? "running", ...(query.step ? { step: query.step } : {}) });
    return res.writeHead(204, cors).end();
  }
  if (req.method === "POST" && ["/__publish", "/__revoke", "/__connect"].includes(control.pathname)) {
    const q = Object.fromEntries(control.searchParams);
    if (control.pathname === "/__revoke") for (const [id, consent] of phantom.consents) consent.status === "pending" && phantom.revoke(id, q.reason);
    if (control.pathname === "/__connect") {
      phantom.connecting.refuse = q.code ? { status: Number(q.status ?? 409), code: q.code } : undefined;
      Object.defineProperty(phantom.connecting, "answer", { configurable: true, get: () => (q.slow ? pause(Number(q.slow)) : undefined) });
    }
    if (control.pathname !== "/__publish") return res.writeHead(204, cors).end();
    if (q.slow !== undefined) slow = Number(q.slow);
    if (q.step) phantom.publishing.next[q.step] = { ...(q.fails ? { fails: q.fails } : {}), ...(q.code ? { code: q.code } : {}), ...(q.silent ? { silent: true } : {}), ...(q.interrupted ? { interrupted: true } : {}), ...(q.cleanup ? { cleanup: true } : {}) };
    if (q.minutes) for (const task of phantom.tasks.values()) task.executionExpiresAt = Date.now() + Number(q.minutes) * 60_000;
    if (q.do === "change") phantom.change(q.task ?? [...phantom.tasks.keys()].at(-1));
    if (q.do === "finish") for (const command of [...phantom.commands.values()]) if (command.step) phantom.finishStep(command.id);
    return res.writeHead(204, cors).end();
  }
  if (req.method === "POST" && control.pathname === "/__changes") {
    const q = Object.fromEntries(control.searchParams);
    if (q.do === "save") phantom.saveChanges(phantom.tasks.get(q.task ?? [...phantom.tasks.keys()].at(-1)), ...(q.nothing ? [""] : []));
    else liveView = q.do === "break" ? { fails: "before", message: q.message ?? "Symlinks and special files are not allowed", ...(q.code ? { code: q.code } : {}) } : q.do === "silent" ? { silent: true } : null;
    return res.writeHead(204, cors).end();
  }
  if (req.method === "POST" && control.pathname === "/__turn") {
    const q = Object.fromEntries(control.searchParams);
    const id = q.task ?? [...phantom.tasks.keys()].at(-1);
    ({
      finish: () => phantom.finish(id, q.text),
      fail: () => phantom.finish(id, "", "failed"),
      stopSlowly: () => (phantom.stops.slow = true),
      stopped: () => phantom.stopped(id),
      noPlace: () => (phantom.places.refuse = { code: "plan_limit_reached", limit: q.limit ?? "maxConcurrentTasks" }),
      place: () => phantom.placeFree(id),
      holdRanOut: () => phantom.holdRanOut(id),
      queueOff: () => features && ((features.messageQueue = false), [...phantom.tasks.keys()].forEach(phantom.pass)),
      queueOn: () => features && (features.messageQueue = true),
      ask: () => phantom.ask(id, "question", crypto.randomUUID()),
    })[q.do]?.();
    return res.writeHead(204, cors).end();
  }
  if (agents && req.method === "POST" && control.pathname === "/__models") {
    const [gone, back] = ["gone", "back"].map((name) => control.searchParams.get(name));
    for (const agent of agents) agent.models = agent.modelDetails.map((m) => m.id).filter((id) => id === back || (id !== gone && agent.models.includes(id)));
    return res.writeHead(204, cors).end();
  }
  if (root && req.method === "POST" && control.pathname === "/__root") {
    controlRoot(root, Object.fromEntries(control.searchParams));
    return res.writeHead(204, cors).end();
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const step = (slow || liveView) && /\/workspace$/.test(control.pathname) && JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}").operation;
  if (slow && ["commit", "push", "pr"].includes(step) && !phantom.publishing.next[step]) {
    phantom.publishing.next[step] = { silent: true };
    setTimeout(() => {
      const command = [...phantom.commands.values()].find((c) => c.step && c.payload.operation === step);
      if (command) phantom.finishStep(command.id, {});
    }, slow);
  }
  if (step === "review" && liveView) phantom.publishing.next.review = liveView;
  const headers = Object.fromEntries(Object.entries(req.headers).flatMap(([k, v]) => (typeof v === "string" ? [[k, v]] : [])));
  const response = await (root ?? phantom).fetch(`${endpoint}${req.url}`, { method: req.method, headers, body: chunks.length ? Buffer.concat(chunks).toString("utf8") : undefined });
  res.writeHead(response.status, { ...cors, "Content-Type": response.headers.get("content-type") ?? "application/json" });
  res.end(Buffer.from(await response.arrayBuffer()));
}).listen(port, HOST, () => console.log(`fake Phantom on ${endpoint} (key phantom-test-key, local only)`));
