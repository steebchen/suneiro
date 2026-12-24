import { Bell } from "lucide-react";
import { declineNotifications, permission, turnOnNotifications, useOffer } from "../lib/web/notifications";

const button = "shrink-0 rounded-md px-2 py-1 font-medium max-md:min-h-10";

/** Web, after the first Send in this browser, until the user chooses. */
export function NotifyOffer() {
  const offer = useOffer((s) => s.offer);
  if (offer !== "open" || permission() !== "default") return null;
  return (
    <div className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
      <Bell size={12} aria-hidden className="shrink-0" />
      <span className="min-w-0 flex-1">Get a notification when the agent needs you?</span>
      <button type="button" onClick={() => void turnOnNotifications()} className={`${button} bg-accent text-accent-fg`}>
        Turn on
      </button>
      <button type="button" onClick={declineNotifications} className={`${button} hover:bg-hover hover:text-fg`}>
        Not now
      </button>
    </div>
  );
}

/** Web, in Settings: the only place that says that the browser blocks them. */
export function NotificationSetting() {
  // Drawn again after the choice.
  useOffer();
  const now = permission();
  if (now === "denied") return <p className="text-xs text-muted">Notifications are blocked in this browser. To get one when the agent needs you, allow them for this site in the browser's settings.</p>;
  if (now === "granted") return <p className="text-xs text-muted">On in this browser: you get one when the agent needs you and Suneiro isn't in front.</p>;
  if (now === "unsupported") return <p className="text-xs text-muted">This browser can't show notifications from Suneiro. While a question waits, the tab's title says so.</p>;
  return (
    <div className="flex items-center gap-2 text-xs text-muted">
      <span className="min-w-0 flex-1">Get a notification when the agent needs you.</span>
      <button type="button" onClick={() => void turnOnNotifications()} className={`${button} bg-accent text-accent-fg`}>
        Turn on
      </button>
    </div>
  );
}
