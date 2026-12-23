import { ArrowRightLeft } from "lucide-react";
import type { Item } from "../lib/transcript";
import { accountName, useAccounts } from "../lib/accounts";

/** The account this chat uses; only shown when there is more than one. */
export function ChatAccount({ sessionId, agentId }: { sessionId: string; agentId: string | undefined }) {
  const list = useAccounts((s) => (agentId ? s.lists[agentId] : undefined));
  const id = useAccounts((s) => s.sessions[sessionId]);
  const account = list?.find((a) => a.id === id);
  if (!agentId || !list || list.length < 2 || !account) return null;
  const name = accountName(account, agentId);
  return (
    <span className="mr-1 max-w-40 shrink truncate text-[11px] text-muted" title={`This chat uses ${name}. Change the order in Settings.`}>
      {name}
    </span>
  );
}

/** Marks in the conversation where another account took over, and why. */
export function AccountSwitch({ item }: { item: Extract<Item, { kind: "account" }> }) {
  const why = item.limit
    ? `${item.from ?? "The account before"} reached its ${item.limit} limit${item.resetsAt ? ` (resets ${resetTime(item.resetsAt)})` : ""}. `
    : "";
  return (
    <div className="flex items-center gap-2 py-2 text-[11px] text-faint">
      <span className="h-px flex-1 bg-border" />
      <ArrowRightLeft size={11} />
      <span className="min-w-0">
        {why}
        <span className="text-muted">
          Now using {item.to}
          {item.modelFrom && item.modelTo && `, on ${item.modelTo} instead of ${item.modelFrom}`}
        </span>
      </span>
      <span className="h-px flex-1 bg-border" />
    </div>
  );
}

function resetTime(at: number) {
  const soon = at - Date.now() < 20 * 3600_000;
  return new Date(at).toLocaleString(undefined, { ...(soon ? {} : { weekday: "short" }), hour: "numeric", minute: "2-digit" });
}
