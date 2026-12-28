/**
 * Cloud: turns a task's changes into a pull request, step by step: commit, push, `pr`, each one bound to what the step before returned.
 * It runs here and not in the panel, so closing that or opening another chat stops nothing. Nothing is ever tried again without a click.
 *
 * Never two pull requests: GitHub refuses a second one for the same branch and target, and takes one for another target. So as soon as
 * the cloud has a command that opens one, its target is the only one, whatever became of it. It is read from that command each time
 * (`readTarget`), never remembered; and if it can't be read, nothing is sent.
 */
import { api, type CloudWorkspaceRequest, type PublishCheck } from "./api";
import { cleanBody, cleanTitle, isCommitted, isTarget, noteFromEvents, noteKind, type Note, type PublishState, publishState, type Step, titleInput, UNFINISHED_MS } from "./cloudPublish";
import { errorCode } from "./cloudError";
import { type CloudReview, parseCloudReview, reviewedCloudRequest } from "./cloudReview";
import { lifeOf, newPublish, publishChat, type Run, setPublish, usePublishStore } from "./publishStore";
import { actions, useStore } from "./store";

const workspaceOf = (sessionId: string) => {
  const s = useStore.getState();
  return s.workspaces.find((w) => s.sessions[w.id]?.some((x) => x.id === sessionId));
};
/** Whether this is still about the same chat of the same account. */
function here(sessionId: string) {
  const { subject } = useStore.getState().cloudAccount ?? {};
  const life = lifeOf(sessionId);
  return () => useStore.getState().cloudAccount?.subject === subject && lifeOf(sessionId) === life && !!workspaceOf(sessionId);
}
const isOver = (sessionId: string) => {
  const view = useStore.getState().views[sessionId];
  return !!(view?.ended || view?.pause || view?.cloudTask?.ended);
};
const note = (kind: Note["kind"], more: Partial<Note> = {}): Note => ({ kind, at: Date.now(), ...more });
/** The chats whose run is timed. */
const timed = new Set<string>();
/** A step begins. When it takes too long, the chat's text box is open again; a request for a pull request may have opened one, so its target stays. */
function begin(sessionId: string, run: Run) {
  setPublish(sessionId, { run });
  if (timed.has(sessionId)) return;
  timed.add(sessionId);
  const timer = setInterval(() => {
    const { run, target } = publishChat(sessionId);
    if (!run) {
      timed.delete(sessionId);
      clearInterval(timer);
    } else if (!run.unfinished && Date.now() - run.since >= UNFINISHED_MS) setPublish(sessionId, { run: { ...run, unfinished: true }, target: run.step === "pr" ? "locked" : target });
  }, 1_000);
}
type Known = { state: PublishState; check: PublishCheck };
/** The task's events, read to their end. */
async function readEvents(workspaceId: string): Promise<Known> {
  const check = await api.cloudPublishCheck(workspaceId);
  return { state: publishState(check.events), check };
}

type Target = { base: string | null; locked: boolean; title?: string; body?: string; /** GitHub has no such branch */ missing?: string } | "unreadable" | { running: string };
/** The one target there is. */
async function readTarget(workspaceId: string, { state, check }: Known): Promise<Target> {
  if (check.waiting) return "unreadable";
  if (!state.pr) return { base: null, locked: false };
  const command = await api.cloudPublishCommand(workspaceId, state.pr).catch(() => null);
  if (!command || !isTarget(command.base)) return "unreadable";
  if (command.status === "running") return { running: state.pr };
  const { base, title, body = "", code } = command;
  // Only this code says that nothing was opened. No other one does, and no text.
  return code === "base_not_found" ? { base: null, locked: false, title, body, missing: base } : { base, locked: true, title, body };
}

/** The chat's title, which is the pull request's until the person writes another one. */
export function chatTitle(sessionId: string): string {
  const s = useStore.getState();
  const ws = workspaceOf(sessionId);
  return cleanTitle(ws?.title || s.sessions[ws?.id ?? ""]?.find((x) => x.id === sessionId)?.title || "");
}

