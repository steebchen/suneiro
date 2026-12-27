import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { webApp } from "./webApp.mjs";

// The Mac app: archived Cloud chats next to workspaces of this Mac, which Suneiro deletes itself. The core's halves are in crates/core/src/cloud/archive_tests.rs and crates/core/src/archive/tests.rs.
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
async function start(options = {}, { told = true, kept = null } = {}) {
  app.clearStorage();
  if (told) for (const key of ["suneiro.archiveTold", "suneiro.archiveToldHere"]) localStorage.setItem(key, "1");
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
    if (command === "kept_in_archive") return local.status === "archived" ? [{ workspaceId: "local", kept, bytes: 1.24e9 }] : [];
    if (command === "archived_folders") return local.status === "archived" && args.repoId === repoId ? [local.path, "/w/lisbon"] : [];
    if (command === "remove_repo") return void asked.push(command);
    if (args?.workspaceId === "local") {
      asked.push(command);
      if (command === "restore_workspace") return { ...Object.assign(local, { status: "ready", archivedAt: null, deleteAt: null }) };
      if (command !== "archive_workspace") return command.startsWith("list_") ? [] : null;
      Object.assign(local, { status: "archived", archivedAt: Date.now(), deleteAt: kept ? null : Date.now() + 30 * DAY });
      t.emit({ type: "workspaceStatus", workspaceId: "local", status: "archived" });
      return { deleteAt: local.deleteAt, kept };
    }
    const answer = await invoke(command, args);
    return command === "list_all_workspaces" ? [...answer, { ...local }] : answer;
  };
  const wsOf = (title) => s().workspaces.find((w) => w.title === title).id;
  await act(async () => useStore.setState({ workspaces: [...s().workspaces, { ...local }] }));
  const pr = (number) => ({ number, state: "MERGED", url: "https://github.com/octo/hello/pull/1", title: "x", isDraft: false, checks: [], reviewDecision: null });
  await act(async () => useStore.setState({ prs: { [wsOf("First")]: pr(1), local: pr(2) } }));
  return { p, wsOf, asked, repoId, local, id: (title) => [...p.tasks.values()].find((x) => x.title === title).id };
}

const goes = "the folder with ignored files such as .env, the branch Suneiro made for it, and its chats with their checkpoints and images";

test("Mac: archiving the merged ones explains both archives once, and names both dates", async () => {
  const { p, id, asked, local } = await start({}, { told: false });
  await act(async () => actions.openHome());
  await until("the button", () => button("Archive 2 merged"));
  await act(async () => void button("Archive 2 merged").click());
  await until("asked", dialog);
  assert.match(text(dialog()), /On this Mac.*30 days after archiving, Suneiro deletes a workspace that it made itself from this Mac for good: the folder with ignored files such as \.env.*In Suneiro Cloud.*30 days after archiving, it is deleted for good/s);
  assert.ok(!asked.includes("archive_workspace"), "nothing before the answer");
  await act(async () => void button("Archive", dialog()).click());
  await until("done", () => message());
  const day = words.deletionDay(p.tasks.get(id("First")).archivedAt + 30 * DAY);
  assert.equal(message(), `Chat archived and hidden. You can restore it in the archive. It will be deleted for good on ${day}. Workspace archived and hidden. You can restore it in the archive until ${words.deletionDay(local.deleteAt)}. Then Suneiro deletes it for good: ${goes}.`);

  await click(button("Archive", $("aside")));
  await until("both", () => row("First") && row("On this Mac"));
  assert.match(row("First").text, /Deleted on \d+ \w+/);
  await until("its size", () => /1\.2 GB/.test(row("On this Mac").text));
  assert.match(row("On this Mac").text, /Deleted on \d+ \w+/);
  assert.match(main(), /Archived Cloud chats are hidden everywhere else/);
  assert.match(main(), /Suneiro deletes an archived workspace on its date, if it made it on this Mac itself/);
  assert.ok(button("Restore", row("On this Mac").row) && !button("Open", row("On this Mac").row));
});

test("Mac: a workspace of this Mac is only archived after it was said once that it will be deleted, and Undo brings it back", async () => {
  await start({}, { told: false });
  const archive = () => act(async () => void actions.archiveWorkspace("local"));
  await archive();
  await until("asked", dialog);
  assert.equal(text(dialog().querySelector("h2")), "Archive this workspace?");
  assert.doesNotMatch(text(dialog()), /Cloud/);
  await act(async () => void button("Cancel", dialog()).click());
  await app.settle(10);
  assert.ok(s().workspaces.some((w) => w.id === "local") && !message());
  await archive();
  await until("asked again", dialog);
  await act(async () => void button("Archive", dialog()).click());
  await until("archived", message);
  assert.ok(!s().workspaces.some((w) => w.id === "local"));
  await click(button("Undo"));
  await until("back", () => s().workspaces.some((w) => w.id === "local"));
  await archive();
  await until("archived again", message);
  assert.ok(!dialog(), "said once");
});

