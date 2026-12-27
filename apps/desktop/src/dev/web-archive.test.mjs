import assert from "node:assert/strict";
import test from "node:test";
import { webApp } from "./webApp.mjs";

// Web: archived Cloud chats and their deletion date, as Suneiro Cloud names it. The whole app in a real DOM, on the in-memory cloud.
process.env.TZ = "Europe/Berlin";
const app = await webApp({ width: 390, height: 844 });
test.after(() => app.stop());
const { s, act, actions, fake, $, button, click, until, text, doc, load } = app;
const words = await load("/src/lib/archive.ts");
const DAY = 86_400_000;
const HOUR = 3_600_000;

const main = () => text($("main"));
const message = () => text($("[data-archive-message] p"));
const dialog = () => $("[role=alertdialog]");
const rows = () => [...doc.querySelectorAll("main section")].flatMap((section) => [...section.querySelectorAll(".group")].map((row) => ({ section: text(section.querySelector("h2")), row, title: text(row.querySelector(".truncate")), text: text(row) })));
const row = (title) => rows().find((r) => r.title === title);
const shows = (title) => app.titles().includes(title);

let runs = 300;
/** Three finished chats, on a server that deletes archived ones after `archiveDays`. */
async function start(options = {}, { told = true, chats = ["First", "Second", "Third"] } = {}) {
  app.clearStorage();
  if (told) localStorage.setItem("suneiro.archiveTold", "1");
  const p = fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("active"), archiveDays: 30, retentionDays: null, clock: () => Date.now(), ...options });
  const page = async () => {
    await app.open(p.endpoint, p.fetch);
  };
  await page();
  for (const title of chats) {
    await app.newChat(`Work on ${title}`);
    await act(() => actions.renameWorkspace(s().selectedWorkspace, title));
  }
  await app.look();
  const id = (title) => [...p.tasks.values()].find((t) => t.title === title)?.id;
  const wsOf = (title) => s().workspaces.find((w) => w.title === title).id;
  const archive = (...titles) => act(() => actions.archiveWorkspaces(titles.map(wsOf)));
  const openArchive = async () => {
    await act(async () => actions.openHome("archived"));
    await app.settle(30);
  };
  return { p, id, wsOf, archive, openArchive, page };
}
/** Time goes by, and the page is looked at again. */
const later = async (ms) => {
  await app.pass(ms);
  await app.look();
};

test("the date is the server's, in the user's own time zone, and never earlier than it is", () => {
  const { deletionDay, deletionLabel, goesSoon, deletionNotice } = words;
  const now = Date.parse("2027-01-10T12:00:00Z");
  // 23:30 UTC is the next day in Berlin.
  assert.equal(deletionDay(Date.parse("2027-01-26T23:30:00Z"), now), "27 January");
  // Seconds are never cut off: 22:59:30 UTC is 23:59:30 in Berlin, and what is shown is the minute after it.
  assert.equal(deletionDay(Date.parse("2027-01-26T22:59:30Z"), now), "27 January");
  assert.equal(deletionDay(Date.parse("2028-01-26T10:00:00Z"), now), "26 January 2028");
  assert.equal(deletionLabel(Date.parse("2027-01-26T10:00:00Z"), now), "Deleted on 26 January");
  assert.equal(deletionLabel(Date.parse("2027-01-13T10:00:00Z"), now), "Deleted in 3 days, on 13 January");
  assert.equal(deletionLabel(Date.parse("2027-01-11T01:00:00Z"), now), "Deleted tomorrow, 11 January");
  assert.match(deletionLabel(Date.parse("2027-01-10T13:20:30Z"), now), /^Deleted today after 0?(14:21|2:21 PM)$/);
  assert.equal(deletionLabel(now - 1, now), "Deleted any time now");
  assert.match(deletionNotice(now - DAY, now), /^Its deletion date was 9 January, .* You can still restore it\.$/);
  assert.deepEqual([now + 7 * DAY, now + 7 * DAY + 1, now - 1].map((at) => goesSoon(at, now)), [true, false, true]);
  // The day the clocks change has 23 hours, and is one day.
  assert.equal(deletionLabel(Date.parse("2027-03-29T10:00:00Z"), Date.parse("2027-03-27T22:30:00Z")), "Deleted in 2 days, on 29 March");
});

