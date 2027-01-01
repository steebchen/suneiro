import { useState } from "react";
import clsx from "clsx";
import type { ReadOnly } from "../lib/cloud";
import { CloudChangesPanel } from "./CloudChangesPanel";
import { useTaskRepositories } from "./TaskRepositories";

/** The changes of a cloud task, one repository at a time: every action is about the one that is shown. */
export function CloudRepositoryChanges({ workspaceId, sessionId, readOnly }: { workspaceId: string; sessionId?: string; readOnly?: ReadOnly | null }) {
  const all = useTaskRepositories(sessionId, workspaceId);
  const [picked, setPicked] = useState("");
  if (all.length < 2) return <CloudChangesPanel workspaceId={workspaceId} sessionId={sessionId} readOnly={readOnly} />;
  const at = Math.max(0, all.findIndex((r) => r.id === picked));
  const shown = all[at];
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div role="group" aria-label="Repository" className="flex shrink-0 gap-1 overflow-x-auto border-b border-border px-2 py-1 text-xs">
        {all.map((r, i) => (
          <button key={r.id} type="button" aria-pressed={i === at} onClick={() => setPicked(r.id)} className={clsx("max-w-full shrink-0 truncate rounded px-2 py-1 max-md:min-h-10", i === at ? "bg-hover font-medium text-fg" : "text-muted hover:text-fg")}>
            {r.name}
          </button>
        ))}
      </div>
      <div className="min-h-0 flex-1">
        <CloudChangesPanel key={shown.id} workspaceId={workspaceId} sessionId={sessionId} readOnly={readOnly} repository={{ id: at ? shown.id : undefined, name: shown.name }} />
      </div>
    </div>
  );
}
