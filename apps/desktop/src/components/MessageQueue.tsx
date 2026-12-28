import { clsx } from "clsx";
import { ArrowUp, ChevronDown, Clock, CornerDownLeft, Image as ImageIcon, Loader2, Pencil, X } from "lucide-react";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { recoveryBlocksSend } from "../lib/cloudRecovery";
import { IS_WEB } from "../lib/platform";
import { actions, isCloudSession, type Queued, type SessionView, useStore } from "../lib/store";
import { type Adding, addingState, isStopping, itemState, type MessageQueue as Queue, type QueueEditor, type QueueItem, shownAdding, TEXTS } from "../lib/web/messageQueue";
import * as cloudQueue from "../lib/web/queueActions";

/** Whether a message can go out while the agent works: into the running turn, or in its place. `pictures`: it has some. */
export function nowOffered(s: ReturnType<typeof useStore.getState>, sessionId: string, pictures: boolean): boolean {
  const view = s.views[sessionId];
  if (view?.cloudQueue) return cloudQueue.canSendNow(view);
  // Without its own list the cloud has no way to put a message in the place of a turn, and only text can go into one.
  return view?.state === "running" && (!isCloudSession(sessionId) || (view.capabilities?.steering === true && !pictures));
}

/** The composer's message goes out now (`nowOffered`). */
export function sendNow(sessionId: string, text: string, images: string[]) {
  const view = useStore.getState().views[sessionId];
  if (!view?.cloudQueue) void actions.sendNow(sessionId, text, images);
  else if (cloudQueue.steers(view) && !images.length) void cloudQueue.steer(sessionId, text);
  else cloudQueue.add(sessionId, text, images, "stop");
}

const SMALL = "flex shrink-0 items-center justify-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted enabled:hover:bg-hover enabled:hover:text-fg disabled:opacity-50 max-md:min-h-10 max-md:px-2.5 max-md:text-xs";
const ICON = clsx(SMALL, "max-md:min-w-10");

/** The messages that wait for this turn to end: those of this page, or those that Suneiro Cloud keeps. */
export function MessageQueue({ sessionId, cloud, planNeeded }: { sessionId: string; cloud: boolean; planNeeded: boolean }) {
  const view = useStore((s) => s.views[sessionId]);
  const now = useStore((s) => nowOffered(s, sessionId, false));
  // An editor whose page is gone must not hold what waits.
  useEffect(() => {
    cloudQueue.comeBack(sessionId);
    return () => cloudQueue.leave(sessionId);
  }, [sessionId]);
  if (!view) return null;
  const queue = view.cloudQueue;
  /** What is still in the cloud's list while its queue is switched off. New messages are the page's then. */
  const held = view.cloudHeld;
  const note = (queue ?? held)?.note;
  const props = { sessionId, view, now, planNeeded };
  const adding = queue ? shownAdding(queue, cloudQueue.messagesOf(view)) : [];
  const texts = queue ? [...queue.items.map((i) => i.text), ...adding.map((a) => a.text)] : [...(held?.items ?? []).map((i) => i.text), ...view.queued.map((q) => q.text)];
  const waiting = queue ? queue.items.some((i) => i.state === "waiting") : view.queued.some((q) => !q.held);
  const asked = view.questions.length > 0 || view.permissions.some((p) => !p.answer);
  return (
    <>
      {(texts.length > 0 || queue?.editor) && (
        <section data-queue aria-label="Waiting messages" className="max-h-[45vh] overflow-y-auto border-b border-border px-3 py-1.5 text-xs text-muted">
          {!!held?.items.length && (
            <ul className={clsx("divide-y divide-border/60", view.queued.length > 0 && "border-b border-border/60")}>
              <CloudRows {...props} queue={held} adding={[]} off />
            </ul>
          )}
          {cloud && !queue && view.queueHeld && (
            <div className="flex items-center gap-2 py-1">
              <span>Cloud follow-ups paused. Check status before sending again.</span>
              <button type="button" onClick={() => void actions.reconnectCloud(sessionId)} className="rounded border border-border px-2 py-1 hover:bg-hover max-md:min-h-10">Reconnect</button>
            </div>
          )}
          {waiting && !view.ended && asked && <p className="py-1">Answer the question above first{now ? ", or stop and send" : ""}.</p>}
          {waiting && !view.ended && cloud && !queue && <p className="py-1">{TEXTS.keepOpen}</p>}
          <ul className="divide-y divide-border/60">
            {queue ? <CloudRows {...props} queue={queue} adding={adding} /> : view.queued.map((q, i) => <LocalRow key={q.id ?? `${i}:${q.text}`} {...props} cloud={cloud} index={i} item={q} />)}
          </ul>
          {view.ended && cloud && texts.length > 1 && (
            <button type="button" onClick={() => void actions.startWith(sessionId, texts, view.queued)} title="Opens a new task with these messages in the text box. Nothing is sent." className={clsx(SMALL, "ml-auto border border-border")}>
              Start a new task with all
            </button>
          )}
        </section>
      )}
      {/* One element that stays, so a screen reader says it once. */}
      {(queue ?? held) && (
        <p role="status" data-queue-note className={clsx("text-xs text-warn", note && "px-3 pt-2")}>
          {note}
        </p>
      )}
    </>
  );
}

