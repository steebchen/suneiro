import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";
import { createServer } from "vite";

// Mac app: the machine for cloud tasks. The default and the pick go to the core as their own commands; what the core does with them is in
// crates/core/src/cloud/machine_tests.rs.
const win = new Window({ url: "http://localhost/", width: 1440, height: 900 });
for (const name of ["document", "localStorage", "sessionStorage", "HTMLElement", "Element", "Node", "Event", "KeyboardEvent", "MouseEvent", "MutationObserver", "ResizeObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "innerWidth", "innerHeight"])
  Object.defineProperty(globalThis, name, { value: typeof win[name] === "function" && /^[a-z]/.test(name) ? win[name].bind(win) : win[name], configurable: true, writable: true });
globalThis.window = win;
globalThis.CSS ??= {};
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
win.document.hasFocus = () => true;
win.HTMLElement.prototype.scrollIntoView ??= () => {};

const server = await createServer({ root: fileURLToPath(new URL("../..", import.meta.url)), logLevel: "silent", appType: "custom", server: { middlewareMode: true, hmr: false, watch: null } });
test.after(() => server.close());
const load = (path) => server.ssrLoadModule(path);
const [{ setTransport }, { setPlatform, IS_WEB }] = await Promise.all(["/src/lib/transport.ts", "/src/lib/platform.ts"].map(load));

const SMALL = { id: "small", cpus: 2, memoryGb: 4, goodFor: "Small changes" };
const LARGE = { id: "large", cpus: 8, memoryGb: 16, goodFor: "Big builds" };
const both = () => ({ selected: "small", options: [SMALL, LARGE] });
const GONE = "This machine is no longer offered. Your default is used.";
const REFUSED = "This machine isn't available right now. Choose another one, or try again later.";
/** The core, with one cloud task that hasn't started, or runs on `runsOn`. `pick`, `save`, `send`: what comes before its answer. */
const core = { calls: [], sizes: null, emit: null, picked: null, started: false, runsOn: undefined, pick: null, save: null, send: null };
const session = { id: "chat", workspaceId: "ws", agentId: "codex", acpSessionId: null, title: "", createdAt: 1, model: "gpt-cheap", effort: null, parentSessionId: null };
const task = () => ({ type: "cloudTask", sessionId: "chat", taskId: "task", repositoryId: "repo", publish: null, executionExpiresAt: null, ended: false, ...(core.runsOn ? { machineSize: core.runsOn } : {}) });
const picked = () => ({ type: "cloudMachine", sessionId: "chat", size: core.picked });
const COMMANDS = {
  session_accounts: () => ({}),
  get_settings: () => ({ theme: "system", loadout: [], enabledAgents: ["codex"], opencodeModels: [] }),
  chrome_info: () => ({ available: false, extensionUrl: null, status: null }),
  supervision_inbox: () => [],
  usage: () => [],
  agent_status: () => [],
  list_repos: () => [{ id: "repo", name: "octo/hello", path: "/tmp/hello", defaultBranch: "main" }],
  list_workspaces: () => [{ id: "ws", repoId: "repo", name: "Cloud", branch: "main", baseBranch: "main", path: "phantom://ws", status: "ready", createdAt: 1, title: "", archivedAt: null, unread: false }],
  list_sessions: () => [session],
  session_events: () => [],
  cloud_account: () => ({ configured: true, endpoint: "https://cloud.test", connected: true, subject: "user_1", notice: null }),
  cloud_config: () => ({ endpoint: "https://cloud.test" }),
  cloud_connections: () => ({ connections: [], agents: [] }),
  cloud_capabilities: () => ({ schemaVersion: 1, agents: [{ family: "codex", available: true, images: true, models: ["gpt-cheap"] }], features: { events: true }, ...(core.sizes ? { machineSizes: structuredClone(core.sizes) } : {}) }),
  connect_session: () => core.emit([...(core.picked && !core.started ? [picked()] : []), ...(core.started ? [task()] : []), { type: "cloudConnection", sessionId: "chat", connected: true, error: null, ...(core.started ? { taskId: "task" } : {}) }, { type: "sessionState", sessionId: "chat", state: "idle", error: null }]),
  cloud_set_machine_size: async ({ size }) => {
    await core.save?.();
    core.sizes = { ...core.sizes, selected: size };
    return { machineSizes: structuredClone(core.sizes) };
  },
  cloud_pick_machine: async ({ size }) => {
    await core.pick;
    core.picked = size;
    core.emit([picked()]);
  },
  send_prompt: async () => {
    // The words of `picked_machine` in crates/core/src/cloud/machine.rs.
    if (core.picked && !core.sizes?.options.some((o) => o.id === core.picked)) throw { outcome: "refused", message: "This machine is no longer offered in Suneiro Cloud (machine_size_unavailable); nothing was sent." };
    await core.send?.();
  },
};
setTransport({
  kind: "tauri",
  subscribe: async (listener) => void (core.emit = listener),
  stream: async () => {},
  invoke: async (command, args) => {
    core.calls.push([command, args]);
    return COMMANDS[command] ? COMMANDS[command](args) : command.startsWith("list_") ? [] : null;
  },
});
setPlatform({
  kind: "desktop",
  openUrl: async () => {}, pickDirectory: async () => null, pickFiles: async () => [], pickBlobs: async () => [], confirm: async () => false,
  notify: async () => {}, hasBadge: () => false, setBadgeCount: async () => {}, reportError: async () => {},
  onMenu: () => () => {}, onUpdate: () => () => {}, onFileDrop: () => () => {},
});
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await load("/src/App.tsx");
const { CloudSettings } = await load("/src/components/CloudSettings.tsx");
const { refreshPlan } = await load("/src/components/Paywall.tsx");
const { actions, useStore } = await load("/src/lib/store.ts");
const { useMachines } = await load("/src/lib/machineStore.ts");
const initial = [useStore.getState(), useMachines.getState()];

const doc = win.document;
const $ = (selector) => doc.querySelector(selector);
const text = (el) => el?.textContent.replace(/\s+/g, " ").trim() ?? null;
const settle = (ms = 0) => act(() => new Promise((r) => setTimeout(r, ms)));
const until = async (what, done) => {
  for (let i = 0; i < 400; i++) {
    if (done()) return;
    await settle(5);
  }
  assert.fail(`timed out: ${what}`);
};
const click = (el) => act(async () => el.click());
const composer = () => $("[data-composer]");
const calls = (command) => core.calls.filter(([name]) => name === command).map(([, args]) => args);
const type = (value) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value").set.call(composer(), value);
    composer().dispatchEvent(new win.Event("input", { bubbles: true }));
  });
