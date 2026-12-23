import { useState } from "react";
import { Download, X } from "lucide-react";

export const DESKTOP_DOWNLOAD_URL = "https://github.com/steebchen/suneiro/releases/latest/download/Suneiro.dmg";
export const WEBSITE_DOWNLOAD_URL = "https://suneiro.com/#download";
/** Per-device convenience: remembers that this browser dismissed the banner. */
const DISMISSED_KEY = "suneiro.web.desktopNudgeDismissed";

function dismissed() {
  try {
    return localStorage.getItem(DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

/** Web build: a banner pointing to the desktop app, shown until dismissed on this device. */
export function DesktopNudge() {
  const [hidden, setHidden] = useState(dismissed);
  if (hidden) return null;
  return (
    <div role="note" aria-label="Get the desktop app" className="flex shrink-0 items-center gap-3 border-b border-border bg-panel px-4 py-1.5 text-xs">
      <Download size={13} className="shrink-0 text-accent" />
      <span className="min-w-0 flex-1 truncate text-muted">
        The web app runs cloud tasks only. Get the desktop app for local repositories, worktrees, terminals and your own agent logins.
      </span>
      <a href={DESKTOP_DOWNLOAD_URL} className="shrink-0 rounded-md bg-accent px-2 py-0.5 font-medium text-accent-fg">
        Download<span className="max-md:hidden"> for macOS</span>
      </a>
      <a href={WEBSITE_DOWNLOAD_URL} target="_blank" rel="noreferrer" className="shrink-0 text-muted underline hover:text-fg max-md:hidden">
        Other options
      </a>
      <button
        aria-label="Dismiss"
        title="Dismiss"
        onClick={() => {
          try {
            localStorage.setItem(DISMISSED_KEY, "1");
          } catch {}
          setHidden(true);
        }}
        className="shrink-0 rounded p-1 text-muted hover:bg-hover hover:text-fg"
      >
        <X size={12} />
      </button>
    </div>
  );
}
