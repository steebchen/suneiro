import assert from "node:assert/strict";

/** The Changes panel's pull request, as a person uses it (web-pull-request*.test.mjs, desktop-pull-request.test.mjs). `app` is a webApp. */
export function pullRequestPage(app) {
  const { s, act, until, text, $, click, win, doc, settle, fake } = app;
  // Without a size the virtual transcript and the diff have no rows.
  for (const [name, large, small] of [["offsetHeight", 5000, 40], ["offsetWidth", 1000, 1000]])
    Object.defineProperty(win.HTMLElement.prototype, name, { configurable: true, get() { return /overflow/.test(this.className) ? large : small; } });
  const p = {};
  const within = (el, name) => [...(el?.querySelectorAll("button") ?? [])].find((b) => text(b) === name || b.getAttribute("aria-label") === name);
  const setValue = (el, value) =>
    act(async () => {
      const proto = el.tagName === "TEXTAREA" ? win.HTMLTextAreaElement : win.HTMLInputElement;
      Object.getOwnPropertyDescriptor(proto.prototype, "value").set.call(el, value);
      el.dispatchEvent(new win.Event("input", { bubbles: true }));
    });
  const commands = (phantom) => phantom.requests.filter((r) => r.method === "POST" && r.path.endsWith("/workspace") && ["commit", "push", "pr"].includes(r.body.operation));
  return Object.assign(p, {
    connected: { ...fake.FAKE_REPO, permissions: ["read", "publish"] },
    /** A cloud that offers pull requests, for a repository that is connected; and a chat whose first turn has ended. */
    async start({ repository = p.connected, message = "Greet politely", before, ...options } = {}) {
      app.clearStorage();
      const phantom = fake.fakePhantom({ session: { subject: "user_1" }, plan: fake.plan("active"), publish: true, ...options });
      phantom.repositories[0] = repository;
      before?.(phantom);
      await app.open(phantom.endpoint, phantom.fetch);
      await app.newChat(message);
      p.phantom = phantom;
      p.taskId = [...phantom.tasks.keys()].at(-1);
      p.task = phantom.tasks.get(p.taskId);
      await p.panel();
      return phantom;
    },
    /** The page again. `empty`: another browser, or this one after its storage was cleared. */
    async again({ empty = false, title = "Greet politely" } = {}) {
      if (empty) app.clearStorage();
      await app.open(p.phantom.endpoint, p.phantom.fetch);
      await app.openChat(title);
      await p.panel();
    },
    async panel() {
      if (!$('[aria-label="Hide changes and terminal"]')) await click($('[aria-label="Show changes and terminal"]'));
      await until("the changes", () => /changed files?|saved no diff|saved diff/.test(text(doc.body)) || p.reason() || $('[role="alert"]'));
      await settle(20);
    },
    closePanel: () => click($('[aria-label="Hide changes and terminal"]')),
    section: () => $("[data-pr]"),
    form: () => $("[data-pr-form]"),
    /** Inside the pull request's part of the panel. */
    button: (name) => within($("[data-pr]"), name),
    submit: () => $("[data-pr-form] button[type=submit]"),
    field: (label) => [...($("[data-pr-form]")?.querySelectorAll("label") ?? [])].find((l) => text(l).startsWith(label))?.querySelector("input,textarea"),
    /** Off, because. */
    reason: () => text($("[data-pr-reason]")),
    time: () => text($("[data-pr-time]")),
    step: () => text($("[data-pr-step]")),
    note: () => text($("[data-pr-note]")),
    noteButton: (name) => within($("[data-pr-note]")?.parentElement, name) ?? within($("[data-pr-note]"), name),
    rows: () => [...doc.querySelectorAll("[data-pr-row]")].map(text),
    setValue,
    async open() {
      await until("the button", () => p.button("Create pull request") ?? p.button("Update pull request"));
      const opener = p.button("Create pull request") ?? p.button("Update pull request");
      await until("the button can be pressed", () => !opener.disabled);
      await click(opener);
      await until("the form", () => p.form());
      await until("the target", () => !p.field("Into branch") || p.field("Into branch").value || p.note());
    },
    async fill({ title, body, base }) {
      if (title !== undefined) await setValue(p.field("Title"), title);
      if (body !== undefined) await setValue(p.field("Description"), body);
      if (base !== undefined) await setValue(p.field("Into branch"), base);
    },
    async send() {
      assert.ok(p.submit() && !p.submit().disabled, `it can be sent: ${text(p.section())}`);
      await click(p.submit());
    },
    /** Until the run ended: there is a link, or a message. */
    ended: () => until("the end of the run", () => !p.step() && (p.note() || p.button(`Open pull request #${p.phantom.publishing.pulls.at(-1)?.number}`) || /^This task has ended/.test(text(p.section())))),
    async create(texts = {}) {
      await p.open();
      await p.fill(texts);
      await p.send();
      await p.ended();
    },
    /** Try again: after a reload it is the form that comes back, and only its button sends. */
    async retry() {
      const sent = commands(p.phantom).length;
      await click(p.noteButton("Try again"));
      await settle(20);
      if (!p.step() && p.submit() && commands(p.phantom).length === sent) {
        await until("the target was read", () => p.field("Into branch").value || p.note());
        if (p.submit() && !p.submit().disabled) await click(p.submit());
      }
      await p.ended();
    },
    /** Another device asks for one more of these commands, for the files as they are now. Not in `asked`. */
    async elsewhere(operation, more = {}) {
      const { phantom, taskId, task } = p;
      const answer = await phantom.fetch(`${phantom.endpoint}/v1/tasks/${taskId}/workspace`, {
        method: "POST",
        headers: { Authorization: `Bearer ${fake.FAKE_KEY}`, "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({ operation, expectedRevision: task.head ?? task.source.revision, expectedContentHash: task.tree.contentHash, confirm: true, ...more }),
      });
      assert.equal(answer.status, 202);
      phantom.requests.splice(phantom.requests.findLastIndex((r) => r.method === "POST" && r.path.endsWith("/workspace")), 1);
    },
    /** What the cloud was asked to do, in order. */
    asked: () => commands(p.phantom).map((r) => r.body.operation),
    bodies: () => commands(p.phantom).map((r) => r.body),
    pulls: () => p.phantom.publishing.pulls.map(({ base, title }) => `${title} → ${base}`),
    press: (key, more = {}, el = doc.activeElement) => act(async () => void el.dispatchEvent(new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...more }))),
    view: () => s().views[app.sessionOf(s().selectedWorkspace)],
    /** So much later for the page, whose clocks then run. */
    pass: (ms) => app.pass(ms),
  });
}