test("only a server that deletes archived chats is read as one", () => {
  const { archiveDays, readArchive, shownDeletion } = words;
  assert.equal(archiveDays({ limits: { archiveDeleteAfterDays: 30 } }), 30);
  for (const caps of [null, {}, { limits: {} }, ...[null, 0, -1, "30", 1.5].map((archiveDeleteAfterDays) => ({ limits: { archiveDeleteAfterDays } }))]) assert.equal(archiveDays(caps), null, JSON.stringify(caps));
  assert.equal(readArchive({ status: "archived" }), undefined);
  assert.equal(readArchive({ status: "idle", archive: { archivedAt: "2027-01-01T00:00:00Z", deleteAt: "2027-01-31T00:00:00Z" } }), undefined);
  assert.deepEqual(readArchive({ status: "archived", archive: { archivedAt: "2027-01-01T00:00:00Z", deleteAt: "soon" } }), { archivedAt: Date.parse("2027-01-01T00:00:00Z"), deleteAt: null });
  assert.equal(shownDeletion({ status: "ready", path: "phantom://x", deleteAt: 5 }, 30), null);
  assert.equal(shownDeletion({ status: "archived", path: "phantom://x", deleteAt: 5 }, null), null);
});

test("archiving hides a chat and names the date the server answered; Undo brings it back, open as it was", async () => {
  const { p, id, wsOf } = await start();
  await app.openChat("Second");
  await click(button("Chat options: Second", $("main")));
  await click([...doc.querySelectorAll("[role=menuitem]")].find((x) => text(x) === "Archive"));
  await until("archived", () => message());
  assert.ok(!dialog(), "it was explained before");
  const at = p.tasks.get(id("Second")).archivedAt + 30 * DAY;
  assert.equal(message(), `Chat archived and hidden. You can restore it in the archive. It will be deleted for good on ${words.deletionDay(at)}.`);
  assert.ok($("[role=status] [data-archive-message]"), "a screen reader hears it");
  assert.ok(!shows("Second"));

  await click(button("Undo"));
  await until("back", () => shows("Second"));
  assert.equal(p.tasks.get(id("Second")).status, "idle");
  assert.equal(s().selectedWorkspace, wsOf("Second"));
  assert.equal(message(), null);
});

test("the message goes by itself, but not while it is pointed at or has the focus", async () => {
  const { archive } = await start();
  const waits = [];
  const real = globalThis.setTimeout;
  globalThis.setTimeout = (go, ms, ...rest) => (ms === 12_000 ? (waits.push(go), waits.length) : real(go, ms, ...rest));
  try {
    await archive("First");
    assert.equal(waits.length, 1);
    await act(async () => button("Undo").focus());
    assert.ok(message());
    await act(async () => button("Undo").blur());
    assert.equal(waits.length, 2, "it starts again");
    await act(async () => waits[1]());
    assert.equal(message(), null);
  } finally {
    globalThis.setTimeout = real;
  }
});

