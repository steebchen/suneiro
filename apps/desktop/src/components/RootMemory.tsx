import { type FormEvent, type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import clsx from "clsx";
import { ArrowLeft, Brain, Loader2, RotateCw } from "lucide-react";
import { api, type RootMemory, type RootMemoryChange } from "../lib/api";
import { REMOVED_STEP } from "../lib/root";
import { actions, useStore } from "../lib/store";
import type { Item } from "../lib/transcript";
import { isRefusedMemory, memoryProblem } from "../lib/web/rootMemory";
import { webButton, WebPage, webPrimary } from "./WebBilling";

/**
 * Web: what Suneiro Cloud's Root remembers: its rows in the chat, and the page where the user adds, changes and removes entries.
 * The page keeps the entries only as long as it is open. An entry can have words of a task: it is text, never Markdown or HTML.
 */

export const ROOT_SUMMARY: Record<"compacted" | "reset", string> = {
  compacted: "Root now works from a short summary of the messages above. They stay here.",
  reset: "Root started over and no longer remembers the earlier turns of this chat. Saved entries stay.",
};

type MemoryItem = Extract<Item, { kind: "rootMemory" }>;
const GONE = "Removed from memory";

export const rootMemoryText = ({ text, removed }: MemoryItem) => (removed ? GONE : text === null ? REMOVED_STEP.label : `Remembered: ${text}`);

export function RootMemoryRow({ item }: { item: MemoryItem }) {
  const [busy, setBusy] = useState(false);
  const row = useRef<HTMLDivElement>(null);
  const bare = item.removed || item.text === null;
  const undo = async () => {
    setBusy(true);
    const done = await actions.undoRootMemory(item.id);
    setBusy(false);
    // The button is gone; the keyboard stays where it was.
    if (done && [null, document.body].includes(document.activeElement as HTMLElement | null)) row.current?.focus({ preventScroll: true });
  };
  return (
    <div ref={row} tabIndex={-1} data-root-memory className="flex items-start gap-2 px-2.5 py-2 text-[12.5px] leading-5 text-muted outline-none">
      <Brain size={13} aria-hidden className={clsx("mt-[3.5px] shrink-0", bare && "text-faint")} />
      <p className="selectable max-h-60 min-w-0 flex-1 overflow-y-auto whitespace-pre-wrap wrap-anywhere">{bare ? rootMemoryText(item) : <>Remembered: <span className="text-fg/85">{item.text}</span></>}</p>
      {!bare && (
        <>
          {" "}
          <button type="button" aria-disabled={busy} onClick={() => !busy && void undo()} className={clsx("-my-2.5 shrink-0 px-2 py-2.5 font-medium text-accent hover:underline md:-my-1 md:py-1", busy && "opacity-60")}>
            Undo
          </button>
        </>
      )}
    </div>
  );
}

const backToRoot = () => actions.openRoot();
/** Of the date it was saved or last changed; nothing where the cloud sent none. */
const dayOf = (iso: string) => (Number.isNaN(Date.parse(iso)) ? "" : new Date(iso).toLocaleDateString(undefined, { dateStyle: "medium" }));
const SOURCE = { user: "You said this", task: "Allowed by you" };
const NOT_CONNECTED = "not connected any more";

/** The form of one entry. `from`: as it was when the user began. */
type Draft = { text: string; projectId: string };
type Editing = Draft & { from: RootMemory };
const NOTHING: Draft = { text: "", projectId: "" };

/** What is different from the entry that the user began to change. */
function changes({ from, text, projectId }: Editing): RootMemoryChange {
  return {
    ...(text.trim() === from.text.trim() ? {} : { text }),
    ...(projectId === (from.projectId ?? "") ? {} : projectId ? { projectId } : { projectId: null, ...(from.kind === "project" ? { kind: "preference" as const } : {}) }),
  };
}

export function RootMemoryPage() {
  const revision = useStore((s) => s.rootMemory.revision);
  const deletions = useStore((s) => s.rootMemory.deletions);
  const repos = useStore((s) => s.repos);
  const [entries, setEntries] = useState<RootMemory[] | null>(null);
  /** Why the list couldn't be read. */
  const [unread, setUnread] = useState<string | null>(null);
  const [reading, setReading] = useState(true);
  /** Chats that were deleted before the list was last asked for. */
  const [readAt, setReadAt] = useState(deletions);
  const [adding, setAdding] = useState(NOTHING);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [asking, setAsking] = useState(false);
  /** The one write on its way: "add", "edit", "all" or an entry's ID. */
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<{ at: string; text: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const alive = useRef(true);
  const heading = useRef<HTMLHeadingElement>(null);
  const reader = useRef({ running: false, again: false });

  /** One read at a time. An answer that was asked for before the last change says nothing, so it is asked for again. */
  const read = async () => {
    const now = reader.current;
    now.again = true;
    if (now.running) return;
    now.running = true;
    setReading(true);
    while (now.again && alive.current) {
      now.again = false;
      const at = useStore.getState().rootMemory.deletions;
      try {
        const list = await api.rootMemories();
        if (now.again || !alive.current) continue;
        setEntries(list);
        setReadAt(at);
        setUnread(null);
      } catch (e) {
        if (!now.again && alive.current) setUnread(memoryProblem(e, true));
      }
    }
    now.running = false;
    if (alive.current) setReading(false);
  };
  useEffect(() => {
    alive.current = true;
    return () => void (alive.current = false);
  }, []);
  useEffect(() => void read(), [revision]);

  // What came from a chat goes with it. Until the list is read again nobody here knows which entries those are.
  const shown = entries && (deletions > readAt ? entries.filter((entry) => entry.source === "user") : entries);

  const open = editing?.from.id;
  useEffect(() => {
    if (!entries?.length) setAsking(false);
    if (!open || !entries || entries.some((entry) => entry.id === open)) return;
    setEditing(null);
    setNotice("The entry you were changing was removed.");
  }, [entries, open]);

  /** One write. What it changes shows at once, and the list is read again. */
  const write = async <T,>(at: string, call: () => Promise<T>, then: (answer: T) => void) => {
    if (busy) return;
    setBusy(at);
    setProblem(null);
    setNotice(null);
    try {
      const answer = await call();
      if (!alive.current) return;
      then(answer);
      void read();
    } catch (e) {
      if (!alive.current) return;
      setProblem({ at, text: memoryProblem(e) });
      // It can have arrived, or the entry is gone.
      if (!isRefusedMemory(e) || (e as { code?: unknown }).code === "memory_not_found") void read();
    } finally {
      if (alive.current) setBusy(null);
    }
  };
  const saved = (entry: RootMemory) => setEntries((list) => [entry, ...(list ?? []).filter((x) => x.id !== entry.id)]);
  const toHeading = () => setTimeout(() => heading.current?.focus({ preventScroll: true }));

  const add = () => {
    if (adding.text.trim())
      void write("add", () => api.addRootMemory(adding.text, adding.projectId || null), (entry) => {
        saved(entry);
        setAdding({ ...adding, text: "" });
      });
  };
  const change = () => {
    if (!editing) return;
    const what = changes(editing);
    if (!Object.keys(what).length) return stopEditing();
    void write("edit", () => api.changeRootMemory(editing.from.id, what), (entry) => {
      saved(entry);
      stopEditing();
    });
  };
  /** The keyboard goes back to where it was. */
  const stopEditing = () => {
    setEditing(null);
    setProblem((p) => (p?.at === "edit" ? null : p));
    setTimeout(() => document.querySelector<HTMLElement>(`[data-edit="${editing?.from.id}"]`)?.focus());
  };
  const remove = (id: string) =>
    write(id, () => api.removeRootMemory(id), () => {
      setEntries((list) => list && list.filter((x) => x.id !== id));
      toHeading();
    });
  const removeAll = () =>
    write("all", api.clearRootMemory, () => {
      setEntries([]);
      setAsking(false);
      toHeading();
    });

  const alertAt = (at: string) => problem?.at === at && <Alert>{problem.text}</Alert>;
  const project = (id: string) => repos.find((r) => r.id === id)?.name ?? NOT_CONNECTED;

  return (
    <WebPage title="Root's memory" onClose={backToRoot}>
      <div className="space-y-3">
        <button type="button" onClick={backToRoot} className={webButton}>
          <ArrowLeft size={12} /> Back to Root
        </button>
        <p className="text-muted">Root keeps what you tell it here. Put the key point first. Root sees a preview of long entries and can look up the details when needed. Its memory of a long chat is a short summary and can miss details.</p>
      </div>
      <div data-page="root-memory" className="space-y-8">
        {!shown && reading ? (
          <p role="status" data-loading className="flex items-center gap-2 text-muted">
            <Loader2 size={13} className="animate-spin" /> Loading…
          </p>
        ) : (
          <>
            {unread && (
              <div className="space-y-2">
                <Alert>{shown ? `This list may be out of date. ${unread}` : unread}</Alert>
                <button type="button" disabled={reading} onClick={() => void read()} className={webButton}>
                  <RotateCw size={12} className={clsx(reading && "animate-spin")} /> Try again
                </button>
              </div>
            )}
            {shown && (
              <>
                <EntryForm label="Add to Root's memory" submit="Add" draft={adding} onChange={(draft) => (setAdding(draft), problem?.at === "add" && setProblem(null))} onSubmit={add} busy={busy === "add"} locked={!!busy} problem={alertAt("add")} />
                <section aria-label="Entries" className="space-y-3">
                  <div className="flex flex-wrap items-center gap-3">
                    <h2 ref={heading} tabIndex={-1} className="flex-1 text-[15px] font-semibold outline-none">
                      What Root remembers
                    </h2>
                    {shown.length > 0 && !asking && (
                      <button type="button" onClick={() => setAsking(true)} className={webButton}>
                        Remove all
                      </button>
                    )}
                  </div>
                  {asking && <AskAll busy={busy === "all"} onCancel={() => (setAsking(false), toHeading())} onRemove={() => void removeAll()} problem={alertAt("all")} />}
                  {notice && (
                    <p role="status" className="text-muted">
                      {notice}
                    </p>
                  )}
                  {shown.length === 0 && entries?.length === 0 && <p className="rounded-lg border border-border px-4 py-6 text-center text-muted">Root remembers nothing yet. Tell it in the chat, or add something here.</p>}
                  {shown.length > 0 && (
                    <ul aria-label="What Root remembers" className="divide-y divide-border rounded-lg border border-border">
                      {shown.map((entry) => (
                        <li key={entry.id} className="space-y-2 px-4 py-3">
                          {editing?.from.id === entry.id ? (
                            <EntryForm label="Change this entry" submit="Save" draft={editing} onChange={(draft) => (setEditing({ ...editing, ...draft }), problem?.at === "edit" && setProblem(null))} onSubmit={change} onCancel={stopEditing} busy={busy === "edit"} locked={!!busy} problem={alertAt("edit")} />
                          ) : (
                            <>
                              <p id={`memory-${entry.id}`} data-entry-text className="selectable max-h-60 overflow-y-auto text-[13px] leading-relaxed whitespace-pre-wrap wrap-anywhere">
                                {entry.text}
                              </p>
                              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                                <p data-entry-about className="min-w-0 flex-1 basis-48 wrap-anywhere text-muted">
                                  {[entry.projectId ? `Project: ${project(entry.projectId)}` : "All projects", entry.source && SOURCE[entry.source], dayOf(entry.updatedAt)].filter(Boolean).join(" · ")}
                                </p>
                                <div className="flex gap-2">
                                  <button type="button" data-edit={entry.id} disabled={!!busy} aria-describedby={`memory-${entry.id}`} onClick={() => (setNotice(null), setProblem(null), setEditing({ from: entry, text: entry.text, projectId: entry.projectId ?? "" }))} className={webButton}>
                                    Edit
                                  </button>
                                  <button type="button" disabled={!!busy} aria-describedby={`memory-${entry.id}`} onClick={() => void remove(entry.id)} className={webButton}>
                                    {busy === entry.id && <Loader2 size={12} className="animate-spin" />}
                                    Remove
                                  </button>
                                </div>
                              </div>
                              {alertAt(entry.id)}
                            </>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              </>
            )}
          </>
        )}
      </div>
    </WebPage>
  );
}

function Alert({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="rounded-md bg-del-bg px-3 py-2 text-del-fg">
      {children}
    </p>
  );
}

function AskAll({ busy, onCancel, onRemove, problem }: { busy: boolean; onCancel: () => void; onRemove: () => void; problem: ReactNode }) {
  const cancel = useRef<HTMLButtonElement>(null);
  const id = useId();
  useEffect(() => cancel.current?.focus(), []);
  return (
    <div
      role="alertdialog"
      aria-labelledby={id}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        onCancel();
      }}
      className="space-y-3 rounded-lg border border-del-fg/50 px-4 py-3"
    >
      <p id={id} className="text-[13px]">
        Remove everything Root remembers? Your tasks stay.
      </p>
      {problem}
      <div className="flex flex-wrap gap-2">
        <button ref={cancel} type="button" onClick={onCancel} className={webButton}>
          Cancel
        </button>
        <button type="button" disabled={busy} onClick={onRemove} className="flex items-center justify-center gap-1.5 rounded-md border border-del-fg/50 bg-del-bg px-3 py-1.5 font-medium text-del-fg hover:border-del-fg disabled:opacity-50 max-md:min-h-10">
          {busy && <Loader2 size={12} className="animate-spin" />}
          Remove everything
        </button>
      </div>
    </div>
  );
}

const FIELD = "w-full rounded-md border border-border bg-bg px-3 py-2 text-[13px] outline-none focus:border-accent max-md:text-base";

function EntryForm({ label, submit, draft, onChange, onSubmit, onCancel, busy, locked, problem }: { label: string; submit: string; draft: Draft; onChange: (draft: Draft) => void; onSubmit: () => void; onCancel?: () => void; busy: boolean; /** Another change is on its way. */ locked: boolean; problem: ReactNode }) {
  const repos = useStore((s) => s.repos);
  const id = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const isEdit = !!onCancel;
  useEffect(() => {
    if (isEdit) field.current?.focus();
  }, [isEdit]);
  const { text, projectId } = draft;
  // The one it has stays to choose, also without access to it.
  const choices = repos.filter((r) => !r.unavailable || r.id === projectId);
  const send = (e: FormEvent | KeyboardEvent) => {
    e.preventDefault();
    if (!locked) onSubmit();
  };
  return (
    <form
      aria-label={label}
      onSubmit={send}
      onKeyDown={(e) => {
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) return send(e);
        if (e.key !== "Escape") return;
        // The page closes with Escape, and would take this text along.
        if (onCancel) (e.preventDefault(), onCancel());
        else if (text.trim()) (e.preventDefault(), (e.target as HTMLElement).blur());
      }}
      className="space-y-2"
    >
      <label htmlFor={`${id}t`} className="block text-[13px] font-medium">
        {isEdit ? "Text" : label}
      </label>
      <textarea ref={field} id={`${id}t`} rows={2} value={text} readOnly={busy} onChange={(e) => onChange({ text: e.target.value, projectId })} placeholder={isEdit ? undefined : "For example: Use pnpm, not npm."} className={clsx(FIELD, "field-sizing-content max-h-60 min-h-16 resize-none")} />
      {problem}
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex min-w-0 flex-1 basis-56 items-center gap-2 text-muted">
          <span className="shrink-0">For</span>
          <select value={projectId} disabled={busy} onChange={(e) => onChange({ text, projectId: e.target.value })} className={clsx(FIELD, "min-w-0 flex-1 text-fg md:py-1.5 md:text-xs")}>
            <option value="">All projects</option>
            {projectId && !choices.some((r) => r.id === projectId) && <option value={projectId}>A project that is {NOT_CONNECTED}</option>}
            {choices.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
        </label>
        <div className="flex gap-2">
          {onCancel && (
            <button type="button" onClick={onCancel} className={webButton}>
              Cancel
            </button>
          )}
          <button type="submit" disabled={locked || !text.trim()} className={webPrimary}>
            {busy && <Loader2 size={12} className="animate-spin" />}
            {submit}
          </button>
        </div>
      </div>
    </form>
  );
}
