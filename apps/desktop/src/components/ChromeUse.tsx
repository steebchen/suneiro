import clsx from "clsx";
import { Globe } from "lucide-react";
import { setChrome, useChrome } from "../lib/chrome";
import { platform } from "../lib/platform";
import { toast, useStore } from "../lib/store";

const failed = (e: unknown) => toast(String(e instanceof Error ? e.message : e));
const plain = "shrink-0 rounded border border-border px-2 py-1 font-medium hover:bg-hover";

/** Opens the question in the chat; turning on is never one click away by accident. */
export function ChromeButton({ sessionId }: { sessionId: string }) {
  const available = useChrome((s) => s.available);
  const on = useChrome((s) => s.status?.sessionId === sessionId);
  const asking = useChrome((s) => s.asking === sessionId);
  if (!available) return null;
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={() => (on ? void setChrome(sessionId, false).catch(failed) : useChrome.setState({ asking: asking ? null : sessionId }))}
      title={on ? "Chrome is on for this chat. Click to turn it off." : "Let this chat use one Chrome tab you share"}
      className={clsx("flex shrink-0 items-center gap-1 rounded px-1.5 py-1 text-xs font-medium", on ? "bg-accent/15 text-accent" : "text-muted hover:bg-hover hover:text-fg")}
    >
      <Globe size={12} />
      Chrome
    </button>
  );
}

/** The consent question, and while Chrome is on: what it's doing and Stop. */
export function ChromeBar({ sessionId }: { sessionId: string }) {
  const status = useChrome((s) => s.status);
  const asking = useChrome((s) => s.asking === sessionId);
  const extensionUrl = useChrome((s) => s.extensionUrl);
  const other = useStore((s) => {
    if (!status || status.sessionId === sessionId) return null;
    return Object.values(s.sessions).flat().find((x) => x.id === status.sessionId)?.title || "another chat";
  });
  const extension = extensionUrl && (
    <button type="button" onClick={() => void platform.openUrl(extensionUrl)} className="text-accent hover:underline">
      Get the extension
    </button>
  );

  if (status?.sessionId === sessionId) {
    const waits = status.phase === "approval";
    return (
      <div role="status" className="flex items-start gap-2 border-b border-border px-3 py-2 text-xs">
        <Globe size={13} className={clsx("mt-0.5 shrink-0", waits ? "text-warn" : status.phase === "shared" ? "text-add-fg" : "text-muted")} />
        <div className="min-w-0 flex-1">
          {waits ? (
            <p className="font-medium text-warn">Waiting for your approval in Chrome</p>
          ) : status.phase === "shared" ? (
            <p className="font-medium [overflow-wrap:anywhere]">Sharing {status.origin}</p>
          ) : (
            <p className="font-medium">Chrome is on. No tab is shared yet.</p>
          )}
          {status.phase === "waiting" && (
            <p className="text-muted">
              {status.notice && <>{status.notice} </>}
              Open the page in Chrome, click the Suneiro extension and choose Share this tab. {extension}
            </p>
          )}
          {!status.ready && <p className="text-muted">The agent gets it with your next message.</p>}
        </div>
        <button type="button" onClick={() => void setChrome(sessionId, false).catch(failed)} className={plain}>
          Stop
        </button>
      </div>
    );
  }
  if (!asking) return null;
  return (
    <div role="group" aria-label="Turn on Chrome" className="space-y-2 border-b border-border px-3 py-2.5 text-xs">
      <p className="text-[13px] font-medium">Let this chat use a Chrome tab?</p>
      <ul className="list-disc space-y-0.5 pl-4 text-muted">
        <li>You pick the tab in Chrome. The agent can read that site’s text and controls there, and they go to the model of this chat.</li>
        <li>You approve every click and every entry in Chrome, one at a time.</li>
        <li>Through Suneiro it can’t see pictures or layout, use other tabs or sites, enter passwords, or upload and download files.</li>
        <li>This limits only Suneiro’s Chrome tools. The agent may have its own browser tool, as Codex does, which can see your other tabs and doesn’t ask here.</li>
        <li>It stays on for this chat until you stop it or quit Suneiro.</li>
      </ul>
      {other && <p className="text-warn">Chrome is on in “{other}”. It stops there.</p>}
      <div className="flex items-center gap-2">
        <button type="button" onClick={() => void setChrome(sessionId, true).catch(failed)} className="rounded bg-accent px-2.5 py-1 font-medium text-accent-fg">
          Turn on Chrome
        </button>
        <button type="button" onClick={() => useChrome.setState({ asking: null })} className={plain}>
          Not now
        </button>
        {extension}
      </div>
    </div>
  );
}