test("before the very first time the whole rule is explained, once for all chats; Escape archives nothing", async () => {
  const { p, archive } = await start({}, { told: false });
  const asked = archive("First", "Second");
  await until("the question", dialog);
  assert.equal(text(dialog().querySelector("h2")), "Archive 2 chats?");
  const said = text(dialog());
  for (const part of [/hidden from your chats/, /restore them as normal chats/, /30 days after archiving, they are deleted for good/, /Work that wasn't pushed is lost then/]) assert.match(said, part);
  assert.equal(text(doc.activeElement), "Archive");
  await act(async () => dialog().dispatchEvent(new app.win.KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  assert.equal(await asked, 0);
  assert.ok(!dialog() && shows("First"));
  assert.ok([...p.tasks.values()].every((t) => t.status !== "archived"));

  const again = archive("First", "Second");
  await until("asked again, as nothing was archived", dialog);
  await click(button("Archive", dialog()));
  assert.equal(await again, 2);
  assert.match(message(), /^2 chats archived and hidden\. You can restore them in the archive\. They will be deleted for good on /);
  await archive("Third");
  assert.ok(!dialog(), "never a second time");
});

test("the archive lists every chat with its date, those that go in the next days first", async () => {
  const { archive, openArchive } = await start();
  await archive("Second");
  await later(10 * DAY);
  await archive("First");
  await later(14 * DAY);
  await archive("Third");
  await openArchive();
  assert.deepEqual(rows().map((r) => [r.section, r.title]), [["Deleted in the next 7 days", "Second"], [rows()[1].section, "First"], [rows()[1].section, "Third"]]);
  assert.match(row("Second").text, /Deleted in 6 days, on \d+ \w+/);
  assert.match(row("First").text, /Deleted on \d+ \w+/);
  assert.match(main(), /Suneiro Cloud deletes each one for good on its date/);
  // One click, and it is an ordinary chat again.
  await click(button("Restore", row("Second").row));
  await until("restored", () => shows("Second"));
  assert.equal(s().page, "workspace");
  assert.doesNotMatch(main(), /archived|deleted for good/);
  await app.send("Go on");
});

test("an open archived chat names its date and can be restored there", async () => {
  const { archive, openArchive, wsOf } = await start();
  await archive("First");
  await openArchive();
  await click(button("Open", row("First").row));
  await until("open", () => /This chat is archived/.test(main() ?? ""));
  assert.match(main(), /It will be deleted for good on \d+ \w+( \d+)?, unless you restore it\./);
  await click(button("Restore"));
  await until("restored", () => shows("First") && !/This chat is archived/.test(main()));
  assert.equal(s().workspaces.find((w) => w.id === wsOf("First")).deleteAt ?? null, null);
});

test("nothing goes one minute early; until the server has deleted it, it can be restored, also after the date", async () => {
  const { p, id, archive, openArchive } = await start();
  await archive("First");
  const { archivedAt } = p.tasks.get(id("First"));
  await openArchive();
  await later(archivedAt + 30 * DAY - 60_000 - Date.now());
  assert.match(row("First").text, /Deleted (today|tomorrow)/);
  assert.ok(button("Restore", row("First").row));
  await later(HOUR);
  assert.match(row("First").text, /Deleted any time now/);
  await click(button("Restore", row("First").row));
  await until("restored", () => shows("First"));
  await later(60 * DAY);
  assert.ok(shows("First") && p.tasks.get(id("First")).status === "idle");
});

test("restored on day 29 it is still there on day 31 and later; archived again, 30 new days begin", async () => {
  const { p, id, wsOf, archive, openArchive } = await start();
  const first = wsOf("First");
  await archive("First");
  await later(29 * DAY);
  await act(() => actions.restoreWorkspace(first));
  await later(2 * DAY);
  await later(40 * DAY);
  assert.deepEqual(app.titles().sort(), ["First", "Second", "Third"], "and one that was never archived is untouched");
  await app.openChat("First");
  assert.ok(app.messages().includes("user: Work on First"));
  await archive("First");
  const at = p.tasks.get(id("First")).archivedAt + 30 * DAY;
  assert.ok(message().endsWith(`on ${words.deletionDay(at)}.`), message());
  await later(29 * DAY);
  await openArchive();
  assert.ok(row("First"));
  assert.throws(() => wsOf("First"));
});

test("a chat whose machine is long gone is restored like any other", async () => {
  const { p, id, archive, openArchive } = await start();
  await archive("First");
  p.tasks.get(id("First")).sandboxDeleted = true;
  await later(20 * DAY);
  await openArchive();
  await click(button("Restore", row("First").row));
  await until("restored", () => shows("First"));
  assert.ok(app.messages().includes("user: Work on First"));
});

for (const erased of [false, true])
  test(`deleted by the server${erased ? ", without a trace there" : ""}: nothing of it stays here, and whoever had it open is told`, async () => {
    const { p, archive, openArchive, wsOf } = await start();
    p.archive.erased = erased;
    await app.openChat("First");
    const session = app.sessionOf(wsOf("First"));
    await act(async () => actions.setDraft?.(session, "never sent"));
    await archive("First", "Second");
    await openArchive();
    await click(button("Open", row("First").row));
    await until("open", () => /This chat is archived/.test(main() ?? ""));
    await later(30 * DAY + 4 * HOUR);
    await until("gone", () => s().page === "home");
    assert.equal(message(), words.DELETED_FROM_ARCHIVE);
    assert.equal(s().toast, null, "nothing about the one that wasn't open");
    await app.settle(30);
    assert.deepEqual(rows().map((r) => r.title), [], main());
    assert.ok(!s().views[session] && !s().sessions[session]);
    assert.doesNotMatch(app.stored() + JSON.stringify([s().drafts, s().workspaces, s().sessions, s().views]), /First|Second|never sent/);
    // It stays until it was read.
    await later(HOUR);
    await click(button("Close message"));
    assert.equal(message(), null);
  });

test("a chat that only can't be read right now is not taken for a deleted one", async () => {
  const { p, archive, openArchive, page } = await start();
  await archive("First");
  // Nothing of it was read in this page yet.
  await page();
  await openArchive();
  p.archive.unavailable = true;
  await click(button("Open", row("First").row));
  await until("says so", () => /can't read this chat's history right now/.test(main() ?? ""));
  await later(HOUR);
  assert.equal(s().page, "workspace");
  assert.match(main(), /Nothing is lost/);
  p.archive.unavailable = false;
});

test("restored too late: the app says that it was deleted", async () => {
  const { archive, p, id, openArchive } = await start();
  await archive("First");
  await openArchive();
  const restore = button("Restore", row("First").row);
  // The clock of this page stands still; the server's doesn't.
  p.tasks.get(id("First")).archivedAt -= 31 * DAY;
  await click(restore);
  await until("said", () => s().toast);
  assert.equal(s().toast.text, words.NOT_IN_ARCHIVE);
  await until("gone from the list", () => !row("First"));
});

for (const archiveDays of [null, undefined])
  test(`a server that deletes nothing (${archiveDays === null ? "switched off" : "from before that"}): no word about a deletion anywhere`, async () => {
    const { archive, openArchive } = await start({ archiveDays, retentionDays: null }, { told: false });
    await archive("First");
    assert.ok(!dialog(), "nothing to explain");
    assert.equal(message(), "Chat archived and hidden. You can restore it in the archive.");
    await openArchive();
    assert.doesNotMatch(main(), /delet/i);
    await click(button("Open", row("First").row));
    await until("open", () => /This chat is archived/.test(main() ?? ""));
    assert.doesNotMatch(main(), /delet/i);
    assert.doesNotMatch(doc.body.textContent, /Phantom/i);
  });

test("the answer to archiving got lost: the chat is read again, and no date is made up", async () => {
  const { p, id, archive } = await start();
  const real = p.fetch;
  let lost = 0;
  app.transport().fetch = undefined;
  await app.open(p.endpoint, async (url, init) => {
    const answer = await real(url, init);
    if (String(url).endsWith("/archive") && !lost++) throw new TypeError("network");
    return answer;
  });
  await archive("First");
  const at = p.tasks.get(id("First")).archivedAt + 30 * DAY;
  assert.ok(message().endsWith(`on ${words.deletionDay(at)}.`), message());
});

test("hidden everywhere else: sidebar, search, count and the questions that wait", async () => {
  const { archive } = await start();
  await act(async () => actions.openHome());
  await archive("First");
  await app.settle(30);
  assert.ok(!row("First") && row("Second"));
  assert.doesNotMatch(text($("aside")), /First/);
  const { waiting } = await load("/src/lib/web/waiting.ts");
  assert.doesNotMatch(JSON.stringify(waiting?.() ?? []), /First/);
  // Also while one is open to be read.
  await act(async () => actions.openHome("archived"));
  await app.settle(30);
  await click(button("Open", row("First").row));
  await until("open", () => /This chat is archived/.test(main() ?? ""));
  assert.doesNotMatch(text($("aside")), /First/);
});
