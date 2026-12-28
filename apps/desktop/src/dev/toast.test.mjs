import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

// The short message at the edge of the window, on the Mac and on the web: each one is there for its own five seconds.
const server = await createServer({ root: fileURLToPath(new URL("../..", import.meta.url)), logLevel: "silent", appType: "custom", server: { middlewareMode: true, hmr: false, watch: null } });
test.after(() => server.close());
const { toast, useStore } = await server.ssrLoadModule("/src/lib/store.ts");
const shown = () => useStore.getState().toast?.text ?? null;
const start = (t) => {
  useStore.setState({ toast: null });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  return (ms) => t.mock.timers.tick(ms);
};

test("a message is there for five seconds", (t) => {
  const wait = start(t);
  toast("Too large");
  wait(4999);
  assert.equal(shown(), "Too large");
  wait(1);
  assert.equal(shown(), null);
});

test("the same message again is there for five seconds of its own", (t) => {
  const wait = start(t);
  toast("Too large");
  wait(4800);
  toast("Too large");
  wait(400);
  assert.equal(shown(), "Too large", "the first one's time was over, not this one's");
  wait(4599);
  assert.equal(shown(), "Too large");
  wait(1);
  assert.equal(shown(), null);
});

test("closed by the user and there again: the first one's time doesn't count either", (t) => {
  const wait = start(t);
  toast("Too large");
  wait(3000);
  useStore.setState({ toast: null });
  toast("Too large", "info");
  wait(4999);
  assert.equal(shown(), "Too large");
  wait(1);
  assert.equal(shown(), null);
});

test("another message in between keeps its own time, too", (t) => {
  const wait = start(t);
  toast("Too large");
  wait(2000);
  toast("Too many");
  wait(2000);
  toast("Too large");
  wait(4999);
  assert.equal(shown(), "Too large");
  wait(1);
  assert.equal(shown(), null);
});
