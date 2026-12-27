import assert from "node:assert/strict";
import test from "node:test";
import { webApp } from "./webApp.mjs";

// The Mac app: archived Cloud chats next to workspaces of this Mac, which nobody deletes. The core's half is in crates/core/src/cloud/archive_tests.rs.
process.env.TZ = "Europe/Berlin";
const app = await webApp({ mac: true, core: true });
test.after(() => app.stop());
const { s, act, actions, fake, $, button, click, until, text, doc, load, useStore } = app;
const words = await load("/src/lib/archive.ts");
const DAY = 86_400_000;

const main = () => text($("main"));
const message = () => text($("[data-archive-message] p"));
const dialog = () => $("[role=alertdialog]");
const rows = () => [...doc.querySelectorAll("main section")].flatMap((section) => [...section.querySelectorAll(".group")].map((row) => ({ section: text(section.querySelector("h2")), row, title: text(row.querySelector(".truncate")), text: text(row) })));
const row = (title) => rows().find((r) => r.title === title);

let runs = 700;
/** Two Cloud chats and a workspace of this Mac, whose pull request is merged as the first chat's is. */
async function start(options = {}, { told = true } = {}) {
  app.clearStorage();
  if (told) localStorage.setItem("suneiro.archiveTold", "1");
  const p = fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("active"), archiveDays: 30, retentionDays: null, clock: () => Date.now(), ...options });
  await app.open(p.endpoint, p.fetch);
  for (const title of ["First", "Second"]) {
    await app.newChat(`Work on ${title}`);
    await act(() => actions.renameWorkspace(s().selectedWorkspace, title));
  }
  const repoId = s().workspaces[0].repoId;
  const local = { id: "local", repoId, name: "oslo", branch: "me/oslo", baseBranch: "main", path: "/w/oslo", status: "ready", createdAt: Date.now(), title: "On this Mac", archivedAt: null, unread: false };
  const t = app.transport();
  const invoke = t.invoke.bind(t);
  const asked = [];
  t.invoke = async (command, args) => {
    if (args?.workspaceId === "local") {
      asked.push(command);
      if (command !== "archive_workspace") return command.startsWith("list_") ? [] : null;
      Object.assign(local, { status: "archived", archivedAt: Date.now() });
      t.emit({ type: "workspaceStatus", workspaceId: "local", status: "archived" });
      return {};
    }
    const answer = await invoke(command, args);
    return command === "list_all_workspaces" ? [...answer, { ...local }] : answer;
  };
  const wsOf = (title) => s().workspaces.find((w) => w.title === title).id;
  await act(async () => useStore.setState({ workspaces: [...s().workspaces, { ...local }] }));
  const pr = (number) => ({ number, state: "MERGED", url: "https://github.com/octo/hello/pull/1", title: "x", isDraft: false, checks: [], reviewDecision: null });
  await act(async () => useStore.setState({ prs: { [wsOf("First")]: pr(1), local: pr(2) } }));
  return { p, wsOf, asked, id: (title) => [...p.tasks.values()].find((x) => x.title === title).id };
}

test("Mac: archiving the merged ones says it once, and only of the Cloud chat that it will be deleted", async () => {
  const { p, id, asked } = await start({}, { told: false });
  await act(async () => actions.openHome());
  await until("the button", () => button("Archive 2 merged"));
  await act(async () => void button("Archive 2 merged").click());
  await until("asked", dialog);
  assert.equal(text(dialog().querySelector("h2")), "Archive this chat?", "the workspace of this Mac isn't meant");
  await act(async () => void button("Archive", dialog()).click());
  await until("done", () => message());
  assert.ok(asked.includes("archive_workspace"));
  const at = p.tasks.get(id("First")).archivedAt + 30 * DAY;
  assert.equal(message(), `Chat archived and hidden. You can restore it in the archive. It will be deleted for good on ${words.deletionDay(at)}.`);

  await click(button("Archive", $("aside")));
  await until("both", () => row("First") && row("On this Mac"));
  assert.match(row("First").text, /Deleted on \d+ \w+/);
  assert.doesNotMatch(row("On this Mac").text, /delet/i);
  assert.match(main(), /Archived Cloud chats are hidden everywhere else/);
  assert.ok(button("Restore", row("On this Mac").row) && !button("Open", row("On this Mac").row));
});

test("Mac: a workspace of this Mac alone is archived without a word about a deletion", async () => {
  await start({}, { told: false });
  await act(() => actions.archiveWorkspace("local"));
  assert.ok(!dialog());
  assert.equal(message(), null);
  assert.ok(!s().workspaces.some((w) => w.id === "local"));
});

test("Mac: an archived Cloud chat opens to be read, names its date, takes no message, and is restored there", async () => {
  const { wsOf } = await start();
  const first = wsOf("First");
  await act(() => actions.archiveWorkspace(first));
  await click(button("Open archive"));
  await until("listed", () => row("First"));
  await click(button("Open", row("First").row));
  await until("open", () => /This chat is archived/.test(main() ?? ""));
  await until("its history", () => app.messages().includes("user: Work on First"));
  assert.match(main(), /It will be deleted for good on \d+ \w+( \d+)?, unless you restore it\./);
  assert.ok(!$("main textarea"));
  assert.doesNotMatch(text($("aside")), /First/);
  await click(button("Restore"));
  await until("restored", () => app.titles().includes("First") && $("main textarea"));
  await app.send("Go on");
});

test("Mac: deleted while it is open, it is gone from the app, and the app says so", async () => {
  const { p, wsOf } = await start();
  const first = wsOf("First");
  const session = app.sessionOf(first);
  await act(() => actions.archiveWorkspace(first));
  await act(() => actions.openArchived(first));
  await until("open", () => /This chat is archived/.test(main() ?? ""));
  await app.pass(31 * DAY);
  // The core reads its chats by itself.
  await act(() => app.api.cloudRefresh());
  await until("gone", () => s().page === "home");
  assert.equal(message(), words.DELETED_FROM_ARCHIVE);
  await app.settle(30);
  assert.ok(!row("First") && !s().views[session] && !s().sessions[session]);
  assert.ok(row("On this Mac") === undefined || !/delet/i.test(row("On this Mac").text));
  assert.doesNotMatch(JSON.stringify([s().workspaces, s().views, s().drafts]), /Work on First/);
  assert.doesNotMatch(doc.body.textContent, /Phantom/i);
  assert.ok(p.requests.every((r) => r.method !== "DELETE"));
});
