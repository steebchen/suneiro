import { useEffect, useState } from "react";
import clsx from "clsx";
import { RotateCcw } from "lucide-react";
import type { Limit, Limits } from "../lib/api";
import { ago } from "../lib/time";

/** One bar per plan limit, exactly as the provider reported it. */
export function LimitBars({ limits, signedIn }: { limits: Limits; signedIn: boolean }) {
  const now = useNow();
  if (!signedIn) return null;
  if (limits.unavailable) return <Note>This login has no plan limits to show.</Note>;
  if (!limits.checkedAt) return <Note>Limits not read yet.</Note>;
  return (
    <div className="mt-2.5 space-y-2 pl-7">
      {limits.windows.map((l) => (
        <Bar key={l.key} limit={l} now={now} />
      ))}
      <div className="text-[11px] text-faint">
        {limits.paid && <span className="text-warn">Using paid credits beyond the plan. </span>}
        Reported by Claude Code {ago(limits.checkedAt)}
      </div>
    </div>
  );
}

function Bar({ limit: l, now }: { limit: Limit; now: number }) {
  // The window ended after the last report, so its number is out of date.
  const over = l.resetsAt !== null && l.resetsAt <= now;
  const out = l.out && !over;
  const used = over ? null : out ? 100 : l.used;
  const value = over ? "reset" : out ? "out" : used === null ? "not reported" : `${Math.floor(used)}%`;
  return (
    <div className="grid grid-cols-[7.5rem_1fr_5.5rem_3.5rem] items-center gap-3 text-xs">
      <span className="truncate text-muted">{l.label}</span>
      <div
        role="meter"
        aria-label={l.label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={used ?? undefined}
        aria-valuetext={value}
        className={clsx("h-1.5 overflow-hidden rounded-full", used === null ? "border border-dashed border-border" : "bg-hover")}
      >
        {used !== null && <div className={clsx("h-full rounded-full", out ? "bg-del-fg" : used >= 75 ? "bg-warn" : "bg-accent")} style={{ width: `${used}%` }} />}
      </div>
      <span className={clsx("text-right tabular-nums", out ? "text-del-fg" : used === null ? "text-faint" : "text-muted")}>{value}</span>
      {l.resetsAt !== null && !over ? (
        <span className="flex items-center justify-end gap-1 text-faint tabular-nums" title={`Resets ${new Date(l.resetsAt).toLocaleString()}`}>
          <RotateCcw size={10} /> {until(l.resetsAt - now)}
        </span>
      ) : (
        <span />
      )}
    </div>
  );
}

function Note({ children }: { children: React.ReactNode }) {
  return <div className="mt-1.5 pl-7 text-xs text-faint">{children}</div>;
}

/** Time left, rounded up so it never promises an earlier reset. */
export function until(ms: number): string {
  const minutes = Math.ceil(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.ceil(minutes / 60);
  return hours < 72 ? `${hours}h` : `${Math.ceil(hours / 24)}d`;
}

function useNow(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}