/** Opens the form, or reads again what it can't be sent without ("Check again"). */
export async function openForm(sessionId: string) {
  const ws = workspaceOf(sessionId);
  if (!ws || publishChat(sessionId).run) return;
  const before = publishChat(sessionId);
  const same = here(sessionId);
  const update = isOpened(sessionId);
  setPublish(sessionId, { open: true, title: before.title ?? chatTitle(sessionId), target: update ? "free" : "reading", ...(before.note?.kind === "unread" ? { note: null } : {}) });
  if (update) return;
  const known = await readEvents(ws.id).catch(() => null);
  if (!same()) return;
  if (known?.state.opened) return setPublish(sessionId, { ...newPublish, review: publishChat(sessionId).review });
  const target = known ? await readTarget(ws.id, known) : "unreadable";
  if (!same()) return;
  took(sessionId, target, before.title === null);
}

/** What was read of the target, in the form. `texts`: also title and description, as the cloud has them. */
function took(sessionId: string, target: Target, texts = false) {
  const chat = publishChat(sessionId);
  if (target === "unreadable") return setPublish(sessionId, { target: "unreadable", note: note("unread") });
  if ("running" in target) return void watch(sessionId, target.running, "pr");
  const base = target.base ?? chat.base ?? target.missing ?? workspaceOf(sessionId)?.baseBranch ?? "";
  setPublish(sessionId, {
    target: target.locked ? "locked" : "free",
    base,
    ...(texts && target.title ? { title: titleInput(target.title), body: chat.body || (target.body ?? "") } : {}),
  });
}

export const closeForm = (sessionId: string) => setPublish(sessionId, { open: false });
export const isOpened = (sessionId: string) => !!(useStore.getState().views[sessionId]?.transcript.publish?.opened ?? publishChat(sessionId).opened);

/** After a reload, or when the chat is opened here for the first time: what is done, and what still runs. Nothing goes on by itself. */
export async function resume(sessionId: string) {
  const ws = workspaceOf(sessionId);
  if (!ws || usePublishStore.getState().chats[sessionId]) return;
  setPublish(sessionId, {});
  const same = here(sessionId);
  const known = await readEvents(ws.id).catch(() => null);
  if (!same() || publishChat(sessionId).run || publishChat(sessionId).open) return;
  // Without an answer nothing is claimed. The button reads all of it again.
  if (!known) return;
  const { state, check } = known;
  if (check.waiting) return setPublish(sessionId, { note: note("unread"), target: "unreadable" });
  const { last } = state;
  if (last?.state === "running" && (last.step !== "commit" || check.step === "commit")) return void watch(sessionId, last.id, last.step, check.step);
  await tell(sessionId, state, check.step, same);
  // GitHub's own page is a way out then, and it takes the target.
  if (!state.pr || state.opened || !same()) return;
  const target = await readTarget(ws.id, known);
  if (same() && typeof target === "object" && "locked" in target && target.locked && !publishChat(sessionId).open) setPublish(sessionId, { base: target.base, target: "locked" });
}

/** Says what the events say. `asked`: the last step this device asked for; the one after it never came. */
async function tell(sessionId: string, state: PublishState, asked: PublishCheck["step"], same: () => boolean) {
  const { last, opened } = state;
  let said = noteFromEvents(state);
  if (last?.state === "done" && !last.stale && last.step === asked && !(opened && last.step === "push")) said = note(asked === "commit" ? "push" : "pr", { update: !!opened });
  if (last?.step === "pr" && last.code === "base_not_found" && !opened) {
    const command = await api.cloudPublishCommand(workspaceOf(sessionId)!.id, last.id).catch(() => null);
    if (!same()) return;
    if (command?.base) said = note("base", { base: command.base, code: last.code });
  }
  if (!publishChat(sessionId).run) setPublish(sessionId, { note: said });
}

