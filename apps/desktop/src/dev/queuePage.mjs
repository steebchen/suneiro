/** What the tests of the message queue do with the page (`webApp`). */
export function queuePage(app) {
  const { s, act, fake, text, $, button, doc, win, until } = app;
  const sessionId = () => app.sessionOf(s().selectedWorkspace);
  const view = () => s().views[sessionId()];
  const composer = () => $("[data-composer]");
  const set = (el, value) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value").set.call(el, value);
      el.dispatchEvent(new win.Event("input", { bubbles: true }));
    });
  const type = (value) => set(composer(), value);
  const press = (key, more = {}, el = composer()) => act(async () => void el.dispatchEvent(new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...more })));
  const rows = () => [...doc.querySelectorAll("[data-queued]")];
  const row = (words) => rows().find((r) => text(r.querySelector("[data-queued-text]")) === words);
  const auth = { Authorization: `Bearer ${fake.FAKE_KEY}`, "Content-Type": "application/json" };
  return {
    sessionId,
    view,
    composer,
    set,
    type,
    press,
    enter: async (words, more) => (await type(words), await press("Enter", more)),
    rows,
    row,
    /** Every message of the list, with what its row says about it. */
    list: () => rows().map((r) => [text(r.querySelector("[data-queued-text]")), text(r.querySelector("[data-queue-state]"))]),
    inRow: (which, name) => button(name, typeof which === "number" ? rows()[which] : (row(which) ?? doc.createElement("div"))),
    /** What the list says besides its rows. */
    said: () => text($("[data-queue]")) ?? "",
    editor: () => $("[data-queue-editor]"),
    note: () => text($("[data-queue-note]")) || null,
    /** The user of another window, or of another device. */
    elsewhere: async (p, id, method, path, body, key = crypto.randomUUID()) => {
      const answer = await p.fetch(`${p.endpoint}/v1/tasks/${id}/${path}`, { method, headers: { ...auth, ...(key ? { "Idempotency-Key": key } : {}) }, body: JSON.stringify(body ?? {}) });
      return { status: answer.status, ...(await answer.json()) };
    },
    /** Starts a task whose first turn runs until the test ends it. */
    async start(p) {
      await act(() => app.actions.createWorkspace(s().repos.find((r) => !r.unavailable).id));
      await act(() => app.actions.send(sessionId(), "Fix it"));
      await until("working", () => view().state === "running" && app.messages().includes("user: Fix it"));
      return view().cloudConnection.taskId;
    },
  };
}