test("Mac: a workspace that stays says why, after archiving and in the archive, and has no date", async () => {
  await start({}, { kept: "commits" });
  await act(() => actions.archiveWorkspace("local"));
  assert.equal(message(), "Workspace archived and hidden. You can restore it in the archive. It stays on this Mac, because it has work that isn't in the main branch. If all of it turns out to be merged, the archive shows a deletion date, at least a week ahead.");
  await click(button("Open archive"));
  await until("why", () => /Stays, because it has work that isn't in the main branch/.test(row("On this Mac")?.text ?? ""));
  assert.doesNotMatch(row("On this Mac").text, /delet/i);
});

test("Mac: a deleted workspace leaves the archive without a word about Suneiro Cloud", async () => {
  await start();
  await act(() => actions.archiveWorkspace("local"));
  await click(button("Open archive"));
  await until("listed", () => row("On this Mac"));
  const invoke = app.transport().invoke;
  app.transport().invoke = async (command, args) => (command === "list_all_workspaces" ? (await invoke(command, args)).filter((w) => w.id !== "local") : invoke(command, args));
  await act(async () => app.transport().emit({ type: "workspaceDeleted", workspaceId: "local", sessionIds: ["local-chat"], elsewhere: true, fromArchive: true }));
  await until("gone", () => !row("On this Mac"));
  assert.ok(!message() && !s().toast);
});

test("Mac: removing a repository names the folders that stay, and does nothing without the click", async () => {
  const { repoId, asked, p } = await start();
  for (const ws of [...s().workspaces]) await act(() => actions.archiveWorkspace(ws.id));
  const remove = () => act(async () => void actions.removeRepo(repoId));
  await remove();
  await until("asked", dialog);
  assert.match(text(dialog()), /These 2 folders of archived workspaces stay on this Mac\. Suneiro won't delete them any more:/);
  assert.deepEqual([...dialog().querySelectorAll("li")].map(text), ["/w/oslo", "/w/lisbon"]);
  await act(async () => void button("Cancel", dialog()).click());
  await app.settle(10);
  assert.ok(!asked.includes("remove_repo") && s().repos.some((r) => r.id === repoId));
  await remove();
  await until("asked again", dialog);
  await act(async () => void button("Remove repository", dialog()).click());
  await until("removed", () => !s().repos.some((r) => r.id === repoId));
  assert.ok(asked.includes("remove_repo") && p.tasks.size === 2);
});

test("a sentence for every reason of the core, and the message for several workspaces", async () => {
  const codes = [...readFileSync(new URL("../../../../crates/core/src/archive.rs", import.meta.url), "utf8").split("pub enum Keep {")[1].split("\n}")[0].matchAll(/^ {4}([A-Z]\w+),$/gm)].map((m) => m[1][0].toLowerCase() + m[1].slice(1));
  assert.ok(codes.length >= 10);
  for (const code of codes) assert.match(words.keptLabel(code) ?? "", /^Stays, because \w+ /, code);
  assert.equal(words.keptLabel("somethingNew"), null);
  // Only what can be merged later is said to get a date.
  for (const code of codes) assert.equal(/a deletion date, at least a week ahead\.$/.test(words.archivedHereMessage([{ deleteAt: null, kept: code }])), ["commits", "notAllMerged", "noAnswer"].includes(code), code);
  // A squash-merged pull request isn't in the main branch by git's own rules, so no rule may promise that it stays.
  for (const rule of [words.ARCHIVE_RULE_HERE, ...words.firstArchiveHere(1).text]) assert.doesNotMatch(rule, /aren't in the main branch|isn't in the main branch/);
  const at = Date.parse("2027-01-26T10:00:00Z");
  assert.match(words.archivedHereMessage([{ deleteAt: at, kept: null }, { deleteAt: null, kept: "changes" }], at), /^2 workspaces archived and hidden\. You can restore them in the archive\. Suneiro deletes 1 of them for good, the first on 26 January: /);
  assert.equal(words.archivedHereMessage([{ deleteAt: null, kept: null }]), "Workspace archived and hidden. You can restore it in the archive.");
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
  assert.doesNotMatch(JSON.stringify([s().workspaces, s().views, s().drafts]), /Work on First/);
  assert.doesNotMatch(doc.body.textContent, /Phantom/i);
  assert.ok(p.requests.every((r) => r.method !== "DELETE"));
});