type RowProps = { sessionId: string; view: SessionView; now: boolean; planNeeded: boolean };

/** `whole`: all of its text, to copy. */
function Row({ text, images = 0, state, problem, children, onEdit, whole = false }: { whole?: boolean; text: string; images?: number; state: string; problem?: string; children: ReactNode; onEdit?: () => void }) {
  return (
    <li data-queued className="flex items-start gap-2 py-1.5 max-md:flex-wrap">
      <Clock size={11} aria-hidden className="mt-0.5 shrink-0" />
      <div className="min-w-0 flex-1 max-md:basis-40">
        <p data-queued-text onClick={onEdit} className={clsx("whitespace-pre-wrap wrap-anywhere text-fg", whole ? "selectable" : "line-clamp-2", onEdit && "cursor-text")}>
          {text}
        </p>
        <p className="flex flex-wrap items-center gap-x-2 text-[11px]">
          {images > 0 && (
            <span data-queued-images className="inline-flex items-center gap-0.5">
              <ImageIcon size={11} aria-hidden /> {images} {images === 1 ? "image" : "images"}
            </span>
          )}
          <span data-queue-state className={clsx("wrap-anywhere", /^Not /.test(state) && "text-warn")}>{state}</span>
        </p>
        {problem && <p role="alert" className="text-[11px] text-warn">{problem}</p>}
      </div>
      <div className="flex shrink-0 flex-wrap items-center justify-end gap-0.5 max-md:ml-auto">{children}</div>
    </li>
  );
}

const EditButton = ({ onClick, busy = false, disabled = false }: { onClick: () => void; busy?: boolean; disabled?: boolean }) => (
  <button type="button" onClick={onClick} disabled={busy || disabled} aria-busy={busy} aria-label="Edit this message" title="Edit" className={ICON}>
    {busy ? <Loader2 size={12} className="animate-spin" /> : <Pencil size={12} />}
  </button>
);
const DeleteButton = ({ onClick, busy = false }: { onClick: () => void; busy?: boolean }) => (
  <button type="button" onClick={onClick} disabled={busy} aria-busy={busy} aria-label="Delete this message" title="Delete" className={ICON}>
    {busy ? <Loader2 size={12} className="animate-spin" /> : <X size={12} />}
  </button>
);
const STOPS = "Stops what the agent is doing. Its files stay.";
const STEERS = "The agent gets it right away, without stopping.";
const NowButton = ({ steers, stopping = false, disabled = false, onClick }: { steers: boolean; stopping?: boolean; disabled?: boolean; onClick: () => void }) => (
  <button type="button" onClick={onClick} disabled={disabled || stopping} title={steers ? STEERS : STOPS} className={SMALL}>
    <CornerDownLeft size={11} aria-hidden /> {stopping ? "Stopping…" : steers ? "Send now" : "Stop and send now"}
  </button>
);
const NewTaskButton = ({ sessionId, text, item, pictures = false }: { sessionId: string; text: string; item?: Queued; pictures?: boolean }) => (
  <button type="button" onClick={() => void actions.startWith(sessionId, [text], item && [item])} title={`Opens a new task with this message in the text box${pictures ? ", without its pictures" : ""}. Nothing is sent.`} className={SMALL}>
    Start a new task with it
  </button>
);

