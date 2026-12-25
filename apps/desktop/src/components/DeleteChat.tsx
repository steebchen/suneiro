import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { Archive, Loader2, MoreHorizontal, Pencil, Trash2 } from "lucide-react";
import { api } from "../lib/api";
import { NO_REPOSITORY_HINT } from "../lib/cloud";
import { ROOT_ID } from "../lib/root";
import { toast, useStore } from "../lib/store";
import { askDeleteChat, deleteBlocked, deleteProblem, type DeleteTarget, useDeleteChat } from "../lib/web/deleteChat";
import { useMenu } from "./useMenu";

/** Web: what can be done with a Cloud chat, for mouse, touch and keyboard. */
export function ChatMenu({ workspaceId, title, readOnly = false, onRename, onArchive }: { workspaceId: string; title: string; /** The account lost its repository: no renaming, no archiving. Deleting stays possible. */ readOnly?: boolean; onRename?: () => void; onArchive?: () => void }) {
  const blocked = useStore((s) => deleteBlocked(s, workspaceId));
  const reason = useId();
  const { open, triggerProps, menuProps, close } = useMenu("below");

  const item = "flex w-full items-start gap-2 rounded px-2 py-2.5 text-left text-[13px] outline-none md:py-1.5";

  return (
    // Clicks in the portaled list bubble here too, not to the row that holds the menu.
    <div className="shrink-0" onClick={(e) => e.stopPropagation()}>
      <button
        type="button"
        aria-label={`Chat options: ${title}`}
        title="Chat options"
        {...triggerProps}
        className="rounded p-2.5 text-muted hover:bg-hover hover:text-fg md:p-1.5"
      >
        <MoreHorizontal size={14} />
      </button>
      {open &&
        createPortal(
          <div
            {...menuProps}
            aria-label={`Chat options: ${title}`}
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
                <span className={blocked ? "text-muted" : "text-del-fg"}>{workspaceId === ROOT_ID ? "Delete Root chat" : "Delete chat"}</span>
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
  const root = workspaceId === ROOT_ID;
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const blocked = useStore((s) => deleteBlocked(s, workspaceId));
  // A draft that was never sent exists only in this tab.
  const draft = useStore((s) => (s.sessions[workspaceId] ?? []).some((x) => s.views[x.id]?.cloudConnection?.connected === true && !s.views[x.id].cloudConnection?.taskId && !s.views[x.id].transcript.items.length));
  // As long as the app has Root's entry.
  const hasRoot = useStore((s) => !!s.sessions[ROOT_ID]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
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
    setProblem(null);
    try {
      await (root ? api.deleteRootChat() : api.deleteCloudChat(workspaceId));
    } catch (e) {
      // Root is off meanwhile: there is nothing left to say.
      if (root && !useStore.getState().sessions[ROOT_ID]) return close();
      const text = deleteProblem(e, root);
      setBusy(false);
      if (open.current) setProblem(text);
      else toast(text);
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

  const text = blocked ?? problem;
  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/30 px-4 pb-4 pt-24"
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
          {root ? "Delete this Root chat?" : "Delete this chat?"}
        </h2>
        <div id={`${id}d`} className="space-y-2 text-muted">
          {!root && <p className="line-clamp-2 break-words text-fg">{title}</p>}
          {root ? (
            <p>Its messages and open requests are deleted. Your tasks stay.</p>
          ) : draft ? (
            <p>This chat was not started. Its unsent text and images are deleted for good and can't be restored.</p>
          ) : (
            <>
              <p>The chat is deleted from Suneiro Cloud for good, with its messages, images, results and cloud workspace. It can't be restored.</p>
              <p>Work that wasn't pushed is lost. Branches and pull requests on GitHub stay.</p>
              {hasRoot && <p>Root forgets this chat too. It may also forget other things you told it, even decisions about other chats. What you asked it to remember stays if it saved that right away, in your exact words.</p>}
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
            {busy ? "Deleting…" : problem ? "Try again" : root ? "Delete Root chat" : "Delete chat"}
          </button>
        </div>
      </div>
    </div>
  );
}