/** Watches a command that this page didn't start, or not in this run. */
export async function watch(sessionId: string, commandId: string, step: Step, asked?: PublishCheck["step"]) {
  const ws = workspaceOf(sessionId);
  if (!ws || publishChat(sessionId).run) return;
  const same = here(sessionId);
  setPublish(sessionId, { note: null });
  begin(sessionId, { step, update: isOpened(sessionId), since: Date.now(), commandId });
  // It began before this page watched it, and before a reload.
  void api.cloudPublishCommand(ws.id, commandId).then(({ createdAt }) => {
    const { run } = publishChat(sessionId);
    const since = Date.parse(createdAt ?? "");
    if (same() && run?.commandId === commandId && since < run.since) setPublish(sessionId, { run: { ...run, since } });
  }, () => {});
  const command = await api.cloudPublishCommand(ws.id, commandId, true).catch(() => null);
  const known = command && (await readEvents(ws.id).catch(() => null));
  if (!same()) return;
  setPublish(sessionId, { run: null, over: commandId });
  if (!known) return setPublish(sessionId, step === "pr" ? { target: "unreadable", note: note("unread") } : { note: note(step) });
  const { state } = known;
  if (state.opened && step === "pr") return finished(sessionId);
  // It left no event.
  if (state.last?.id === commandId && state.last.state === "running") setPublish(sessionId, { note: note(step, { code: command.status, update: !!state.opened }) });
  else await tell(sessionId, state, asked, same);
  if (publishChat(sessionId).open && !state.opened) {
    const target = await readTarget(ws.id, known);
    if (same() && !(typeof target === "object" && "running" in target)) took(sessionId, target);
  }
}

/** The pull request is open, or its branch is up to date: nothing of the texts is kept. */
const finished = (sessionId: string, more: Partial<ReturnType<typeof publishChat>> = {}) => setPublish(sessionId, { ...newPublish, review: publishChat(sessionId).review, over: publishChat(sessionId).over, ...more });

/** Ends a run with these words. */
class Stop extends Error {
  constructor(readonly note: Note, readonly change: Partial<ReturnType<typeof publishChat>> = {}) {
    super(note.kind);
  }
}

/** The click. `shown`: the files as the person saw them. */
export async function publish(sessionId: string, shown: CloudReview) {
  const ws = workspaceOf(sessionId);
  const chat = publishChat(sessionId);
  // In the same moment, so that a second click finds it.
  if (!ws || chat.run || !cleanTitle(chat.title ?? "")) return;
  const update = isOpened(sessionId);
  if (!update && (chat.target === "reading" || chat.target === "unreadable" || !isTarget(chat.base))) return;
  setPublish(sessionId, { note: null });
  begin(sessionId, { step: "commit", update, since: Date.now() });
  const same = here(sessionId);
  let stopped: Stop | null = null;
  let step: Step = "commit";
  const at = (next: Step) => {
    // The person was told that the step before didn't end, and may have gone on in the chat. What is left waits for a click, as after a reload.
    if (publishChat(sessionId).run?.unfinished) throw new Stop(note(next));
    step = next;
    begin(sessionId, { step, update, since: Date.now() });
  };
  const steps = () => run({ workspaceId: ws.id, sessionId, shown, update, title: cleanTitle(chat.title ?? ""), body: cleanBody(chat.body), base: chat.base ?? "" }, at, same);
  try {
    // Two tabs of this browser: one run.
    const locks = globalThis.navigator?.locks;
    const own = locks ? await locks.request(`suneiro.pull-request.${ws.id}`, { ifAvailable: true }, async (lock) => (lock ? (await steps(), true) : false)) : (await steps(), true);
    if (!own && same()) setPublish(sessionId, { run: null });
    if (!own) return;
  } catch (e) {
    stopped = e instanceof Stop ? e : new Stop(note(noteKind(step, errorCode(e)), { code: errorCode(e) }));
  }
  if (!same()) return;
  if (!stopped) {
    finished(sessionId, { opened: publishChat(sessionId).opened });
    // What waits for the end of a turn that another device started meanwhile.
    return actions.flushQueue(sessionId);
  }
  const over = stopped.note.kind === "over" || isOver(sessionId);
  setPublish(sessionId, { ...stopped.change, run: null, note: over ? null : { ...stopped.note, update, ...(stopped.note.kind === "files" ? { turnEnds: useStore.getState().views[sessionId]?.turnEnds } : {}) } });
  actions.flushQueue(sessionId);
}

