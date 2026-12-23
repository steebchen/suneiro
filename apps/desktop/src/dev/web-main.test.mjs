import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Window } from "happy-dom";
import { createServer } from "vite";
import { noAnswer, noteLimits } from "./noAnswer.mjs";

// Web: the page's own entry (main.tsx) when a script doesn't load, when a sign-in comes back to another browser, and while Suneiro Cloud doesn't answer.
const root = fileURLToPath(new URL("../..", import.meta.url));
const { setInterval: every } = globalThis;
// Nothing unmounts the page here.
globalThis.setInterval = (...args) => every(...args).unref();

async function page(url, broken = false) {
  const win = new Window({ url });
  for (const name of ["document", "localStorage", "sessionStorage", "HTMLElement", "Element", "Node", "Event", "KeyboardEvent", "MouseEvent", "MutationObserver", "ResizeObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "innerWidth", "innerHeight"])
    Object.defineProperty(globalThis, name, { value: typeof win[name] === "function" && /^[a-z]/.test(name) ? win[name].bind(win) : win[name], configurable: true, writable: true });
  globalThis.window = win;
  globalThis.CSS ??= {};
  let reloads = 0;
  Object.defineProperty(globalThis, "location", { value: { href: url, origin: new URL(url).origin, reload: () => reloads++ }, configurable: true });
  Object.defineProperty(globalThis, "history", { value: { replaceState: () => {} }, configurable: true });
  win.document.body.innerHTML = '<div id="root"></div>';
  const files = {
    name: "test-files",
    enforce: "pre",
    load(id) {
      if (id.endsWith("/src/styles.css")) return "";
      if (broken && id.endsWith("/src/lib/web/boot.ts")) return 'throw new Error("Failed to fetch dynamically imported module");';
    },
  };
  const server = await createServer({ root, mode: "web", logLevel: "silent", appType: "custom", plugins: [files], server: { middlewareMode: true, hmr: false, watch: null } });
  const doc = win.document;
  return {
    server,
    text: () => doc.body.textContent.replace(/\s+/g, " ").trim(),
    doc,
    reloads: () => reloads,
    button: (name) => [...doc.querySelectorAll("button")].find((b) => b.textContent.trim() === name),
    async until(what, done) {
      for (let i = 0; i < 400; i++) {
        if (done()) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.fail(`timed out: ${what}; the page says: ${doc.body.textContent}`);
    },
  };
}

test("a script that doesn't load: the page says that Suneiro couldn't start, and can be reloaded", { timeout: 60_000 }, async () => {
  const p = await page("https://app.test/", true);
  try {
    await p.server.ssrLoadModule("/src/main.tsx");
    await p.until("the page", () => p.text().includes("Suneiro couldn't start"));
    assert.doesNotMatch(p.text(), /Failed to fetch/);
    p.button("Reload").click();
    assert.equal(p.reloads(), 1);
  } finally {
    await p.server.close();
  }
});

test("a sign-in that comes back to another browser asks for one more, without an alarm", { timeout: 60_000 }, async () => {
  const p = await page("https://app.test/?code=c&state=elsewhere");
  const { fetch } = globalThis;
  try {
    const [{ WEB_CLOUD_ENDPOINT }, { fakePhantom }] = await Promise.all(["/src/lib/web/boot.ts", "/src/dev/fakePhantom.ts"].map((path) => p.server.ssrLoadModule(path)));
    globalThis.fetch = fakePhantom({ endpoint: WEB_CLOUD_ENDPOINT }).fetch;
    await p.server.ssrLoadModule("/src/main.tsx");
    await p.until("the sign-in page", () => p.text().includes("Sign in once more to continue in this browser."));
    const note = [...p.doc.querySelectorAll("p")].find((el) => el.textContent.startsWith("Sign in once more"));
    assert.equal(note.getAttribute("role"), "status");
    assert.doesNotMatch(note.className, /red|danger/);
  } finally {
    globalThis.fetch = fetch;
    await p.server.close();
  }
});

const CONNECTING = "Connecting to Suneiro Cloud…";
const UNREACHABLE = "Suneiro Cloud can't be reached right now.";

/** The first start while the cloud takes the request to `net.hold` and doesn't answer it. Like a browser's, such a request ends only with its signal. */
async function heldStart(hold, body) {
  const p = await page(hold.endsWith("/token") ? "https://app.test/?code=c&state=s" : "https://app.test/");
  sessionStorage.setItem("suneiro.webAuth.pending", JSON.stringify({ verifier: "v", state: "s", redirectUri: "https://app.test/" }));
  const net = { hold, asked: [] };
  const limits = noteLimits();
  const { fetch } = globalThis;
  try {
    const [{ WEB_CLOUD_ENDPOINT }, { fakePhantom }] = await Promise.all(["/src/lib/web/boot.ts", "/src/dev/fakePhantom.ts"].map((path) => p.server.ssrLoadModule(path)));
    const cloud = fakePhantom({ endpoint: WEB_CLOUD_ENDPOINT });
    globalThis.fetch = async (input, init) => {
      const { pathname } = new URL(String(input));
      net.asked.push(pathname);
      return pathname === net.hold || init?.signal?.aborted ? noAnswer(init) : cloud.fetch(input, init);
    };
    await p.server.ssrLoadModule("/src/main.tsx");
    await p.until("the request that gets no answer", () => net.asked.includes(hold));
    await body(p, net, limits);
  } finally {
    globalThis.fetch = fetch;
    limits.restore();
    await p.server.close();
  }
}

for (const path of ["/.well-known/phantom", "/v1/web-auth/refresh", "/v1/web-auth/token"]) {
  test(`no answer from ${path} at the first start: the page says that it is connecting`, { timeout: 60_000 }, () =>
    heldStart(path, async (p) => {
      await p.until("the page", () => p.text() !== "");
      assert.equal(p.text(), CONNECTING);
    }));

  test(`no answer from ${path} within 15 seconds: out of reach, not signed out, and Try again asks again`, { timeout: 60_000 }, () =>
    heldStart(path, async (p, net, limits) => {
      assert.deepEqual(limits.seconds(), [15]);
      limits.end();
      await p.until("the page", () => p.text().includes(UNREACHABLE));
      for (const name of ["Try again", "Sign out", "Help and support"]) assert.ok(p.button(name), name);
      assert.ok(!p.button("Sign in to Suneiro Cloud"));

      // This time the cloud says that nobody is signed in.
      net.hold = null;
      p.button("Try again").click();
      await p.until("the sign-in page", () => p.button("Sign in to Suneiro Cloud"));
      assert.ok(!p.text().includes(UNREACHABLE));
    }));
}