/** A message that only this page has: a chat on this Mac, or a cloud that keeps no messages itself. */
function LocalRow({ sessionId, view, now, planNeeded, cloud, index, item }: RowProps & { cloud: boolean; index: number; item: Queued }) {
  const { text, images, held, returned } = item;
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(text);
  const open = useRef(false);
  open.current = editing;
  // Leaving the chat mid-edit must not leave the queue paused forever.
  useEffect(() => () => void (open.current && actions.holdQueue(sessionId, false)), [sessionId]);
  const running = view.state === "running";
  const recoveryHeld = view.cloudRecoveryHold;
  const recoveryBlocked = recoveryBlocksSend(view);
  const start = () => {
    setValue(text);
    setEditing(true);
    actions.holdQueue(sessionId, true);
  };
  const finish = (save: boolean) => {
    if (save) actions.editQueued(sessionId, index, value);
    setEditing(false);
    actions.holdQueue(sessionId, false);
  };
  if (editing) return <EditorRow value={value} onChange={setValue} onSave={() => finish(true)} onCancel={() => finish(false)} hint={TEXTS.editing} />;
  const all = view.queued.filter((q) => !q.held);
  const state = view.ended ? TEXTS.ended : returned ? "Not confirmed." : view.pause ? TEXTS.paused : held ? (held === "stopped" ? TEXTS.stopped : "Not sent.") : `Waiting · ${all.indexOf(item) + 1} of ${all.length}`;
  const offline = cloud && view.cloudConnection?.connected === false;
  // Desktop: the core sends nothing past it, so it is sent again as it is, or deleted.
  const unclear = !IS_WEB && returned && item.operation;
  return (
    <Row text={text} images={images.length} state={state} onEdit={unclear ? undefined : start}>
      {view.ended ? (
        cloud && <NewTaskButton sessionId={sessionId} text={text} item={item} />
      ) : view.pause ? null : recoveryHeld && !running ? (
        <button type="button" disabled={recoveryBlocked || planNeeded} onClick={() => void actions.sendHeldCloudQueued(sessionId, index)} title="Explicitly send this held follow-up after verified resource recovery. No automatic queue replay." className={SMALL}>
          <CornerDownLeft size={11} aria-hidden /> Send explicitly
        </button>
      ) : held || returned || (view.queueHeld && !running) ? (
        <button
          type="button"
          // One without a clear answer may still be sent again: it could have arrived while there was a plan.
          disabled={recoveryBlocked || offline || (planNeeded && !returned)}
          onClick={() => void actions.sendQueued(sessionId, index)}
          title={returned ? "Suneiro Cloud didn't confirm this message. Sending it again is safe: it is never sent twice." : running ? "Sends it after this turn" : "Send"}
          className={SMALL}
        >
          <CornerDownLeft size={11} aria-hidden /> {returned ? "Send again" : "Send"}
        </button>
      ) : (
        now && !(cloud && images.length) && <NowButton steers={view.capabilities?.steering === true} disabled={recoveryBlocked || planNeeded} onClick={() => void actions.steerQueued(sessionId, index)} />
      )}
      {!unclear && <EditButton onClick={start} />}
      <DeleteButton
        onClick={() => {
          actions.unqueue(sessionId, index);
          if (unclear) cloudQueue.forget(sessionId, unclear);
        }}
      />
    </Row>
  );
}

/** Suneiro Cloud's list, and after it what is on its way there. `off`: its queue is switched off, so its messages can only be read and deleted. */
function CloudRows({ sessionId, view, queue, adding, now, planNeeded, off = false }: RowProps & { queue: Queue; adding: Adding[]; off?: boolean }) {
  // Another window's editing ends, or goes on, without a word.
  const [, draw] = useState(0);
  const until = Math.min(...queue.items.filter(cloudQueue.isEdited).map((i) => i.editingUntil!));
  useEffect(() => {
    if (!Number.isFinite(until)) return;
    const timer = setTimeout(() => (draw((n) => n + 1), cloudQueue.editingOver(sessionId)), Math.max(0, until - Date.now()) + 50);
    return () => clearTimeout(timer);
  }, [sessionId, until]);
  const all = queue.items.filter((i) => i.state === "waiting");
  const first = all.find((i) => i.now);
  return (
    <>
      {queue.items.map((item) =>
        queue.editor?.itemId === item.id && queue.editor.state !== "opening" && queue.editor.state !== "away" ? (
          <CloudEditor key={item.id} sessionId={sessionId} editor={queue.editor} ended={view.ended} />
        ) : (
          <CloudRow key={item.id} {...{ sessionId, view, queue, item, now, planNeeded, off }} state={itemState(item, { at: all.indexOf(item) + 1, of: all.length, next: item === first, ended: view.ended, paused: !!view.pause, off })} />
        ),
      )}
      {adding.map((a) => (
        <Row key={a.operation} text={a.text} images={a.images.length || a.lost} state={addingState(a, view.ended, !!view.pause)}>
          {a.state === "refused" && view.ended && <NewTaskButton sessionId={sessionId} text={a.text} pictures={a.images.length > 0} />}
          {!view.pause && (a.state === "unsure" || (a.state === "refused" && !view.ended && !a.lost)) && (
            <button type="button" onClick={() => cloudQueue.sendAgain(sessionId, a.operation)} className={SMALL}>
              Try again
            </button>
          )}
          {a.state === "refused" && <EditButton onClick={() => cloudQueue.editAdding(sessionId, a.operation)} />}
          {(a.state === "refused" || a.state === "unsure") && <DeleteButton onClick={() => cloudQueue.dropAdding(sessionId, a.operation)} />}
        </Row>
      ))}
    </>
  );
}

