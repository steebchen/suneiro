import { useState } from "react";
import { createPortal } from "react-dom";
import { Check, Loader2, Plus, RotateCw, X } from "lucide-react";
import { api } from "../lib/api";
import { IS_WEB } from "../lib/platform";
import { connectRepository } from "../lib/repositoryConnect";
import { actions, problemText, startFixed, toast, useStore } from "../lib/store";
import { alsoIn } from "../lib/taskRepositories";
import { PrivateTaskDialog } from "./PrivateTaskDialog";
import { useMenu } from "./useMenu";

/** The repositories of a cloud chat in the task's order, the first one included. `unlisted`: not in the account's list now, which says nothing about access. */
export function useTaskRepositories(sessionId: string | undefined, workspaceId: string) {
  const view = useStore((s) => (sessionId ? s.views[sessionId] : undefined));
  const firstId = useStore((s) => s.workspaces.find((w) => w.id === workspaceId)?.repoId);
  const repos = useStore((s) => s.repos);
  const known = useStore((s) => s.cloudRepositories);
  const also = alsoIn(view);
  // Only a refusal says that access is gone. The list of repositories can be older or newer than the task.
  const lost = view?.lostRepositories ?? [];
  const nameOf = (id: string) => repos.find((r) => r.id === id)?.name ?? known.find((r) => r.id === id)?.label ?? null;
  return [
    { id: firstId ?? "", name: repos.find((r) => r.id === firstId)?.name ?? "First repository", branch: undefined as string | undefined, path: undefined as string | undefined, adding: false, problem: undefined as string | undefined, lost: false, unlisted: false },
    ...also.map((r, i) => ({ id: r.repositoryId, name: nameOf(r.repositoryId) ?? r.name ?? lost.find((l) => l.repositoryId === r.repositoryId)?.name ?? `Repository ${i + 2}`, branch: r.branch, path: r.path, adding: !!r.adding, problem: r.problem, lost: lost.some((l) => l.repositoryId === r.repositoryId), unlisted: known.length > 0 && nameOf(r.repositoryId) === null })),
  ];
}

const CHIP = "flex min-w-0 max-w-full items-center gap-1.5 rounded-md border px-2 py-1";