/** The task's last commit is these files, and was asked for with exactly those that were shown. */
async function isCommitOf(workspaceId: string, { commit }: PublishState, shown: CloudReview, now: CloudReview) {
  if (commit?.revision !== now.revision || commit.contentHash !== now.contentHash) return false;
  const command = await api.cloudPublishCommand(workspaceId, commit.id).catch(() => null);
  return command?.expectedRevision === shown.revision && command.expectedContentHash === shown.contentHash;
}

type Input = { workspaceId: string; sessionId: string; shown: CloudReview; update: boolean; title: string; body: string; base: string };

async function run({ workspaceId, sessionId, shown, update, title, body, base }: Input, at: (step: Step) => void, same: () => boolean) {
  const alive = () => {
    if (!same()) throw new Error("Another account, or the task is gone");
    if (isOver(sessionId)) throw new Stop(note("over"));
  };
  /** The events now. True: a pull request is open, and there is nothing to do. */
  const isThere = async () => {
    const known = await readEvents(workspaceId).catch(() => null);
    alive();
    if (!known) throw new Stop(note("unread"), { target: "unreadable" });
    if (update) return { known, opened: false };
    if (known.state.opened) return { known, opened: true };
    const target = await readTarget(workspaceId, known);
    alive();
    if (target === "unreadable") throw new Stop(note("unread"), { target: "unreadable" });
    if ("running" in target) {
      // Another device was first. It ends like the one of this page.
      at("pr");
      const command = await api.cloudPublishCommand(workspaceId, target.running, true).catch(() => null);
      alive();
      if (!command) throw new Stop(note("unread"), { target: "unreadable" });
      return isThere();
    }
    if (target.locked && target.base !== base) throw new Stop(note("target", { base: target.base! }), { target: "locked", base: target.base });
    setPublish(sessionId, { target: target.locked ? "locked" : "free" });
    return { known, opened: false };
  };

  const first = await isThere();
  if (first.opened) return;
  let review = parseCloudReview(await api.cloudWorkspaceState(workspaceId));
  alive();
  // Of a file that isn't text the diff says no more than that it is another one. So another revision is only taken when it is the commit of what was looked at.
  const seen = review.revision === shown.revision ? review.contentHash === shown.contentHash : await isCommitOf(workspaceId, first.known.state, shown, review);
  alive();
  if (review.diff !== shown.diff || !seen) throw new Stop(note("changed"), { review });
  setPublish(sessionId, { review });

  const take = async (step: Step, request: CloudWorkspaceRequest) => {
    at(step);
    const result = await api.cloudPublishStep(workspaceId, request, crypto.randomUUID());
    if (!same()) throw new Error("Another account, or the task is gone");
    if (result.outcome === "done") return result.result;
    const code = result.code ?? result.outcome;
    const kind = noteKind(step, result.code);
    if (kind === "base") throw new Stop(note("base", { base, code }), { target: "free" });
    if (kind === "changed") throw new Stop(note("changed", { code }), { review: await api.cloudWorkspaceState(workspaceId).then(parseCloudReview).catch(() => review) });
    // Its events say more than the answer: GitHub may have had one already.
    if (step === "pr") {
      const known = await readEvents(workspaceId).catch(() => null);
      if (known?.state.opened) return null;
      // As soon as the cloud has the command, its target is the only one.
      throw new Stop(note(kind, { code }), { target: !known ? "unreadable" : known.state.pr ? "locked" : "free" });
    }
    throw new Stop(note(kind, { code }));
  };

  if (!isCommitted(first.known.state, review)) {
    const { revision, contentHash } = (await take("commit", reviewedCloudRequest(review, "commit", { message: title }, true)))!;
    review = { ...review, revision, contentHash: contentHash ?? "", uncommitted: false };
    setPublish(sessionId, { review });
    alive();
  }
  if (first.known.state.pushed !== review.revision) {
    await take("push", reviewedCloudRequest(review, "push", {}, true));
    alive();
  }
  if (update) return;
  at("pr");
  // Once more, right before: another tab or device can have been first.
  if ((await isThere()).opened) return;
  const opened = await take("pr", reviewedCloudRequest(review, "pr", { message: title, base, ...(body.trim() ? { body } : {}) }, true));
  // Until its event is here.
  if (opened?.url && opened.number) setPublish(sessionId, { opened: { url: opened.url, number: opened.number } });
}
