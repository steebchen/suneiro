import { useEffect, useState } from "react";
import { ArrowUpRight, Check, Circle, CircleCheck, CircleDashed, CircleDot, Plus, X } from "lucide-react";
import { actions, toast, useStore, workspaceActivity, idAfterReload } from "../lib/store";
import { ROOT_ID } from "../lib/root";
import { boardKey, laneFor, readBoard, stages, visibleTasks, type BoardTask, type Stage } from "../lib/web/taskBoard";
import { useWaiting } from "../lib/web/waiting";
import { useShallow } from "zustand/react/shallow";

const icons = [CircleDashed, Circle, CircleDot, CircleCheck];
const colors = ["text-muted", "text-sky-500", "text-accent", "text-emerald-500"];
const field = "min-h-10 min-w-0 rounded-lg border border-border bg-bg px-2.5 text-sm focus:border-accent";

export function TaskBoard() {
  const key = useStore((s) => boardKey(s.cloudAccount));
  const root = useStore((s) => !!s.sessions[ROOT_ID]?.length);
  return key && root ? <Board key={key} storageKey={key} /> : null;
}

function load(key: string) {
  try { return readBoard(key); } catch { return null; }
}

function Board({ storageKey }: { storageKey: string }) {
  const repos = useStore((s) => s.repos).filter((r) => !r.unavailable);
  const ids = useStore(useShallow((s) => Object.fromEntries(s.workspaces.map((w) => [w.id, idAfterReload(s, s.sessions[w.id]?.[0]?.id ?? w.id, w.id)]))));
  const lanes = useStore((s) => s.workspaces).filter((w) => !w.schedule && w.status !== "archived");
  const stable = (id: string) => ids[id] ?? id;
  const waiting = useWaiting((s) => s.questions);
  const rootWaiting = useStore((s) => s.rootAsks || workspaceActivity(s, ROOT_ID) === "needs-input");
  const [rows, setRows] = useState(() => load(storageKey));
  const [draft, setDraft] = useState<BoardTask | null>(null);
  const [filter, setFilter] = useState<Stage | null>(null);
  const tasks = visibleTasks(rows ?? [], repos);
  const shown = tasks.filter((t) => !filter || t.stage === filter);
  useEffect(() => {
    const refresh = (e: StorageEvent) => { if (!e.key || e.key === storageKey) setRows(load(storageKey)); };
    window.addEventListener("storage", refresh);
    setRows(load(storageKey));
    return () => window.removeEventListener("storage", refresh);
  }, [storageKey, ids]);

  function save(task: BoardTask, remove = false) {
    if ((!remove && !task.title.trim()) || boardKey(useStore.getState().cloudAccount) !== storageKey) return;
    if (!visibleTasks([task], repos).length) return toast("This project is no longer available.");
    try {
      const current = readBoard(storageKey);
      const item = { ...task, title: task.title.trim(), lane: stable(task.lane) };
      const existing = current.some((r) => r.id === item.id);
      const next = remove ? current.filter((r) => r.id !== item.id)
        : existing ? current.map((r) => r.id === item.id ? item : r) : [item, ...current];
      localStorage.setItem(storageKey, JSON.stringify(next));
      setRows(next);
      setDraft(null);
      if (!existing) setFilter(null);
    } catch { toast("Couldn’t save this plan item in this browser."); }
  }

  return <section aria-label="Plan items" className="mb-7 space-y-3">
    <div className="flex items-center justify-between gap-2">
      <div><h2 className="text-lg font-semibold tracking-tight">Your plan</h2><p className="text-xs text-muted">Saved in this browser</p></div>
      <button className="flex min-h-10 items-center gap-1.5 rounded-lg bg-accent px-3 text-sm font-medium text-accent-fg disabled:opacity-50" disabled={!rows || !!draft} onClick={() => setDraft({id: crypto.randomUUID(), title: "", project: "", lane: "", stage: "Draft"})}><Plus size={15}/> Add plan item</button>
    </div>
    <button onClick={actions.openRoot} className={"flex min-h-11 w-full items-center gap-2 rounded-lg border px-3 text-left text-sm " + (rootWaiting || waiting.length ? "border-orange-500/60 bg-orange-500/10" : "border-border bg-elevated")}>
      <span className="font-medium">Root</span>
      {(rootWaiting || waiting.length > 0) && <span className="flex items-center gap-2 text-xs"><span className="size-2 rounded-full bg-orange-500"/>{rootWaiting ? "Needs your answer" : "Review task questions"}</span>}
      <ArrowUpRight className="ml-auto" size={15}/>
    </button>
    {!rows ? <p role="alert">Couldn’t read this browser’s plan items.</p> : <>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {stages.map((stage, i) => {
          const Icon = icons[i];
          return <button key={stage} aria-pressed={filter === stage} onClick={() => setFilter(filter === stage ? null : stage)} className="flex min-h-12 items-center gap-2 rounded-xl border border-border bg-elevated px-3 text-xs hover:bg-hover aria-pressed:border-accent">
            <Icon size={15} className={colors[i]}/>{stage}<strong className="ml-auto text-base tabular-nums">{tasks.filter((t) => t.stage === stage).length}</strong>
          </button>;
        })}
      </div>
      {draft && <form className="grid min-w-0 gap-2 rounded-xl border border-border bg-elevated p-3 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); save(draft); }}>
        <input autoFocus required aria-label="Plan item title" placeholder="What needs doing?" className={field + " sm:col-span-2"} maxLength={180} value={draft.title} onChange={(e) => setDraft({...draft,title:e.target.value})}/>
        <select aria-label="Project" className={field} value={draft.project} onChange={(e) => setDraft({...draft,project:e.target.value,lane:""})}>
          <option value="">Root</option>{repos.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
        </select>
        <select aria-label="Linked task" className={field} disabled={!draft.project} value={draft.lane} onChange={(e) => setDraft({...draft,lane:e.target.value})}>
          <option value="">{draft.project ? "No linked task" : "Root"}</option>{lanes.filter((w) => w.repoId === draft.project).map((w) => <option key={w.id} value={stable(w.id)}>{w.title || w.name}</option>)}
        </select>
        <select aria-label="Plan item status" className={field} value={draft.stage} onChange={(e) => setDraft({...draft,stage:e.target.value as Stage})}>{stages.map((s) => <option key={s}>{s}</option>)}</select>
        <div className="flex flex-wrap justify-end gap-2">
          {rows.some((r) => r.id === draft.id) && <button type="button" className="mr-auto min-h-10 px-2 text-xs text-muted hover:text-fg" onClick={() => save(draft, true)}>Remove plan item</button>}
          <button type="button" className="flex min-h-10 items-center gap-1 px-2 text-xs" onClick={() => setDraft(null)}><X size={14}/>Cancel</button><button disabled={!draft.title.trim()} className="flex min-h-10 items-center gap-1 rounded-lg bg-accent px-3 text-sm text-accent-fg disabled:opacity-50"><Check size={14}/>Save plan item</button></div>
      </form>}
      {shown.length > 0 ? <div className="divide-y divide-border rounded-xl border border-border bg-elevated">
        {shown.map((task) => {
          const lane = laneFor(task, lanes, stable);
          const needs = lane && waiting.some((q) => q.workspaceId === lane.id);
          const project = repos.find((r) => r.id === task.project);
          return <div key={task.id} className="flex flex-wrap items-center gap-x-3 px-3 py-2">
            <button disabled={!!draft} className="min-h-10 min-w-0 flex-1 basis-36 truncate text-left text-sm font-medium hover:underline" onClick={() => setDraft(task)}>{task.title}</button>
            <select disabled={!!draft} className="min-h-10 max-w-full bg-elevated text-xs" aria-label={"Status of " + task.title} value={task.stage} onChange={(e) => save({...task,stage:e.target.value as Stage})}>{stages.map((s) => <option key={s}>{s}</option>)}</select>
            <button className={"flex min-h-9 w-full min-w-0 items-center gap-1 text-left text-xs text-muted enabled:hover:text-accent " + (needs ? "font-medium text-fg" : "")} disabled={!!project && !lane} onClick={() => lane ? actions.selectWorkspace(lane.id) : actions.openRoot()}>
              {(!project || lane) && <ArrowUpRight size={13}/>}<span className="truncate">{project ? project.name : "Root"}{lane ? " / " + (lane.title || lane.name) : task.lane ? " / Task unavailable" : ""}</span>{needs && <span className="ml-auto flex shrink-0 items-center gap-1 text-[11px] text-fg"><span className="size-2 rounded-full bg-orange-500"/>Needs your answer</span>}
            </button>
          </div>;
        })}
      </div> : filter && <p className="text-xs text-muted">No plan items in this stage.</p>}
    </>}
    <h2 className="pt-3 font-semibold">Project tasks</h2>
  </section>;
}
