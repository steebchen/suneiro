import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { Archive, Loader2, MoreHorizontal, Pencil, Trash2 } from "lucide-react";
import { api } from "../lib/api";
import { NO_REPOSITORY_HINT } from "../lib/cloud";
import { chatRepositoryLost, toast, useStore } from "../lib/store";
import { askDeleteChat, deleteBlocked, deleteProblem, type DeleteTarget, useDeleteChat } from "../lib/web/deleteChat";

/** Web: what can be done with a Cloud chat, for mouse, touch and keyboard. */
export function ChatMenu({ workspaceId, title, readOnly = false, onRename, onArchive }: { workspaceId: string; title: string; /** The account lost its repository: only deleting is left. */ readOnly?: boolean; onRename?: () => void; onArchive?: () => void }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; right: number }>();
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const blocked = useStore((s) => deleteBlocked(s, workspaceId));
  const reason = useId();

  useLayoutEffect(() => {
    if (!open || !trigger.current || !list.current) return;
    const r = trigger.current.getBoundingClientRect();
    const height = list.current.offsetHeight;
    setPos({ top: Math.max(8, Math.min(r.bottom + 4, window.innerHeight - height - 8)), right: Math.max(8, window.innerWidth - r.right) });
    list.current.querySelector<HTMLElement>("[role=menuitem]")?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      if (!trigger.current?.contains(e.target as Node) && !list.current?.contains(e.target as Node)) setOpen(false);
    };
    const close = () => setOpen(false);
    window.addEventListener("mousedown", outside);
    window.addEventListener("scroll", outside, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("mousedown", outside);
      window.removeEventListener("scroll", outside, true);
      window.removeEventListener("resize", close);
    };
  }, [open]);

  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    const items = [...(list.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])];
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: items.length - 1 }[e.key];
    if (next !== undefined) items[(next + items.length) % items.length]?.focus();
    else if (e.key === "Escape" || e.key === "Tab") close();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  const item = "flex w-full items-start gap-2 rounded px-2 py-2.5 text-left text-[13px] outline-none md:py-1.5";

  return (
    // Clicks in the portaled list bubble here too, not to the row that holds the menu.
    <div className="shrink-0" onClick={(e) => e.stopPropagation()}>
      <button
        ref={trigger}
        type="button"
        aria-label={`Chat options: ${title}`}
        title="Chat options"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="rounded p-2.5 text-muted hover:bg-hover hover:text-fg md:p-1.5"
      >
        <MoreHorizontal size={14} />
      </button>
      {open &&
        createPortal(
          <div
            ref={list}
            role="menu"
            aria-label={`Chat options: ${title}`}
            onKeyDown={onKeyDown}
            style={pos ?? { top: 0, right: 0 }}
            className="fixed z-50 w-60 max-w-[calc(100vw-16px)] rounded-md border border-border bg-elevated p-1 text-fg shadow-xl"
          >
            {(
              [
                ["Rename…", Pencil, onRename],
                ["Archive", Archive, onArchive],
              ] as const
            ).map(
              ([label, Icon, run], i) =>
                run && (
                  <button
                    key={label}
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    aria-disabled={readOnly}
                    aria-describedby={readOnly ? `${reason}${i}` : undefined}
                    onClick={() => {
                      if (readOnly) return;
                      close();
                      run();
                    }}
                    className={clsx(item, "focus:bg-hover", readOnly ? "cursor-default text-muted" : "hover:bg-hover")}
                  >
                    <Icon size={13} className={clsx("mt-0.5 shrink-0", readOnly ? "text-faint" : "text-muted")} />
                    <span className="min-w-0">
                      {label}
                      {readOnly && (
                        <span id={`${reason}${i}`} className="block text-[11px]">
                          {NO_REPOSITORY_HINT}
                        </span>
                      )}
                    </span>
                  </button>
                ),
            )}
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              aria-disabled={!!blocked}
              aria-describedby={blocked ? reason : undefined}
              onClick={() => {
                if (blocked) return;
                close();
                askDeleteChat(workspaceId, title);
              }}
              className={clsx(item, "focus:bg-hover", blocked ? "cursor-default" : "hover:bg-hover")}
            >
              <Trash2 size={13} className={clsx("mt-0.5 shrink-0", blocked ? "text-faint" : "text-del-fg")} />
              <span className="min-w-0">
                <span className={blocked ? "text-muted" : "text-del-fg"}>Delete chat</span>
                {blocked && (
                  <span id={reason} className="block text-[11px] text-muted">
                    {blocked}
                  </span>
                )}
              </span>
            </button>
          </div>,
          document.body,
        )}
    </div>
  );
}