function CloudRow({ sessionId, view, queue, item, now, planNeeded, state, off }: RowProps & { queue: Queue; item: QueueItem; state: string; off: boolean }) {
  const action = queue.actions[item.id];
  const sending = action?.state === "sending" ? action.kind : null;
  const opening = queue.editor?.itemId === item.id && queue.editor.state === "opening";
  // This window's own hold, on its way in or out, isn't another window's.
  const elsewhere = !off && !queue.editor && cloudQueue.isEdited(item) && !view.ended;
  const offline = view.cloudConnection?.connected === false;
  const steers = cloudQueue.steers(view) && !item.images;
  const edit = () => void cloudQueue.edit(sessionId, item.id);
  const editable = !off && !item.now && !elsewhere && !view.ended;
  return (
    <Row text={item.text} whole={off} images={item.images} state={elsewhere ? TEXTS.elsewhere : state} problem={queue.problems[item.id]} onEdit={editable && !queue.editor && !action ? edit : undefined}>
      {action?.state === "unsure" && !(view.pause && action.kind !== "delete") ? (
        <button type="button" onClick={() => cloudQueue.tryItemAgain(sessionId, item.id)} className={SMALL}>
          Try again
        </button>
      ) : view.ended ? (
        <NewTaskButton sessionId={sessionId} text={item.text} pictures={item.images > 0} />
      ) : off || view.pause ? null : (
        <>
          {item.state === "held" && (
            <button type="button" disabled={offline || planNeeded || !!sending || elsewhere} aria-busy={sending === "send"} onClick={() => void cloudQueue.sendItem(sessionId, item.id)} title={view.state === "running" ? "Sends it after this turn" : "Send"} className={SMALL}>
              <CornerDownLeft size={11} aria-hidden /> Send
            </button>
          )}
          {item.state === "waiting" && !item.now && !elsewhere && (now || sending === "now") && (
            <NowButton steers={steers} stopping={sending === "now"} disabled={planNeeded || !!sending || (!steers && isStopping(queue))} onClick={() => void cloudQueue.sendItemNow(sessionId, item.id)} />
          )}
        </>
      )}
      {editable && action?.state !== "unsure" && <EditButton busy={opening} disabled={!!sending || !!queue.editor} onClick={edit} />}
      {action?.state !== "unsure" && <DeleteButton busy={sending === "delete"} onClick={() => void cloudQueue.deleteItem(sessionId, item.id)} />}
    </Row>
  );
}

function CloudEditor({ sessionId, editor, ended }: { sessionId: string; editor: QueueEditor; ended: boolean }) {
  const { state, changed, problem, value, images } = editor;
  const hint = state === "elsewhere" ? TEXTS.elsewhereOpen : changed ? TEXTS.changed : state === "unsure" ? "Suneiro Cloud didn't confirm your change. Trying again is safe." : (problem ?? TEXTS.editing);
  return (
    <EditorRow
      value={value}
      onChange={(text) => cloudQueue.type(sessionId, text)}
      onSave={() => void cloudQueue.save(sessionId)}
      onCancel={() => cloudQueue.close(sessionId)}
      hint={hint}
      warn={hint !== TEXTS.editing}
      saving={state === "saving"}
      canSave={!ended && (state === "open" || state === "unsure") && (!!value.trim() || images > 0)}
      saveText={state === "unsure" ? "Try again" : "Save"}
    />
  );
}

