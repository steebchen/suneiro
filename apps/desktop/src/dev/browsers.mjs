import { fork } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { fakePhantom, plan } from "./fakePhantom.ts";

/** The fake Phantom over HTTP, for browsers that are processes of their own. */
export async function phantomServer(options) {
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

/** One browser (webAppProcess.mjs). */
export async function browser(size) {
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