/** Asks before a Cloud chat is deleted, and stays open with the reason when it was not. */
export function DeleteChatDialog({ target }: { target: DeleteTarget }) {
  const { workspaceId, title } = target;
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const blocked = useStore((s) => deleteBlocked(s, workspaceId));
  const lost = useStore((s) => chatRepositoryLost(s, workspaceId));
  // A draft that was never sent exists only in this tab.
  const draft = useStore((s) => (s.sessions[workspaceId] ?? []).some((x) => s.views[x.id]?.cloudConnection?.connected === true && !s.views[x.id].cloudConnection?.taskId && !s.views[x.id].transcript.items.length));
  const [busy, setBusy] = useState(false);
  // The error, not its text: a refusal can also bring the news that the repository is lost.
  const [failed, setFailed] = useState<{ error: unknown } | null>(null);
  const open = useRef(true);

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    open.current = true;
    cancel.current?.focus();
    return () => {
      open.current = false;
      if (opener?.isConnected && opener !== document.body) opener.focus();
    };
  }, []);

  const close = () => useDeleteChat.setState({ target: null });
  const remove = async () => {
    if (busy || blocked) return;
    setBusy(true);
    setFailed(null);
    try {
      await api.deleteCloudChat(workspaceId);
    } catch (error) {
      setBusy(false);
      if (open.current) setFailed({ error });
      else toast(deleteProblem(error, chatRepositoryLost(useStore.getState(), workspaceId)));
      return;
    }
    toast("Chat deleted.", "info");
    close();
    // The chat's own button is gone or about to go.
    setTimeout(() => {
      const main = document.querySelector("main");
      main?.setAttribute("tabindex", "-1");
      main?.focus();
    });
  };

  const text = blocked ?? (failed && deleteProblem(failed.error, lost));
  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/30 px-4 pt-24"
      onMouseDown={close}
      onKeyDown={(e) => {
        // The app's own shortcuts wait until this is answered.
        e.stopPropagation();
        if (e.key === "Escape") close();
        if (e.key !== "Tab") return;
        e.preventDefault();
        const buttons = [...box.current!.querySelectorAll<HTMLElement>("button")];
        buttons[(buttons.indexOf(document.activeElement as HTMLElement) + (e.shiftKey ? -1 : 1) + buttons.length) % buttons.length]?.focus();
      }}
    >
      <div
        ref={box}
        tabIndex={-1}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={`${id}t`}
        aria-describedby={`${id}d`}
        className="w-full max-w-[440px] space-y-3 rounded-xl border border-border bg-elevated p-4 text-[13px] shadow-2xl outline-none"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <h2 id={`${id}t`} className="text-sm font-medium">
          Delete this chat?
        </h2>
        <div id={`${id}d`} className="space-y-2 text-muted">
          <p className="line-clamp-2 break-words text-fg">{title}</p>
          {draft ? (
            <p>This chat was not started. Its unsent text and images are deleted for good and can't be restored.</p>
          ) : (
            <>
              <p>The chat is deleted from Suneiro Cloud for good, with its messages, images, results and cloud workspace. It can't be restored.</p>
              <p>Work that wasn't pushed is lost. Branches and pull requests on GitHub stay.</p>
            </>
          )}
        </div>
        <p role="alert" className={clsx("rounded-md bg-del-bg px-3 py-2 text-del-fg", !text && "hidden")}>
          {text}
        </p>
        <div className="flex flex-wrap justify-end gap-2">
          <button ref={cancel} type="button" onClick={close} className="rounded-md border border-border px-3 py-2.5 hover:bg-hover md:py-1.5">
            {busy ? "Close" : "Cancel"}
          </button>
          <button
            type="button"
            aria-disabled={busy || !!blocked}
            onClick={() => void remove()}
            className={clsx("flex items-center gap-1.5 rounded-md border border-del-fg/50 bg-del-bg px-3 py-2.5 font-medium text-del-fg md:py-1.5", busy || blocked ? "cursor-default opacity-60" : "hover:border-del-fg")}
          >
            {busy ? <Loader2 size={13} className="animate-spin" /> : <Trash2 size={13} />}
            {busy ? "Deleting…" : failed ? "Try again" : "Delete chat"}
          </button>
        </div>
      </div>
    </div>
  );
}
