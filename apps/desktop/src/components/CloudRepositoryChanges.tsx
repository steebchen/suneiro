import { useState } from "react";
import clsx from "clsx";
import { Loader2, TriangleAlert } from "lucide-react";
import type { ReadOnly } from "../lib/cloud";
import { fileActionKey, useFileActions } from "../lib/fileActions";
import { CloudChangesPanel } from "./CloudChangesPanel";
import { useTaskRepositories } from "./TaskRepositories";

/** The changes of a cloud task, one repository at a time: every action is about the one that is shown. */
export function CloudRepositoryChanges({ workspaceId, sessionId, readOnly }: { workspaceId: string; sessionId?: string; readOnly?: ReadOnly | null }) {
  const all = useTaskRepositories(sessionId, workspaceId);
  const [picked, setPicked] = useState("");
  const fileActions = useFileActions((s) => s.actions);
  if (all.length < 2) return <CloudChangesPanel workspaceId={workspaceId} sessionId={sessionId} readOnly={readOnly} />;
  const at = Math.max(0, all.findIndex((r) => r.id === picked));
  const shown = all[at];
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div role="group" aria-label="Repository" className="flex shrink-0 gap-1 overflow-x-auto border-b border-border px-2 py-1 text-xs">
        {all.map((r, i) => {
          const action = fileActions[fileActionKey(workspaceId, i ? r.id : undefined)];
          return (
          <button key={r.id} type="button" aria-pressed={i === at} onClick={() => setPicked(r.id)} className={clsx("flex max-w-full shrink-0 items-center gap-1 rounded px-2 py-1 max-md:min-h-10", i === at ? "bg-hover font-medium text-fg" : "text-muted hover:text-fg")}>
            <span className="truncate">{r.name}</span>
            {action?.pending && <Loader2 size={11} aria-label="An action is on its way" className="shrink-0 animate-spin" />}
            {action?.problem && <TriangleAlert size={11} aria-label="The last action wasn't confirmed" className="shrink-0 text-warn" />}
          </button>
          );
        })}
      </div>
      <div className="min-h-0 flex-1">
        <CloudChangesPanel key={shown.id} workspaceId={workspaceId} sessionId={sessionId} readOnly={readOnly} repository={{ id: at ? shown.id : undefined, name: shown.name }} />
      </div>
    </div>
  );
}
