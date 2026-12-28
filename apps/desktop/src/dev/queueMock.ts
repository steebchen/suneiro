import type { CoreEvent } from "../lib/api";
import type { QueueChange, QueueItem } from "../lib/web/messageQueue";

const CHAT = "s-wq";
/** After a Stop two messages were held. Then the user sent one that waits, and stopped a turn for another. */
const seed = (): QueueItem[] => [
  { id: "q-now", text: "Stop there: keep the old endpoint, too, and mark it as deprecated.", images: 0, version: 1, state: "waiting", now: true },
  { id: "q-held", text: "Then rename the table to invoice_exports.", images: 0, version: 1, state: "held", code: "task_stopped" },
  { id: "q-wait", text: "And run the whole test suite again when that is done.", images: 1, version: 1, state: "waiting" },
];

/**
 * The core with a cloud that keeps waiting messages, for `?cloud-queue` in the browser preview; `off`: it was switched off, `paused`: the task is paused.
 * `paused`: `?cloud-paused=<reason>`, a paused task without waiting messages (`paused_at_limit`, `paused_machine_lost`, `task_requests_used_up`, `task_ended`), and
 * with `&pause=pausing` or `&pause=files_gone` before or after it.
 */
export function createQueueMock({ mode, paused, pause, emit }: { mode: string | null; paused: string | null; pause: string | null; emit: (...events: CoreEvent[]) => void }) {
  const on = mode !== null || paused !== null;
  let state = (paused !== null ? (pause ?? "paused") : mode === "paused" ? "paused" : null) as Extract<CoreEvent, { type: "cloudPause" }>["pause"];
  const told = (): CoreEvent[] => (paused === null && mode !== "paused" ? [] : [{ type: "cloudPause", sessionId: CHAT, taskId: "preview", pause: state, reason: state && (paused || "paused_at_limit"), keptUntil: paused === "task_ended" && state === "paused" ? Date.now() + 7 * 86400e3 : null, cause: null }]);
  const sessions: Record<string, unknown[]> = on ? { wq: [{ id: CHAT, workspaceId: "wq", agentId: "claude", acpSessionId: null, parentSessionId: null, title: "", createdAt: 1, model: "claude-sonnet-4-6", effort: null }] } : {};
  let items = (mode === null ? [] : seed()).map((i): QueueItem => (mode === "off" || mode === "paused" ? { ...i, now: undefined, state: "held", code: mode === "off" ? "queue_unavailable" : "task_ended" } : i));
  const list = (): CoreEvent => ({ type: "cloudQueue", sessionId: CHAT, ...(mode === "off" ? { items: null, held: items } : { items }), limit: 5 });
  const change = (id: string, next: Partial<QueueItem>) => (items = items.map((i) => (i.id === id ? { ...i, ...next } : i)));
  return {
    workspaces: on ? [{ id: "wq", repoId: "r2", name: "Cloud", branch: "main", baseBranch: "main", path: "phantom://preview/wq", status: "ready", createdAt: Date.now() - 1200e3, title: "Speed up the invoice export", archivedAt: null, unread: false }] : [],
    sessions,
    history: on
      ? [
          { type: "userMessage", sessionId: CHAT, text: "The invoice export takes 40 seconds for large accounts. Find out why, and make it faster.", ts: Date.now() - 600e3, images: [] },
          { type: "sessionUpdate", sessionId: CHAT, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "The export loads every line item with a query of its own. I'm replacing that with one query that streams the rows, and a test with 10,000 items." } } },
        ].map((event, i) => ({ ...event, cloudSeq: i + 1 }))
      : [],
    /** What the chat says when it connects, after everything else. */
    connect: (sessionId: string): CoreEvent[] => (on && sessionId === CHAT ? [{ type: "sessionState", sessionId, state: state ? "idle" : "running", error: null }, ...told(), list()] : []),
    /** The person went on with it. */
    goesOn: (sessionId: string) => {
      if (!on || sessionId !== CHAT || !state) return;
      state = null;
      emit(...told());
    },
    cancel: (sessionId: string) => {
      if (!on || sessionId !== CHAT) return;
      items = items.map((i) => ({ ...i, now: undefined, state: "held", code: "task_stopped" }));
      emit({ type: "turnEnd", sessionId, stopReason: "cancelled", ts: Date.now() }, { type: "sessionState", sessionId, state: "idle", error: null }, list());
    },
    handlers: {
      queue_message: ({ text, images, whenBusy, operation }: { text: string; images: string[]; whenBusy: "queue" | "stop"; operation: string }) => {
        const item: QueueItem = { id: operation, text, images: images.length, version: 1, state: "waiting", ...(whenBusy === "stop" ? { now: true } : {}) };
        const at = whenBusy === "stop" ? items.filter((i) => i.now).length : items.length;
        items = [...items.slice(0, at), item, ...items.slice(at)];
        emit(list());
        return { queued: true };
      },
      queue_change: ({ itemId, change: what }: { itemId: string; change: QueueChange }) => {
        const item = items.find((i) => i.id === itemId);
        if (what.kind === "delete") items = items.filter((i) => i.id !== itemId);
        else if (item && what.kind === "save") change(itemId, { text: what.prompt, version: item.version + 1, editingUntil: undefined });
        else change(itemId, { state: "waiting", code: undefined, ...(what.kind === "send" && what.now ? { now: true } : {}) });
        emit(list());
        return { sent: false };
      },
      queue_editing: ({ itemId, done }: { itemId: string; done?: boolean }) => {
        change(itemId, { editingUntil: done ? undefined : Date.now() + 120_000 });
        emit(list());
      },
      queue_lookup: () => false,
      queue_refresh: () => emit(list()),
      queue_forget: () => {},
    },
  };
}