const enter = () => act(async () => void composer().dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
const picker = () => $('main button[aria-haspopup=menu][aria-label^="Machine: "]');
const shown = () => text($("main [data-cloud-machine] [aria-hidden], main button [data-cloud-machine]"));
const notice = () => text($("main [data-machine-notice]"));
const toasted = () => useStore.getState().toast?.text ?? null;
const pick = async (at) => {
  await click(picker());
  await click([...doc.querySelectorAll("[role=menuitemradio]")][at]);
};
const render = async (element, body) => {
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const ui = createRoot(container);
  try {
    await act(async () => ui.render(element));
    await body();
  } finally {
    await act(async () => ui.unmount());
    container.remove();
  }
};
const run = async (more, body) => {
  Object.assign(core, { calls: [], sizes: both(), picked: null, started: false, runsOn: undefined, pick: null, save: null, send: null, ...more });
  useStore.setState(initial[0], true);
  useMachines.setState(initial[1], true);
  await render(createElement(App), async () => {
    await until("the app", () => useStore.getState().ready);
    await act(async () => actions.selectWorkspace("ws"));
    await until("the chat", () => composer() && useStore.getState().views.chat?.cloudConnection?.connected && Object.keys(useStore.getState().cloudFeatures).length);
    await body();
  });
};

test("without a list nothing is shown and nothing asked", () =>
  run({ sizes: null }, async () => {
    assert.equal(IS_WEB, false, "the Mac app's build");
    assert.equal(text($("[data-cloud-machine]")), null);
    await type("Fix it");
    await enter();
    await until("sent", () => calls("send_prompt").length);
    assert.deepEqual([calls("cloud_pick_machine"), calls("cloud_set_machine_size")], [[], []]);
    await render(createElement(CloudSettings), async () => {
      await settle(10);
      assert.equal(text($("[data-machine-size]")), null);
    });
  }));

test("the settings: below the plan, and the choice goes to the core with nothing but the size", () =>
  run({}, async () => {
    await render(createElement(CloudSettings), async () => {
      await until("the machines", () => $("[data-machine-size]"));
      const radios = () => [...doc.querySelectorAll("[data-machine-size] [role=radio]")];
      const checked = () => radios().map((r) => r.getAttribute("aria-checked"));
      assert.deepEqual(radios().map(text), ["2 CPUs · 4 GB memorySmall changes", "8 CPUs · 16 GB memoryBig builds"]);
      core.save = () => Promise.reject("Suneiro Cloud refused this (machine_size_unavailable, HTTP 409); it was not retried.");
      await click(radios()[1]);
      await until("the sentence", () => /isn't available/.test(text($("[data-machine-size]"))));
      assert.match(text($("[data-machine-size]")), /This machine isn't available right now\. Your default hasn't changed\.$/);
      assert.deepEqual(checked(), ["true", "false"]);
      core.save = () => Promise.reject("Cloud request acknowledgement uncertain; reconnect to reconcile server state. The command was not retried.");
      await click(radios()[1]);
      await until("the sentence", () => /Couldn't save/.test(text($("[data-machine-size]"))));
      assert.match(text($("[data-machine-size]")), /Couldn't save the machine size\. Your old one still applies\.Try again$/);
      core.save = null;
      await click([...$("[data-machine-size]").querySelectorAll("button")].find((b) => text(b) === "Try again"));
      await until("saved", () => checked()[1] === "true");
      assert.deepEqual(calls("cloud_set_machine_size"), Array(3).fill({ size: "large" }));
      assert.doesNotMatch(text($("[data-machine-size]")), /Couldn't|HTTP/);
    });
  }));

test("a pick goes to the core for this chat; a message sent at once goes out after it, and only then", () =>
  run({}, async () => {
    assert.equal(shown(), "2 CPUs · 4 GB");
    let store;
    core.pick = new Promise((go) => (store = go));
    await type("Fix it");
    await pick(1);
    await enter();
    await settle(20);
    assert.equal(calls("send_prompt").length, 0);
    await act(async () => store());
    await until("sent", () => calls("send_prompt").length);
    assert.deepEqual(calls("cloud_pick_machine"), [{ sessionId: "chat", size: "large" }]);
    assert.deepEqual(calls("cloud_set_machine_size"), []);
    assert.equal(calls("send_prompt").length, 1);
  }));

test("a pick that couldn't be stored: the message doesn't go out on another machine than the user wanted", () =>
  run({}, async () => {
    core.pick = Promise.reject("database is locked");
    core.pick.catch(() => {});
    await type("Fix it");
    await click(picker());
    await act(async () => {
      doc.querySelectorAll("[role=menuitemradio]")[1].click();
      composer().dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await until("back", () => composer().value === "Fix it" && toasted());
    assert.equal(calls("send_prompt").length, 0);
    assert.equal(shown(), "2 CPUs · 4 GB");
  }));

test("the pick of an earlier start of the app is there again, and back to the default takes it out of the core", () =>
  run({ picked: "large" }, async () => {
    await until("the pick", () => shown() === "8 CPUs · 16 GB");
    await pick(0);
    await until("the default", () => shown() === "2 CPUs · 4 GB");
    assert.deepEqual(calls("cloud_pick_machine"), [{ sessionId: "chat", size: null }]);
  }));

test("a machine that is gone, as only the core knows: the notice, the text is back, and the core has no pick any more", () =>
  run({ picked: "large" }, async () => {
    await until("the pick", () => shown() === "8 CPUs · 16 GB");
    await type("Fix it");
    core.sizes = { selected: "medium", options: [SMALL, { id: "medium", cpus: 4, memoryGb: 8 }] };
    await enter();
    await until("the notice", notice);
    assert.equal(notice(), GONE);
    assert.equal(toasted(), null, "said once");
    assert.equal(composer().value, "Fix it");
    assert.equal(core.picked, null);
    assert.equal(shown(), "4 CPUs · 8 GB");
    assert.doesNotMatch(text(doc.body), /machine_size|HTTP|nothing was sent/);
    await enter();
    await until("sent", () => calls("send_prompt").length === 2);
  }));

test("the cloud refuses a machine that it still lists: a sentence, and the text is back", () =>
  run({ picked: "large" }, async () => {
    await until("the pick", () => shown() === "8 CPUs · 16 GB");
    await type("Fix it");
    core.send = async () => {
      throw { outcome: "refused", message: "Suneiro Cloud refused this (machine_size_unavailable, HTTP 409); it was not retried." };
    };
    await enter();
    await until("the sentence", toasted);
    assert.equal(toasted(), REFUSED);
    assert.equal(composer().value, "Fix it");
    assert.equal(notice(), null);
    assert.equal(shown(), "8 CPUs · 16 GB");
  }));

for (const [runsOn, expected] of [["large", "8 CPUs · 16 GB"], [undefined, null], ["huge", null]])
  test(`a started task shows what the cloud says it runs on: ${runsOn ?? "nothing"}`, () =>
    run({ started: true, runsOn }, async () => {
      await settle(20);
      assert.equal(shown(), expected);
      assert.equal(text(picker()), null);
      if (expected) assert.equal($("main [data-cloud-machine]").title, "A task keeps its machine. Start a new task to use another one.");
    }));

// An account can get or lose the choice while the app is open.
const look = () => act(async () => void win.dispatchEvent(new win.Event("focus")));

test("the choice begins while a new task is open: back in the app the picker is there, and the text stays", () =>
  run({ sizes: null }, async () => {
    await type("Fix it");
    assert.equal(shown(), null);
    core.sizes = both();
    await look();
    await until("the picker", picker);
    assert.equal(composer().value, "Fix it");
  }));

test("... and when the user asks for the plan again", () =>
  run({ sizes: null }, async () => {
    core.sizes = both();
    await act(async () => void (await refreshPlan()));
    await until("the picker", picker);
  }));

// With a started task, whose chat has nothing to read it for.
test("the choice begins while the settings are open", () =>
  run({ sizes: null, started: true }, () =>
    render(createElement(CloudSettings), async () => {
      await settle(50);
      assert.equal(text($("[data-machine-size]")), null);
      core.sizes = both();
      await look();
      await until("the options", () => doc.querySelectorAll("[data-machine-size] [role=radio]").length === 2);
    })));

for (const [what, none] of [["no list", null], ["one option", { selected: "small", options: [SMALL] }]])
  test(`the choice ends while a new task is open (${what}): the picker goes, the pick falls back with the sentence, the text stays`, () =>
    run({ picked: "large" }, async () => {
      await until("the pick", () => shown() === "8 CPUs · 16 GB");
      await type("Fix it");
      core.sizes = none;
      await look();
      await until("the notice", notice);
      assert.equal(notice(), GONE);
      assert.equal(picker() === null, true);
      assert.equal(shown(), null);
      assert.equal(composer().value, "Fix it");
      assert.equal(core.picked, null);
      assert.deepEqual(calls("send_prompt"), []);
    }));

test("only the core knows that the choice has ended: the sentence, the text is back, and it isn't sent again by itself", () =>
  run({ picked: "large" }, async () => {
    await until("the pick", () => shown() === "8 CPUs · 16 GB");
    await type("Fix it");
    core.sizes = null;
    await enter();
    await until("the notice", notice);
    assert.equal(notice(), GONE);
    assert.equal(composer().value, "Fix it");
    await look();
    await settle(20);
    assert.equal(calls("send_prompt").length, 1);
  }));

test("a refusal of its own, for a machine that is still on the list: plain words, the text is back, one request", () =>
  run({ picked: "large" }, async () => {
    await until("the pick", () => shown() === "8 CPUs · 16 GB");
    await type("Fix it");
    core.send = async () => {
      throw { outcome: "refused", message: "Suneiro Cloud refused this (machine_size_not_allowed, HTTP 403); it was not retried." };
    };
    await enter();
    await until("the sentence", toasted);
    assert.equal(toasted(), REFUSED);
    assert.equal(composer().value, "Fix it");
    await look();
    await settle(20);
    assert.equal(calls("send_prompt").length, 1);
  }));

test("an unknown refusal, and the choice has ended: the sentence, and the text is back", () =>
  run({ picked: "large" }, async () => {
    await until("the pick", () => shown() === "8 CPUs · 16 GB");
    await type("Fix it");
    core.send = async () => {
      core.sizes = null;
      throw { outcome: "refused", message: "Suneiro Cloud refused this (http_error, HTTP 403); it was not retried." };
    };
    await enter();
    await until("the notice", notice);
    assert.equal(notice(), GONE);
    assert.equal(toasted(), null, "said once");
    assert.equal(composer().value, "Fix it");
    assert.equal(calls("send_prompt").length, 1);
  }));

test("a default is refused in its own way and the choice has ended: the words stay, without the options, and one request", () =>
  run({}, () =>
    render(createElement(CloudSettings), async () => {
      const radios = () => [...doc.querySelectorAll("[data-machine-size] [role=radio]")];
      await until("the options", () => radios().length === 2);
      core.save = () => {
        core.sizes = null;
        return Promise.reject("Suneiro Cloud refused this (machine_size_not_allowed, HTTP 403); it was not retried.");
      };
      await click(radios()[1]);
      await until("no options", () => !radios().length);
      assert.equal(text($("[data-machine-size] [role=status]")), "This machine isn't available right now. Your default hasn't changed.");
      await look();
      await settle(20);
      assert.equal(calls("cloud_set_machine_size").length, 1);
    })));

test("a started task shows its machine also when the choice has ended", () =>
  run({ started: true, runsOn: "large" }, async () => {
    await until("its machine", () => shown() === "8 CPUs · 16 GB");
    core.sizes = null;
    await act(() => actions.loadCloudCatalogs());
    await until("the end of the choice", () => $("main [data-cloud-machine]")?.title === "A task keeps its machine.");
    assert.equal(shown(), "8 CPUs · 16 GB");
  }));
