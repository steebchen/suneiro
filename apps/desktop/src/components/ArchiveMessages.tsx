import { useEffect, useId, useRef, useState } from "react";
import { Archive, ArchiveRestore, X } from "lucide-react";
import { archivedMessage, DELETED_FROM_ARCHIVE, firstArchive } from "../lib/archive";
import { actions, useStore } from "../lib/store";

/** Before the very first archiving on this device: what it means for the chat, with the choice to leave it. */
export function FirstArchiveDialog() {
  const ask = useStore((s) => s.archiveAsk)!;
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const go = useRef<HTMLButtonElement>(null);
  const { title, text } = firstArchive(ask.count, ask.days);
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    go.current?.focus();
    return () => {
      if (opener?.isConnected && opener !== document.body) opener.focus();
    };
  }, []);
  const cancel = () => ask.answer(false);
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
          {text.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" onClick={cancel} className="rounded-md border border-border px-3 py-2.5 hover:bg-hover md:py-1.5">
            Cancel
          </button>
          <button ref={go} type="button" onClick={() => ask.answer(true)} className="flex items-center gap-1.5 rounded-md bg-accent px-3 py-2.5 font-medium text-accent-fg md:py-1.5">
            <Archive size={13} /> Archive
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
              {notice.kind === "gone" ? DELETED_FROM_ARCHIVE : archivedMessage(notice.dates, notice.restorable)}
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