/** Above the text box: the repositories that the task works in. Nothing for a task with one. */
export function TaskRepositoryList({ sessionId, workspaceId }: { sessionId: string; workspaceId: string }) {
  const all = useTaskRepositories(sessionId, workspaceId);
  const fixed = useStore((s) => !!s.views[sessionId]?.cloudTask || startFixed(s.views[sessionId]));
  const canConnect = useStore((s) => s.cloudRepositoryPolicy.connections);
  const repos = useStore((s) => s.repos);
  const [asks, setAsks] = useState<string | null>(null);
  // A private one asks again where to start.
  const again = (id: string) => (repos.find((r) => r.id === id)?.visibility === "private" ? setAsks(id) : void actions.addTaskRepository(sessionId, id));
  if (all.length < 2) return null;
  const lost = all.filter((r) => r.lost);
  const failed = all.filter((r) => r.problem !== undefined);
  return (
    <div data-task-repositories className="mb-2 space-y-1.5 text-xs">
      <ol aria-label="Repositories of this task" className="flex flex-wrap gap-1.5">
        {all.map((r, i) => (
          <li key={r.id} className={`${CHIP} ${r.lost || r.problem !== undefined ? "border-warn text-warn" : "border-border text-muted"}`}>
            <span aria-hidden="true" className="tabular-nums text-faint">{i + 1}</span>
            <span className="truncate text-fg">{r.name}</span>
            {r.branch && <span className="truncate">{r.branch}</span>}
            {r.adding && <span role="status" className="flex items-center gap-1"><Loader2 size={11} className="animate-spin" /> Adding…</span>}
            {r.problem !== undefined && <span>Not added</span>}
            {r.lost ? <span>No access</span> : r.unlisted && r.problem === undefined && <span>Not in your list</span>}
            {r.problem !== undefined && !fixed && (
              <button type="button" aria-label={`Try ${r.name} again`} title={`Try ${r.name} again`} onClick={() => again(r.id)} className="flex items-center justify-center rounded p-0.5 hover:bg-hover hover:text-fg max-md:size-10">
                <RotateCw size={12} />
              </button>
            )}
            {i > 0 && !fixed && (
              <button type="button" aria-label={`Remove ${r.name}`} title={`Remove ${r.name}`} onClick={() => void api.removeTaskRepository(sessionId, r.id).catch((e) => toast(problemText(e)))} className="-mr-1 flex items-center justify-center rounded p-0.5 hover:bg-hover hover:text-fg max-md:size-10">
                <X size={12} />
              </button>
            )}
          </li>
        ))}
      </ol>
      {failed.length > 0 && !fixed && (
        <div role="alert" className="space-y-1 text-warn">
          {failed.map((r) => <p key={r.id}>{r.name} wasn't added. {r.problem}</p>)}
          <p>Nothing can be sent until you try again or remove {failed.length === 1 ? "it" : "them"}.</p>
        </div>
      )}
      {lost.length > 0 && (
        <p role="alert" className="text-warn">
          Suneiro Cloud has no access to {lost.map((r) => r.name).join(" and ")} any more, so this task takes no new messages. Connect it again and send your message again, or start a new task without it.{" "}
          {canConnect && <button type="button" onClick={() => void connectRepository()} className="underline underline-offset-2 max-md:min-h-10">Connect on GitHub</button>}
        </p>
      )}
      {asks && createPortal(<PrivateTaskDialog repoId={asks} addTo={sessionId} onClose={() => setAsks(null)} />, document.body)}
    </div>
  );
}

/** Web, before the first message: one more repository for this task. Nothing where the cloud doesn't offer it, or there is no other one. */
export function AddTaskRepository({ sessionId, workspaceId }: { sessionId: string; workspaceId: string }) {
  const max = useStore((s) => s.cloudMaxRepositories);
  const fixed = useStore((s) => !!s.views[sessionId]?.cloudTask || startFixed(s.views[sessionId]));
  const related = useStore((s) => !!s.sessions[workspaceId]?.find((x) => x.id === sessionId)?.parentSessionId);
  const repos = useStore((s) => s.repos);
  const all = useTaskRepositories(sessionId, workspaceId);
  const { open, close, triggerProps, menuProps } = useMenu("above");
  const [asks, setAsks] = useState<string | null>(null);
  const others = repos.filter((r) => !r.unavailable && r.id !== all[0].id);
  if (!IS_WEB || max < 2 || fixed || related || !others.length) return null;
  const full = all.length >= max;
  const pick = async (repoId: string, isPrivate: boolean) => {
    close();
    // It asks for its start point, as it does for a task of its own.
    if (isPrivate) return setAsks(repoId);
    await actions.addTaskRepository(sessionId, repoId);
  };
  return (
    <div className="min-w-0 text-xs">
      <button type="button" {...triggerProps} aria-label="Add repository" title="Add a repository to this task" className="flex min-h-10 min-w-0 items-center gap-1 rounded px-1.5 py-2 font-medium text-muted hover:bg-hover hover:text-fg md:min-h-0 md:py-1">
        <Plus size={12} />
        <span className="truncate">Repository</span>
      </button>
      {open &&
        createPortal(
          <div {...menuProps} aria-label="Add a repository to this task" className="fixed z-50 max-h-[min(60vh,420px)] w-72 max-w-[calc(100vw-16px)] overflow-y-auto rounded-md border border-border bg-elevated p-1 text-fg shadow-xl">
            <p className="px-2 py-1.5 text-[11px] text-muted">{full ? `A task can have at most ${max} repositories.` : `The task is listed under ${all[0].name}.`}</p>
            {others.map((r) => {
              const at = all.findIndex((x) => x.id === r.id);
              return (
                <button
                  key={r.id}
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={at > 0}
                  tabIndex={-1}
                  disabled={at > 0 || full}
                  onClick={() => void pick(r.id, r.visibility === "private")}
                  className="flex min-h-10 w-full items-center gap-2 rounded px-2 py-2 text-left text-[13px] outline-none hover:bg-hover focus:bg-hover disabled:opacity-50"
                >
                  <span className="w-3 shrink-0">{at > 0 && <Check size={13} />}</span>
                  <span className="min-w-0 flex-1 truncate">{r.name}</span>
                  {r.visibility === "private" && <span className="shrink-0 text-[11px] text-muted">Private</span>}
                </button>
              );
            })}
          </div>,
          document.body,
        )}
      {asks && createPortal(<PrivateTaskDialog repoId={asks} addTo={sessionId} onClose={() => setAsks(null)} />, document.body)}
    </div>
  );
}
