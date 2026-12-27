import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Archive, ArchiveRestore, Trash2, X } from "lucide-react";
import { archivedHereMessage, archivedMessage, DELETED_FROM_ARCHIVE, firstArchive, firstArchiveHere, removingRepository } from "../lib/archive";
import { actions, useStore } from "../lib/store";

/** Before the first archiving on this device: what it means for the chat or workspace, with the choice to leave it. */
export function FirstArchiveDialog() {
  const ask = useStore((s) => s.archiveAsk)!;
  const parts = [ask.here ? firstArchiveHere(ask.here) : null, ask.cloud ? firstArchive(ask.cloud, ask.days) : null].filter((part) => part !== null);
  return (
    <AskDialog title={parts.length > 1 ? "Archive these?" : parts[0].title} onAnswer={ask.answer} go={<><Archive size={13} /> Archive</>}>
      {parts.map((part) => (
        <section key={part.title} className="space-y-2">
          {parts.length > 1 && <h3 className="font-medium text-fg">{part === parts[0] ? "On this Mac" : "In Suneiro Cloud"}</h3>}
          {part.text.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </section>
      ))}
    </AskDialog>
  );
}

/** Before a repository is removed: which folders stay on this Mac that no list names any more then. */
export function RemoveRepositoryDialog() {
  const ask = useStore((s) => s.removeAsk)!;
  const { title, text } = removingRepository(ask.name, ask.folders.length);
  return (
    <AskDialog title={title} onAnswer={ask.answer} go={<><Trash2 size={13} /> Remove repository</>}>
      {text.map((line) => (
        <p key={line}>{line}</p>
      ))}
      <ul className="selectable max-h-48 space-y-1 overflow-y-auto rounded-md border border-border bg-bg p-2 font-mono text-xs break-all">
        {ask.folders.map((folder) => (
          <li key={folder}>{folder}</li>
        ))}
      </ul>
    </AskDialog>
  );
}

function AskDialog({ title, children, go: goLabel, onAnswer }: { title: string; children: ReactNode; go: ReactNode; onAnswer: (go: boolean) => void }) {
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const go = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    go.current?.focus();
    return () => {
      if (opener?.isConnected && opener !== document.body) opener.focus();
    };
  }, []);
  const cancel = () => onAnswer(false);
  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/30 px-4 pb-4 pt-24"
      onMouseDown={cancel}
      onKeyDown={(e) => {
        // The app's own shortcuts wait until this is answered.
        e.stopPropagation();
        if (e.key === "Escape") cancel();
        if (e.key !== "Tab") return;
        e.preventDefault();
        const buttons = [...box.current!.querySelectorAll("button")];
        buttons[(buttons.indexOf(document.activeElement as HTMLButtonElement) + (e.shiftKey ? -1 : 1) + buttons.length) % buttons.length]?.focus();
      }}
    >
      <div
        ref={box}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={`${id}t`}
        aria-describedby={`${id}d`}
        className="w-full max-w-[440px] space-y-3 rounded-xl border border-border bg-elevated p-4 text-[13px] shadow-2xl"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <h2 id={`${id}t`} className="text-sm font-medium">
          {title}
        </h2>
        <div id={`${id}d`} className="space-y-2 text-muted">
          {children}
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" onClick={cancel} className="rounded-md border border-border px-3 py-2.5 hover:bg-hover md:py-1.5">
            Cancel
          </button>
          <button ref={go} type="button" onClick={() => onAnswer(true)} className="flex items-center gap-1.5 rounded-md bg-accent px-3 py-2.5 font-medium text-accent-fg md:py-1.5">
            {goLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

const SHOWN_MS = 12_000;
const button = "flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1.5 text-xs hover:bg-hover max-md:min-h-11";

/** After archiving: what happened, until when it can be undone for sure, and "Undo". Or that the open chat was deleted from the archive. */
export function ArchiveMessage() {
  const notice = useStore((s) => s.archiveNotice);
  const [held, setHeld] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  // It goes by itself, but never while somebody reads it or is about to click. A deletion stays until it was read.
  useEffect(() => {
    if (notice?.kind !== "archived" || held) return;
    const timer = setTimeout(() => useStore.setState({ archiveNotice: null }), SHOWN_MS);
    return () => clearTimeout(timer);
  }, [notice, held]);
  useEffect(() => setHeld(false), [notice === null]);
  const close = () => useStore.setState({ archiveNotice: null });
  return (
    // The region is always there, so that a screen reader says what comes into it.
    <div role="status">
      {notice && (
        <div
          ref={box}
          data-archive-message
          onMouseEnter={() => setHeld(true)}
          onMouseLeave={() => setHeld(!!box.current?.contains(document.activeElement))}
          onFocus={() => setHeld(true)}
          onBlur={(e) => setHeld(e.currentTarget.contains(e.relatedTarget as Node | null))}
          // Above the composer, whose buttons it would cover.
          className="max-w-md space-y-2 rounded-lg border border-border bg-elevated px-3 py-2.5 text-[13px] text-fg shadow-lg md:mb-28"
        >
          <div className="flex items-start gap-2">
            <p className="selectable min-w-0 flex-1">
              {notice.kind === "gone"
                ? DELETED_FROM_ARCHIVE
                : [notice.dates.length ? archivedMessage(notice.dates, notice.restorable) : "", notice.here.length ? archivedHereMessage(notice.here) : ""].filter(Boolean).join(" ")}
              {notice.kind === "archived" && notice.failed > 0 && ` ${notice.failed === 1 ? "One" : notice.failed} couldn't be archived.`}
            </p>
            <button type="button" aria-label="Close message" onClick={close} className="-mt-0.5 -mr-1 shrink-0 rounded p-1 text-muted hover:bg-hover hover:text-fg max-md:p-3">
              <X size={14} />
            </button>
          </div>
          {notice.kind === "archived" && (
            <div className="flex flex-wrap gap-2">
              {notice.restorable && (
                <button type="button" onClick={() => void actions.undoArchive()} className={button}>
                  <ArchiveRestore size={12} /> Undo
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  close();
                  actions.openHome("archived");
                }}
                className={button}
              >
                Open archive
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