function EditorRow({ value, onChange, onSave, onCancel, hint, warn = false, saving = false, canSave = true, saveText = "Save" }: { value: string; onChange: (value: string) => void; onSave: () => void; onCancel: () => void; hint: string; warn?: boolean; saving?: boolean; canSave?: boolean; saveText?: string }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [value]);
  useEffect(() => {
    const el = ref.current;
    el?.focus();
    el?.setSelectionRange(el.value.length, el.value.length);
  }, []);
  return (
    <li className="py-1.5">
      <div className="rounded-lg border border-accent/50 bg-bg p-1.5">
        <textarea
          ref={ref}
          data-queue-editor
          aria-label="Text of this message"
          value={value}
          rows={1}
          readOnly={saving}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              if (canSave) onSave();
            } else if (e.key === "Escape") {
              e.preventDefault();
              if (!saving) onCancel();
            }
          }}
          className="selectable block w-full resize-none bg-transparent px-1 text-xs leading-relaxed text-fg outline-none max-md:text-[16px]"
        />
        <div className="mt-1 flex flex-wrap items-center gap-2 px-1 text-[11px]">
          <span role="status" className={clsx("min-w-0 flex-1", warn && "text-warn")}>{hint}</span>
          <button type="button" onClick={onCancel} disabled={saving} className={SMALL}>
            Cancel
          </button>
          <button type="button" onClick={onSave} disabled={!canSave || saving} aria-busy={saving} className="flex shrink-0 items-center justify-center rounded bg-accent px-2 py-0.5 font-medium text-accent-fg disabled:opacity-40 max-md:min-h-10 max-md:px-3">
            {saveText}
          </button>
        </div>
      </div>
    </li>
  );
}

/** Send while the agent works. `now`: the other way, where there is one; its arrow opens both. */
export function SendWays({ disabled, waiting, now, onSend }: { disabled: boolean; waiting: boolean; now: "stop" | "steer" | "stopping" | null; onSend: (now?: boolean) => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const items = () => [...(box.current?.querySelectorAll<HTMLButtonElement>("[role=menuitem]:not(:disabled)") ?? [])];
  useEffect(() => {
    if (open) items()[0]?.focus();
  }, [open]);
  const choose = (soon: boolean) => {
    setOpen(false);
    onSend(soon);
  };
  const after = "Send after this turn";
  const icon = "flex items-center justify-center bg-accent text-accent-fg disabled:opacity-40 max-md:h-10";
  const way = "flex w-full flex-col rounded px-2.5 py-1.5 text-left text-xs enabled:hover:bg-hover enabled:focus-visible:bg-hover disabled:opacity-50 max-md:min-h-10 max-md:justify-center";
  return (
    <div ref={box} className="relative flex shrink-0" onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && setOpen(false)}>
      <button type="button" onClick={() => onSend(false)} disabled={disabled} aria-busy={waiting} aria-label={after} title={`${after} (Enter)`} className={clsx(icon, "p-1.5 max-md:w-10", now ? "rounded-l-md" : "rounded-md")}>
        {waiting ? <Loader2 size={14} className="animate-spin" /> : <ArrowUp size={14} />}
      </button>
      {now && (
        <button ref={more} type="button" onClick={() => setOpen(!open)} disabled={disabled} aria-label="More ways to send" title="More ways to send" aria-haspopup="menu" aria-expanded={open} className={clsx(icon, "rounded-r-md border-l border-accent-fg/30 px-0.5 max-md:w-10")}>
          <ChevronDown size={12} />
        </button>
      )}
      {open && now && (
        <div
          role="menu"
          aria-label="Ways to send"
          onKeyDown={(e) => {
            const all = items();
            const at = all.indexOf(document.activeElement as HTMLButtonElement);
            const to = { ArrowDown: at + 1, ArrowUp: at - 1 + all.length, Home: 0, End: all.length - 1 }[e.key];
            if (to !== undefined) all[to % all.length]?.focus();
            else if (e.key === "Escape") {
              setOpen(false);
              more.current?.focus();
            } else return;
            e.preventDefault();
            e.stopPropagation();
          }}
          className="absolute right-0 bottom-full z-30 mb-1 w-64 rounded-lg border border-border bg-elevated p-1 whitespace-normal shadow-xl"
        >
          <button type="button" role="menuitem" tabIndex={-1} onClick={() => choose(false)} className={way}>
            <span className="font-medium">{after}</span>
          </button>
          <button type="button" role="menuitem" tabIndex={-1} disabled={now === "stopping"} onClick={() => choose(true)} className={way}>
            <span className="font-medium">{now === "stopping" ? "Stopping…" : now === "steer" ? "Send now" : "Stop and send now"}</span>
            {now !== "stopping" && <span className="text-muted">{now === "steer" ? STEERS : STOPS}</span>}
          </button>
        </div>
      )}
    </div>
  );
}
