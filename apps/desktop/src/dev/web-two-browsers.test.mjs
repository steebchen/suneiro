import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createServer } from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { fakePhantom, plan } from "./fakePhantom.ts";

// The same account in two browsers that share nothing but Suneiro Cloud: each has its own process,
// storage, store and modules, and reaches the fake Phantom over HTTP.

async function phantomServer(options) {
  let phantom;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const response = await phantom.fetch(`${phantom.endpoint}${req.url}`, { method: req.method, headers: req.headers, body: chunks.length ? Buffer.concat(chunks).toString("utf8") : undefined });
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  phantom = fakePhantom({ endpoint: `http://127.0.0.1:${server.address().port}`, session: { subject: "user_1" }, plan: plan("active"), ...options });
  return { phantom, stop: () => (server.closeAllConnections(), new Promise((r) => server.close(r))) };
}

async function browser(size) {
  const child = fork(fileURLToPath(new URL("./webAppProcess.mjs", import.meta.url)), [JSON.stringify(size ?? {})], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const waiting = new Map();
  let ids = 0;
  await new Promise((resolve, reject) => {
    child.on("exit", (code) => {
      const gone = new Error(`the browser process ended (${code})`);
      reject(gone);
      for (const { reject: fail } of waiting.values()) fail(gone);
    });
    child.on("message", ({ ready, id, value, error }) => {
      if (ready) return resolve();
      const { resolve: done, reject: fail } = waiting.get(id);
      waiting.delete(id);
      if (error) fail(new Error(error));
      else done(value);
    });
  });
  /** `fn(app, arg)` runs in the browser; it can use nothing from here. */
  const run = (fn, arg) => new Promise((resolve, reject) => {
    waiting.set(++ids, { resolve, reject });
    child.send({ id: ids, source: fn.toString(), arg });
  });
  return {
    run,
    open: (endpoint) => run((app, url) => app.open(url).then(() => {}), endpoint),
    list: () => run((app) => app.titles()),
    look: () => run((app) => app.look()),
    read: (title) => run((app, name) => app.openChat(name).then(() => app.messages()), title),
    stop: () => run((app) => app.stop()).finally(() => child.kill()),
  };
}

test("a chat started and answered in one browser is complete in the other, and in the first after its storage is cleared", { timeout: 180_000 }, async () => {
  const cloud = await phantomServer({ retentionDays: null });
  const browsers = [];
  try {
    for (const size of [{}, { width: 390, height: 844 }]) browsers.push(await browser(size));
    const [one, two] = browsers;
    const { endpoint } = cloud.phantom;
    await one.open(endpoint);
    await two.open(endpoint);
    assert.deepEqual(await two.list(), []);

    // One starts a chat and it is answered. Two only looks at its tab again.
    await one.run((app) => app.newChat("Fix the login\nIt fails on Safari.").then(() => {}));
    await two.look();
    assert.deepEqual(await two.list(), ["Fix the login"]);
    const first = ["user: Fix the login\nIt fails on Safari.", "assistant: Done: Fix the login\nIt fails on Safari."];
    assert.deepEqual(await two.read("Fix the login"), first);
    assert.deepEqual(await one.run((app) => app.messages()), first);

    // Two starts another one; then one goes on in the first, which moves up again in both.
    await two.run((app) => app.newChat("Add docs").then(() => {}));
    await one.look();
    assert.deepEqual(await one.list(), ["Add docs", "Fix the login"]);
    await one.run((app) => app.openChat("Fix the login").then(() => app.send("And Firefox?")));
    assert.deepEqual(await one.list(), ["Fix the login", "Add docs"]);
    await two.look();
    assert.deepEqual(await two.list(), ["Fix the login", "Add docs"]);

    // A new name in one is the name in the other.
    await two.run((app) => app.act(() => app.actions.renameWorkspace(app.s().workspaces[0].id, "Login on Safari and Firefox")));
    await one.look();
    assert.deepEqual(await one.list(), ["Login on Safari and Firefox", "Add docs"]);

    const complete = [...first, "user: And Firefox?", "assistant: Reply: And Firefox?"];
    assert.deepEqual(await two.read("Login on Safari and Firefox"), complete, "also what was written while it was open");

    // Nothing of it was ever in one's storage, so clearing that loses nothing.
    const stored = await one.run((app) => app.stored());
    assert.doesNotMatch(stored, /login|safari|firefox|docs|Done|Reply|hello\.ts/i);
    await one.run((app) => app.clearStorage());
    await one.open(endpoint);
    assert.deepEqual(await one.list(), ["Login on Safari and Firefox", "Add docs"]);
    assert.deepEqual(await one.read("Login on Safari and Firefox"), complete);
    assert.deepEqual(await one.read("Add docs"), ["user: Add docs", "assistant: Done: Add docs"]);

    // Both show the same place in the list, title and messages on the screen.
    const rows = (app) => [...app.doc.querySelectorAll("[data-repo-id] [role=button]")].map((row) => app.text(row.querySelector("span.truncate")));
    assert.deepEqual(await one.run(rows), await two.run(rows));

    // Deleted in one, gone in the other.
    await two.run((app) => app.act(() => app.api.deleteCloudChat(app.s().workspaces.find((w) => w.title === "Add docs").id)));
    await one.look();
    assert.deepEqual(await one.list(), ["Login on Safari and Firefox"]);
    assert.equal(cloud.phantom.requests.filter((r) => r.method === "POST" && r.path === "/v1/tasks").length, 2, "each chat was created once");
  } finally {
    await Promise.allSettled(browsers.map((b) => b.stop()));
    await cloud.stop();
  }
});
