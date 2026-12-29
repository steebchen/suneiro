import { api } from "../api";
import { actions, chatNow, inMainList, useStore } from "../store";
import type { Destination } from "./webAuth";

/**
 * Web: what is open shows in the address, and the address opens it. Only boot.ts starts this, so on the desktop none
 * of it runs. Everything that opens something still does it in the store; from there this writes the address, and
 * Back, Forward, a reload and a pasted link go the other way.
 *
 * A task's ID is all that goes into an address: no title, account, message or draft ID.
 */
export type Place =
  /** `taskId` null: the address of a task, but not a well-formed ID. The cloud isn't asked for it. */
  | { kind: "task"; taskId: string | null }
  | { kind: "new" }
  | { kind: "tasks" }
  | { kind: "schedules" }
  /** `/`, and every address the app doesn't know. */
  | { kind: "start" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function placeOf(pathname: string): Place {
  const path = pathname.replace(/\/+$/, "");
  if (path === "/tasks") return { kind: "tasks" };
  if (path === "/schedules") return { kind: "schedules" };
  if (path === "/new") return { kind: "new" };
  if (!path.startsWith("/tasks/")) return { kind: "start" };
  const id = path.slice("/tasks/".length).toLowerCase();
  return { kind: "task", taskId: UUID.test(id) ? id : null };
}

/** Null: there is no other address for it than the one it came from. */
export function pathOf(place: Place): string | null {
  if (place.kind === "task") return place.taskId && `/tasks/${place.taskId}`;
  return place.kind === "start" ? "/" : `/${place.kind}`;
}

type State = ReturnType<typeof useStore.getState>;
/** What of it says which tasks there are. */
type Lists = Pick<State, "workspaces" | "sessions" | "views">;
type Opening = Pick<State, "page" | "selectedWorkspace" | "wantedTask">;
/** `state`, in the browser's history: which page `/` is, or whose draft `/new` is. */
type Entry = { path: string; state: { page?: string; draft?: string } | null };

let active = false;
/** What the address says now, as far as this page wrote or read it. */
let entry: Entry | null = null;
/** The workspace it is about. */
let entryOf: string | null = null;
/** The app follows the address, or corrects it: no new entry. */
let following = false;
/** The address named a place at the start, or the user has opened something since: no kept place counts any more. */
let settled = false;
/** The account that was open in this page, or whose task the sign-in was started for. */
let owner: Destination["owner"];

const usable = (s: State) => s.ready && s.startProblem === null && s.cloudAccount?.connected === true;
const here = (): Entry => ({ path: location.pathname + location.search + location.hash, state: history.state });

/** A task of the list has its own ID everywhere. One started in this tab keeps the draft's, and learns its ID from the cloud. */
function taskIdOf(s: Omit<Lists, "workspaces">, workspaceId: string): string | null {
  const session = s.sessions[workspaceId]?.[0];
  if (!session) return null;
  return s.views[session.id]?.cloudConnection?.taskId ?? (session.id === workspaceId ? workspaceId : null);
}

function entryFor(s: State): Entry {
  const at = (place: Place, state: Entry["state"] = null) => ({ path: pathOf(place) ?? location.pathname, state });
  if (s.page === "home") return at({ kind: "tasks" });
  if (s.page === "schedules") return at({ kind: "schedules" });
  if (s.page === "task") return at({ kind: "task", taskId: s.wantedTask?.taskId ?? null });
  if (s.page !== "workspace" || !s.selectedWorkspace) return at({ kind: "start" }, { page: s.page });
  const taskId = taskIdOf(s, s.selectedWorkspace);
  return taskId ? at({ kind: "task", taskId }) : at({ kind: "new" }, { draft: s.selectedWorkspace });
}

const same = (a: Entry, b: Entry) => a.path === b.path && a.state?.page === b.state?.page && a.state?.draft === b.state?.draft;

function write() {
  const s = useStore.getState();
  if (!usable(s)) return;
  const next = entryFor(s);
  const before = entry;
  const beforeOf = entryOf;
  entryOf = s.page === "workspace" ? s.selectedWorkspace : null;
  if (before && same(before, next)) return;
  const draft = before?.state?.draft;
  // The first message of a new task was accepted, or the list had its task already.
  const started = !!draft && !next.state && !!entryOf && [draft, chatNow(draft)].includes(entryOf);
  // The open task was deleted, and the store went Home.
  const deleted = !!beforeOf && s.page === "home" && !s.workspaces.some((w) => w.id === beforeOf);
  const replace = !before || following || started || deleted;
  if (!replace) settled = true;
  entry = next;
  try {
    history[replace ? "replaceState" : "pushState"](next.state, "", next.path);
  } catch {
    // Safari refuses more than 100 of these within seconds. The app goes on; the next step writes again.
  }
}

/** `go` moves the app without the user: the entry of now is corrected. */
function correct(go: () => void = () => {}) {
  following = true;
  try {
    go();
    write();
  } finally {
    following = false;
  }
}

const start = (lists: Lists): Opening => ({ page: "workspace", selectedWorkspace: lists.workspaces.find((w) => inMainList(lists, w))?.id ?? null, wantedTask: null });

/** What the address opens, without asking the cloud: a task that isn't here is looked for next (`look`). */
function opening(lists: Lists): Opening & { named: boolean } {
  const { workspaces } = lists;
  const place = placeOf(location.pathname);
  const none = { selectedWorkspace: null, wantedTask: null };
  if (place.kind === "tasks") return { ...none, page: "home", named: true };
  if (place.kind === "schedules") return { ...none, page: "schedules", named: true };
  if (place.kind === "task") {
    const { taskId } = place;
    const known = taskId && workspaces.find((w) => taskIdOf(lists, w.id) === taskId);
    if (known) return { ...none, page: "workspace", selectedWorkspace: known.id, named: true };
    return { ...none, page: "task", wantedTask: { taskId, state: taskId ? "looking" : "missing" }, named: true };
  }
  const draft = place.kind === "new" ? history.state?.draft : undefined;
  const kept = typeof draft === "string" && workspaces.find((w) => w.id === chatNow(draft));
  return kept ? { ...none, page: "workspace", selectedWorkspace: kept.id, named: true } : { ...start(lists), named: false };
}

/** For `actions.init`: what is open once the lists are there. Undefined where the address doesn't count (desktop). */
export function openingAtStart(lists: Lists): Opening | undefined {
  if (!active) return undefined;
  const { named, ...open } = opening(lists);
  settled = named;
  return open;
}

/** Asks the cloud for the task in the address. Only the last address counts: the store holds another `wantedTask` by then. */
async function look(taskId: string) {
  const wanted = { taskId, state: "looking" as const };
  useStore.setState({ page: "task", selectedWorkspace: null, wantedTask: wanted });
  const still = () => useStore.getState().page === "task" && useStore.getState().wantedTask === wanted && usable(useStore.getState());
  if (!still()) return;
  const say = (state: "missing" | "unanswered") => useStore.setState({ wantedTask: { taskId, state } });
  try {
    const found = await api.findTask(taskId);
    if (!still()) return;
    // An archived one is not in the store.
    const there = !!found && (useStore.getState().workspaces.some((w) => w.id === found.workspaceId) || (await actions.showArchived(found.workspaceId)));
    if (!still()) return;
    if (found && there) correct(() => actions.selectWorkspace(found.workspaceId));
    else say("missing");
  } catch {
    if (still()) say("unanswered");
  }
}

/** Try again, on the page that says that there was no answer. */
export function lookAgain() {
  const { wantedTask } = useStore.getState();
  if (wantedTask?.taskId) void look(wantedTask.taskId);
}

/** Back, Forward, or an address typed over this one: the app goes where it says. */
function follow() {
  entry = here();
  entryOf = null;
  settled = true;
  const s = useStore.getState();
  // Not read yet: the start reads the address then.
  if (!s.ready || s.startProblem !== null) return;
  const { named: _, ...open } = opening(s);
  // Signed out there is nothing to read; the sign-in page only names what is waiting.
  if (!usable(s)) return useStore.setState(open);
  const { kind } = placeOf(location.pathname);
  const page = kind === "start" ? history.state?.page : undefined;
  correct(() => {
    if (kind === "tasks") actions.openHome();
    else if (kind === "schedules") actions.openSchedules();
    else if (open.wantedTask?.state === "looking") void look(open.wantedTask.taskId!);
    else if (open.wantedTask) useStore.setState(open);
    else if (page === "settings") actions.openSettings();
    else if (page === "billing") actions.openBilling();
    else if (page === "account") actions.openAccount();
    else if (page === "insights") actions.openInsights();
    else if (page === "root" && s.sessions.root) actions.openRoot();
    else if (page === "rootMemory" && s.sessions.root) actions.openRootMemory();
    // The empty page, from before there was a task.
    else if (page === "workspace" || !open.selectedWorkspace) useStore.setState({ page: "workspace", selectedWorkspace: null });
    else actions.selectWorkspace(open.selectedWorkspace);
  });
}

/** The account's chats can be read: at the start, or after signing in without leaving the page. */
function arrive(s: State) {
  const { subject } = s.cloudAccount!;
  const another = !!owner && owner.subject !== subject;
  owner = { subject };
  if (another) {
    // Nothing the page still has is this account's. Its own chats come with the next list.
    forgetPlace();
    actions.eraseUnsent();
    // The store is still handling the news of the account.
    queueMicrotask(() => useStore.setState({ workspaces: [], sessions: {}, views: {}, selectedSession: {} }));
  }
  const { page, wantedTask } = useStore.getState();
  if (page === "task" && wantedTask?.state === "looking") void look(wantedTask.taskId!);
  correct();
}

/** Web, before anything is read. */
export function startAddress() {
  active = true;
  // At once, also signed out. The rest is known when the lists are there.
  const place = placeOf(location.pathname);
  const path = pathOf(place) ?? location.pathname;
  if (place.kind !== "start" && here().path !== path) history.replaceState(history.state, "", path);
  let before = false;
  useStore.subscribe((s) => {
    const now = usable(s);
    const arrived = now && !before;
    before = now;
    if (arrived) arrive(s);
    else if (now) write();
  });
  window.addEventListener("popstate", follow);
}

/** The way back from a hosted page or GitHub, kept by the page before. It moves the user only if the address named no place. */
export function goBackTo(go: () => void) {
  if (!active) return go();
  if (!settled) correct(go);
}

/** The task the sign-in page is in front of. With its account, if one was open in this page. */
export function waitingTask(): Destination | null {
  if (!active) return null;
  const place = placeOf(location.pathname);
  return place.kind === "task" && place.taskId ? { task: place.taskId, ...(owner ? { owner } : {}) } : null;
}

/** Back from the hosted sign-in page, also without a session: the address is the task's again, unless it was opened as another account. */
export function returnFromSignIn(to: Destination | null, account: { connected: boolean; subject: string | null }) {
  const place = placeOf(`/tasks/${to?.task}`);
  const others = !!to?.owner && account.connected && to.owner.subject !== account.subject;
  const back = !others && place.kind === "task" && place.taskId !== null;
  if (back && to?.owner) owner = to.owner;
  history.replaceState(null, "", back ? pathOf(place) : "/");
}

/** The user signed out, or this browser is another account's now: the address names nothing of the last one. */
export function forgetPlace() {
  if (!active) return;
  correct(() => useStore.setState({ page: "workspace", selectedWorkspace: null, wantedTask: null }));
  entry = { path: "/", state: null };
  entryOf = null;
  history.replaceState(null, "", "/");
}
