import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { Check, Archive, Brain, Loader2, MoreHorizontal, Pencil, Trash2 } from "lucide-react";
import { api } from "../lib/api";
import { NO_REPOSITORY_HINT } from "../lib/cloud";
import { ROOT_ID } from "../lib/root";
import { neverSent, toast, useStore } from "../lib/store";
import { usePlanStore } from "../lib/plans";
import { askDeleteChat, deleteBlocked, deleteProblem, type DeleteTarget, useDeleteChat } from "../lib/web/deleteChat";
import { isRefusedMemory, memoryProblem } from "../lib/web/rootMemory";
import { useMenu } from "./useMenu";

/** Web: what can be done with a Cloud chat, for mouse, touch and keyboard. */
export function ChatMenu({ workspaceId, title, readOnly = false, buttonClass = "rounded p-2.5 text-muted hover:bg-hover hover:text-fg md:p-1.5", onRename, onArchive, onMemory, alwaysAllow }: { workspaceId: string; title: string; /** The account lost its repository: no renaming, no archiving. Deleting stays possible. */ readOnly?: boolean; buttonClass?: string; onRename?: () => void; onArchive?: () => void; /** Root's chat: the page of what it remembers. */ onMemory?: () => void; /** Root's chat: "Always allow" for its messages to tasks, when the cloud has it. */ alwaysAllow?: { on: boolean; toggle: () => void } }) {
  const blocked = useStore((s) => deleteBlocked(s, workspaceId));
  const reason = useId();
  const kind = workspaceId === ROOT_ID ? "Chat" : "Task";
  const { open, triggerProps, menuProps, close } = useMenu("below");

  const item = "flex w-full items-start gap-2 rounded px-2 py-2.5 text-left text-[13px] outline-none max-md:min-h-11 max-md:py-3 max-md:text-[0.8125rem] md:py-1.5";

  return (
    // Clicks in the portaled list bubble here too, not to the row that holds the menu.
    <div className="shrink-0" onClick={(e) => e.stopPropagation()}>
      <button
        type="button"
        aria-label={`${kind} options: ${title}`}
        title={`${kind} options`}
        {...triggerProps}
        className={buttonClass}
      >
        <MoreHorizontal size={14} />
      </button>
      {open &&
        createPortal(
          <div
            {...menuProps}
            aria-label={`${kind} options: ${title}`}
            className="fixed z-50 w-60 max-w-[calc(100vw-16px)] rounded-md border border-border bg-elevated p-1 text-fg shadow-xl"
          >
            {(
              [
                ["Rename…", Pencil, onRename],
                ["Archive", Archive, onArchive],
                ["Memory", Brain, onMemory],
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
            {alwaysAllow && (
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={alwaysAllow.on}
                tabIndex={-1}
                onClick={() => {
                  close();
                  alwaysAllow.toggle();
                }}
                className={clsx(item, "hover:bg-hover focus:bg-hover")}
              >
                <Check size={13} className={clsx("mt-0.5 shrink-0", alwaysAllow.on ? "text-accent" : "text-transparent")} />
                <span className="min-w-0">
                  Always allow messages to tasks
                  <span className="block text-[11px] text-muted">{alwaysAllow.on ? "On: Root sends them without asking." : "Off: Root asks each time."} Messages can resume paused tasks and use plan time. Text from one task can influence what Root sends to another.</span>
                </span>
              </button>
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
                <span className={blocked ? "text-muted" : "text-del-fg"}>{workspaceId === ROOT_ID ? "Delete Root chat" : "Delete task"}</span>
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
  /** Root's chat: also what it remembers. `left`: the chat is gone, and only that is still to do. */
  const [memory, setMemory] = useState(false);
  const [left, setLeft] = useState(false);
  const blocked = useStore((s) => (left ? null : deleteBlocked(s, workspaceId)));
  // A draft that was never sent exists only in this tab.
  const draft = useStore((s) => neverSent(s, workspaceId));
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
    const { epoch } = usePlanStore.getState();
    setBusy(true);
    setProblem(null);
    // `done`: never a second time. The chat that Root has now is a new one.
    let done = left;
    try {
      if (!done) await (root ? api.deleteRootChat() : api.deleteCloudChat(workspaceId));
      done = true;
      if (root && memory) await api.clearRootMemory();
    } catch (e) {
      // Root is off meanwhile, or this is another account's page: there is nothing left to say.
      if (root && (!useStore.getState().sessions[ROOT_ID] || usePlanStore.getState().epoch !== epoch)) return close();
      const text = done ? `The chat is deleted, but what Root remembers ${isRefusedMemory(e) ? "is" : "may"} still ${isRefusedMemory(e) ? "" : "be "}there. ${memoryProblem(e)}` : deleteProblem(e, root);
      setLeft(done);
      setBusy(false);
      if (open.current) setProblem(text);
      else toast(text);
      return;
    }
    toast(root && memory ? "Chat deleted. Root remembers nothing now." : root ? "Chat deleted." : "Task deleted.", "info");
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
        const buttons = [...box.current!.querySelectorAll<HTMLButtonElement | HTMLInputElement>("button, input")].filter((el) => !el.disabled);
        buttons[(buttons.indexOf(document.activeElement as HTMLButtonElement) + (e.shiftKey ? -1 : 1) + buttons.length) % buttons.length]?.focus();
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
          {left ? "Remove what Root remembers?" : root ? "Delete this Root chat?" : "Delete this task?"}
        </h2>
        <div id={`${id}d`} className="space-y-2 text-muted">
          {!root && <p className="line-clamp-2 break-words text-fg">{title}</p>}
          {left ? null : root ? (
            <p>Its messages and open requests are deleted. Your tasks stay.</p>
          ) : draft ? (
            <p>This task was not started. Its unsent text and images are deleted for good and can't be restored.</p>
          ) : (
            <>
              <p>The task is deleted from Suneiro Cloud for good, with its messages, images and results. It can't be restored.</p>
              <p>Work that wasn't pushed is lost. Branches and pull requests on GitHub stay.</p>
              {hasRoot && <p>Root forgets this task too. It may also forget other things you told it, even decisions about other tasks. What you asked it to remember stays if it saved that right away, in your exact words.</p>}
            </>
          )}
        </div>
        {root && !left && (
          <label className="flex items-center gap-2 py-1">
            <input type="checkbox" checked={memory} disabled={busy} onChange={(e) => setMemory(e.target.checked)} className="size-4 shrink-0 accent-accent" />
            Also remove what Root remembers
          </label>
        )}
        <p role="alert" className={clsx("rounded-md bg-del-bg px-3 py-2 text-del-fg", !text && "hidden")}>
          {text}
        </p>
        <div className="flex flex-wrap justify-end gap-2">
          <button ref={cancel} type="button" onClick={close} className="rounded-md border border-border px-3 py-2.5 hover:bg-hover md:py-1.5">
            {busy || left ? "Close" : "Cancel"}
          </button>
          <button
            type="button"
            aria-disabled={busy || !!blocked}
            onClick={() => void remove()}
            className={clsx("flex items-center gap-1.5 rounded-md border border-del-fg/50 bg-del-bg px-3 py-2.5 font-medium text-del-fg md:py-1.5", busy || blocked ? "cursor-default opacity-60" : "hover:border-del-fg")}
          >
            {busy ? <Loader2 size={13} className="animate-spin" /> : <Trash2 size={13} />}
            {busy ? "Deleting…" : problem ? "Try again" : root ? "Delete Root chat" : "Delete task"}
          </button>
        </div>
      </div>
    </div>
  );
}
