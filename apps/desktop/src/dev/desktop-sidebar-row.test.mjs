import assert from "node:assert/strict";
import test from "node:test";
import { webApp } from "./webApp.mjs";

// The Mac app: pressing a task's row through accessibility opens the task. WebKit passes that press on to a button inside the
// row, which happy-dom doesn't do, so the test holds that there is none.
const app = await webApp({ mac: true, core: true });
test.after(() => app.stop());
const { s, act, actions, fake, $, click, until, text, doc } = app;

test("a task's row only opens it, and archiving is a button of its own", async () => {
  app.clearStorage();
  localStorage.setItem("suneiro.archiveTold", "1");
  const p = fake.fakePhantom({ ids: 900, session: { subject: "user_1" }, plan: fake.plan("active"), archiveDays: 30, retentionDays: null, clock: () => Date.now() });
  await app.open(p.endpoint, p.fetch);
  for (const title of ["First", "Second"]) {
    await app.newChat(`Work on ${title}`);
    await act(() => actions.renameWorkspace(s().selectedWorkspace, title));
  }
  const id = (title) => s().workspaces.find((w) => w.title === title)?.id;
  const first = id("First");
  const row = [...doc.querySelectorAll("aside [data-repo-id] [role=button]")].find((el) => text(el).includes("First"));
  assert.equal(row.querySelectorAll("button, a, [role=button]").length, 0, "nothing to press inside the row");

  assert.notEqual(s().selectedWorkspace, first);
  await click(row);
  assert.equal(s().selectedWorkspace, first);
  assert.ok(id("First") && id("Second"), "nothing is archived");

  await act(() => actions.selectWorkspace(id("Second")));
  const archive = row.parentElement.querySelector('[aria-label="Archive task"]');
  assert.doesNotMatch(archive.className, /(^| )hidden( |$)/, "a screen reader finds it without hovering");
  const second = id("Second");
  await click(archive);
  await until("archived", () => !$("aside [data-repo-id]").textContent.includes("First"));
  assert.equal(s().selectedWorkspace, second, "archiving doesn't open it");
});
