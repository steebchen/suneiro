import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Copy, ExternalLink, LifeBuoy, X } from "lucide-react";
import { useStore } from "../lib/store";
import { DISCORD_URL, lastCloudError, supportDetails, type SupportDetails } from "../lib/web/support";

/** The open task and its latest problem; without one, the last error the cloud answered with. */
export function currentSupport(): SupportDetails {
  const s = useStore.getState();
  const sessionId = s.selectedWorkspace ? s.selectedSession[s.selectedWorkspace] : undefined;
  const view = sessionId ? s.views[sessionId] : undefined;
  const failure = [...(view?.transcript.items ?? [])].reverse().find((it) => it.kind === "error" && it.failure);
  const known = failure?.kind === "error" ? failure.failure : undefined;
  const last = lastCloudError();
  return {
    taskId: known?.taskId ?? view?.cloudConnection?.taskId ?? null,
    code: known?.code ?? last?.code ?? null,
    at: known ? known.at : (last?.at ?? null),
  };
}

export function CopySupportDetails({ details, className }: { details: SupportDetails; className?: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  return (
    <button
      type="button"
      onClick={() =>
        void navigator.clipboard
          .writeText(supportDetails(details))
          .then(() => setState("copied"))
          .catch(() => setState("failed"))
      }
      className={className ?? "flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1.5 hover:bg-hover"}
    >
      {state === "copied" ? <Check size={12} /> : <Copy size={12} />}
      {state === "copied" ? "Copied" : state === "failed" ? "Couldn't copy" : "Copy details"}
    </button>
  );
}

export function SupportDialog({ onClose }: { onClose: () => void }) {
  const [details] = useState(currentSupport);
  const [now] = useState(() => Date.now());
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/30 px-4 pt-24" onMouseDown={onClose}>
      <div role="dialog" aria-modal="true" aria-label="Help and support" className="w-full max-w-[440px] space-y-3 rounded-xl border border-border bg-elevated p-4 text-xs shadow-2xl" onMouseDown={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-2">
          <LifeBuoy size={14} className="text-muted" />
          <span className="flex-1 text-sm font-medium">Help and support</span>
          <button type="button" aria-label="Close" onClick={onClose} className="rounded p-1 text-muted hover:bg-hover hover:text-fg">
            <X size={14} />
          </button>
        </div>
        <p className="text-muted">Ask in our Discord. If something went wrong, paste these details so we can find it:</p>
        <pre data-testid="support-details" className="selectable overflow-x-auto rounded-md border border-border bg-bg px-3 py-2 font-mono text-[11px] leading-relaxed">
          {supportDetails(details, now)}
        </pre>
        <p className="text-muted">They hold no messages, code, repository names, account or sign-in data.</p>
        <div className="flex flex-wrap gap-2">
          <a href={DISCORD_URL} target="_blank" rel="noreferrer" className="flex items-center gap-1.5 rounded-md bg-accent px-2.5 py-1.5 font-medium text-accent-fg">
            <ExternalLink size={12} /> Open Discord
          </a>
          <CopySupportDetails details={{ ...details, at: details.at ?? now }} />
        </div>
      </div>
    </div>
  );
}

/** "Help and support", in the sidebar and on the sign-in screen. */
export function SupportButton({ className }: { className?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className={className ?? "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-muted hover:bg-hover hover:text-fg"}>
        <LifeBuoy size={14} className="shrink-0" /> Help and support
      </button>
      {open && createPortal(<SupportDialog onClose={() => setOpen(false)} />, document.body)}
    </>
  );
}
