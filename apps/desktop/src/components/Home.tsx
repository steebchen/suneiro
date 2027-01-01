import { useCallback, useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import { Archive, ArchiveRestore, ChevronRight, Clock, GitBranch, GitPullRequest, Loader2, Search } from "lucide-react";
import { prAppearance } from "../lib/pr";
import { api, type KeptInArchive, type Workspace } from "../lib/api";
import { actions, canRename, type HomeFilter, repositoryLost, scheduledIds, useStore, workspaceActivity } from "../lib/store";
import { useScheduledShown } from "../lib/schedule";
import { ago } from "../lib/time";
import { useNow } from "../lib/useNow";
import { ConductorHint } from "./ConductorImport";
import { LocationTag } from "./LocationTag";
import { IS_WEB } from "../lib/platform";
import { byActivity, isCloudWorkspace } from "../lib/cloud";
import { useDeleteChat } from "../lib/web/deleteChat";
import { ARCHIVE_RULE, ARCHIVE_RULE_HERE, byDeletion, deletionLabel, diskSpace, goesSoon, keptLabel, SOON_DAYS, shownDeletion } from "../lib/archive";
import { ChatMenu } from "./DeleteChat";
import { RenameInput } from "./RenameInput";
import { SCHEDULED_CLOCK, scheduledLine } from "./Sidebar";
import { TaskBoard } from "./TaskBoard";

/** Every workspace, including archived ones, with archive / restore. */
export function Home() {
  const repos = useStore((s) => s.repos);
  const active = useStore((s) => s.workspaces);
  const [all, setAll] = useState<Workspace[] | null>(null);
  const [kept, setKept] = useState<Record<string, KeptInArchive>>({});
  const filter = useStore((s) => s.homeFilter);
  const setFilter = (homeFilter: HomeFilter) => useStore.setState({ homeFilter });
  const days = useStore((s) => s.archiveDays);
  const now = useNow(60_000);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const prs = useStore((s) => s.prs);
  const ids = useStore(scheduledIds);
  const apart = useMemo(() => new Set(ids ? ids.split(" ") : []), [ids]);
  const working = useStore((s) => (ids ? ids.split(" ").filter((id) => workspaceActivity(s, id) === "running").length : 0));
  const { shown, toggle } = useScheduledShown();
  const done = active.filter((w) => w.status !== "archived" && !apart.has(w.id) && prs[w.id] && prs[w.id]!.state !== "OPEN");

  const refresh = useCallback(() => {
    api
      .listAllWorkspaces()
      .then(setAll)
      .catch(() => setAll([]));
    if (!IS_WEB)
      api
        .keptInArchive()
        .then((list) => setKept(Object.fromEntries(list.map((k) => [k.workspaceId, k]))))
        .catch(() => setKept({}));
  }, []);

  // An archived chat is not among the active ones: read the list again once its deletion was answered.
  const deleting = useDeleteChat((s) => s.target);
  // And once something came into the archive, went out of it or was deleted from it, here or elsewhere.
  const archive = useStore((s) => s.archiveChanged);
  // Live statuses and titles for active workspaces come from the store.
  useEffect(refresh, [refresh, active.length, deleting, archive]);
  const merged = useMemo(() => {
    const live = new Map(active.map((w) => [w.id, w]));
    const list = (all ?? []).map((w) => live.get(w.id) ?? w);
    return IS_WEB ? list.sort(byActivity) : list;
  }, [all, active]);

  const counts = {
    active: merged.filter((w) => w.status !== "archived" && !apart.has(w.id)).length,
    archived: merged.filter((w) => w.status === "archived").length,
  };

  const q = query.trim().toLowerCase();
  const visible = merged.filter(
    (w) =>
      // A search finds them all.
      (!!q || !apart.has(w.id)) &&
      (filter === "all" || (filter === "archived") === (w.status === "archived")) &&
      (!q || [w.title, w.name, w.branch].some((f) => f.toLowerCase().includes(q))),
  );

  const scheduled = q || filter === "archived" ? [] : merged.filter((w) => apart.has(w.id)).sort((a, b) => b.createdAt - a.createdAt);

  const deletion = (w: Workspace) => shownDeletion(w, days);
  // In the archive those that go first come first: the next days in a part of their own, over all repositories.
  const inArchive = filter === "archived";
  const soon = inArchive ? visible.filter((w) => deletion(w) !== null && goesSoon(deletion(w)!, now)).sort(byDeletion) : [];
  const rest = inArchive ? visible.filter((w) => !soon.includes(w)).sort(byDeletion) : visible;

  const run = async (id: string, fn: () => Promise<unknown>) => {
    setBusy(id);
    await fn();
    setBusy(null);
    refresh();
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className={clsx("flex h-13 shrink-0 items-center gap-3 border-b border-border px-5", IS_WEB && "max-md:h-auto max-md:flex-wrap max-md:px-4 max-md:py-2.5")} data-tauri-drag-region>
        <span className="font-medium">Tasks</span>
        <div className="flex-1" data-tauri-drag-region />
        {done.length > 0 && (
          <button
            onClick={() =>
              run("bulk", async () => {
                await actions.archiveWorkspaces(done.map((w) => w.id));
              })
            }
            disabled={busy !== null}
            title={`Archive the tasks whose pull request was merged or closed:\n${done.map((w) => `• ${w.title || w.name}`).join("\n")}`}
            className="flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1 text-xs hover:bg-hover disabled:opacity-50"
          >
            {busy === "bulk" ? <Loader2 size={12} className="animate-spin" /> : <Archive size={12} />} Archive {done.length} merged
          </button>
        )}
        <div className="relative">
          <Search size={12} className="absolute top-1/2 left-2 -translate-y-1/2 text-faint" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search"
            className="selectable w-52 rounded-md border border-border bg-bg py-1 pr-2 pl-6.5 text-xs outline-none focus:border-accent"
          />
        </div>
        <div className="inline-flex rounded-md border border-border p-0.5">
          {(
            [
              ["active", `Active ${counts.active}`],
              ["archived", `Archived ${counts.archived}`],
              ["all", "All"],
            ] as [HomeFilter, string][]
          ).map(([f, label]) => (
            <button
              key={f}
              aria-pressed={filter === f}
              onClick={() => setFilter(f)}
              className={clsx("rounded px-2.5 py-0.5 text-xs", filter === f ? "bg-hover font-medium" : "text-muted hover:text-fg")}
            >
              {label}
            </button>
          ))}
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-4xl px-6 py-6">
          <ConductorHint className="mb-6" />
          {IS_WEB && !q && filter === "active" && <TaskBoard />}
          {all === null ? (
            <div className="flex items-center gap-2 text-muted">
              <Loader2 size={13} className="animate-spin" /> Loading…
            </div>
          ) : visible.length === 0 && scheduled.length === 0 ? (
            <div className="py-16 text-center text-muted">
              {q ? "No tasks match your search." : filter === "archived" ? "Nothing archived yet." : "No tasks yet. Start one with + next to a repository."}
            </div>
          ) : (
            <>
              {inArchive && typeof days === "number" && visible.some((w) => isCloudWorkspace(w) && deletion(w) !== null) && <p className="mb-5 px-1 text-xs text-muted">{ARCHIVE_RULE}</p>}
              {inArchive && visible.some((w) => !isCloudWorkspace(w) && deletion(w) !== null) && <p className="mb-5 px-1 text-xs text-muted">{ARCHIVE_RULE_HERE}</p>}
              {soon.length > 0 && (
                <section className="mb-8">
                  <h2 className="mb-2 px-1 text-[11px] font-semibold tracking-wide text-muted uppercase">Deleted in the next {SOON_DAYS} days</h2>
                  <div className="overflow-hidden rounded-lg border border-border">
                    {soon.map((w) => (
                      <Row key={w.id} ws={w} now={now} repo={repos.find((r) => r.id === w.repoId)?.name} kept={kept[w.id]} busy={busy === w.id} onRun={(fn) => run(w.id, fn)} />
                    ))}
                  </div>
                </section>
              )}
              {repos
              .filter((r) => rest.some((w) => w.repoId === r.id))
              .map((r) => (
                <section key={r.id} className="mb-8">
                  <h2 className="mb-2 px-1 text-[11px] font-semibold tracking-wide text-muted uppercase">{r.name}</h2>
                  <div className="overflow-hidden rounded-lg border border-border">
                    {rest
                      .filter((w) => w.repoId === r.id)
                      .map((w) => (
                        <Row key={w.id} ws={w} now={now} kept={kept[w.id]} busy={busy === w.id} onRun={(fn) => run(w.id, fn)} />
                      ))}
                  </div>
                </section>
              ))}
              {scheduled.length > 0 && (
                <section data-scheduled-tasks className="mb-8">
                  <button onClick={toggle} aria-expanded={shown} className={clsx("mb-2 flex items-center gap-1 px-1 text-xs text-muted hover:text-fg", IS_WEB && "max-md:min-h-11")}>
                    <ChevronRight size={12} className={clsx("shrink-0 text-faint transition-transform", shown && "rotate-90")} />
                    {scheduledLine(scheduled.length, working)}
                  </button>
                  {shown && (
                    <div className="overflow-hidden rounded-lg border border-border">
                      {scheduled.map((w) => (
                        <Row key={w.id} ws={w} now={now} repo={repos.find((r) => r.id === w.repoId)?.name} busy={busy === w.id} onRun={(fn) => run(w.id, fn)} />
                      ))}
                    </div>
                  )}
                </section>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function Row({ ws, now, repo, kept, busy, onRun }: { ws: Workspace; now: number; /** archived, of this Mac */ kept?: KeptInArchive; /** where the list has no heading for it */ repo?: string; busy: boolean; onRun: (fn: () => Promise<unknown>) => void }) {
  const needsAnswer = useStore((s) => IS_WEB && workspaceActivity(s, ws.id) === "needs-input");
  const archived = ws.status === "archived";
  const sessionTitle = useStore((s) => (s.sessions[ws.id] ?? []).find((x) => x.title)?.title ?? "");
  const pr = useStore((s) => (archived ? undefined : s.prs[ws.id]));
  const stats = useStore((s) => (archived ? undefined : s.diffStats[ws.id]));
  const cloud = isCloudWorkspace(ws);
  const menu = IS_WEB && cloud;
  const deleteAt = useStore((s) => shownDeletion(ws, s.archiveDays));
  // An archived Cloud chat opens as it is, to be read.
  const openable = !archived || cloud;
  const open = () => openable && (archived ? void actions.openArchived(ws.id) : actions.selectWorkspace(ws.id));
  const renamable = useStore((s) => menu && canRename(s, ws));
  const [renaming, setRenaming] = useState(false);
  const title = ws.title || sessionTitle || ws.name;
  const readOnly = useStore((s) => repositoryLost(s, ws.repoId));
  return (
    <div
      onClick={open}
      className={clsx(
        "group flex items-center gap-3 border-b border-border px-3.5 py-2.5 last:border-b-0",
        // On a phone the buttons go below, so that nothing runs under them.
        archived ? "bg-transparent max-md:flex-wrap" : "bg-elevated",
        openable && "hover:bg-hover/60",
      )}
    >
      <div className={clsx("min-w-0 flex-1", archived && "max-md:basis-full")}>
        {renaming ? (
          <RenameInput
            initial={title}
            onDone={(value) => {
              setRenaming(false);
              if (value?.trim() && value.trim() !== title) onRun(() => actions.renameWorkspace(ws.id, value));
            }}
            className="w-full py-1 max-md:text-base"
          />
        ) : (
          <div className={clsx("flex items-center gap-1.5", archived ? "text-muted" : "font-medium")}>
            {ws.schedule && !ws.schedule.kept && <Clock size={12} role="img" aria-label={SCHEDULED_CLOCK} className="shrink-0 text-muted" />}
            <span className="truncate">{title}</span>
              {needsAnswer && !archived && <span className="shrink-0 rounded-full border border-orange-500/60 bg-orange-500/10 px-2 py-1 text-[11px] font-medium">Needs your answer</span>}
          </div>
        )}
        <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted">
          <LocationTag workspace={ws} />
          <span className="text-faint">·</span>
          {repo && (
            <>
              <span className="truncate">{repo}</span>
              <span className="text-faint">·</span>
            </>
          )}
          {ws.branch && (
            <>
              <GitBranch size={10} className="shrink-0" />
              <span className="truncate">{ws.branch}</span>
              <span className="text-faint">·</span>
            </>
          )}
          <span className="shrink-0">
            {archived && ws.archivedAt ? `archived ${ago(ws.archivedAt)}` : ws.lastActivityAt ? `active ${ago(ws.lastActivityAt)}` : `created ${ago(ws.createdAt)}`}
          </span>
          {archived && !!kept?.bytes && (
            <>
              <span className="text-faint">·</span>
              <span className="shrink-0" title="What its folder takes on this Mac">{diskSpace(kept.bytes)}</span>
            </>
          )}
          {stats && stats.files > 0 && (
            <>
              <span className="text-faint">·</span>
              <span className="shrink-0 font-mono text-[10.5px]">
                <span className="text-add-fg">+{stats.add}</span> <span className="text-del-fg">−{stats.del}</span>
              </span>
            </>
          )}
          {pr && (
            <>
              <span className="text-faint">·</span>
              <span className={clsx("flex shrink-0 items-center gap-1", prAppearance(pr).color)}>
                <GitPullRequest size={10} /> #{pr.number} {prAppearance(pr).label}
              </span>
            </>
          )}
        </div>
        {deleteAt !== null && <div className={clsx("mt-0.5 text-[11px]", goesSoon(deleteAt, now) ? "font-medium text-fg" : "text-muted")}>{deletionLabel(deleteAt, now)}</div>}
        {archived && deleteAt === null && keptLabel(kept?.kept) && <div className="mt-0.5 text-[11px] text-muted">{keptLabel(kept?.kept)}</div>}
      </div>
      {busy ? (
        <Loader2 size={13} className="animate-spin text-muted" />
      ) : archived ? (
        <>
          {(!menu || (ws.restorable !== false && !readOnly)) && (
            <button
              onClick={(e) => {
                e.stopPropagation();
                onRun(async () => {
                  const restored = await actions.restoreWorkspace(ws.id);
                  if (restored) actions.selectWorkspace(restored.id);
                });
              }}
              title={cloud ? "Restore the task and continue where you left off" : "Bring the workspace back and continue where you left off"}
              className="flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1 text-xs hover:bg-hover max-md:min-h-11 max-md:px-3.5"
            >
              <ArchiveRestore size={12} /> Restore
            </button>
          )}
          {/* The click reaches the row, which opens the chat. */}
          {cloud && <button className="rounded-md bg-accent px-2.5 py-1 text-xs font-medium text-accent-fg max-md:min-h-11 max-md:px-3.5">Open</button>}
        </>
      ) : (
        <>
          {!menu && (
            <button
              onClick={(e) => {
                e.stopPropagation();
                onRun(() => actions.archiveWorkspace(ws.id));
              }}
              title={cloud ? "Hide the task in the archive, where it can be restored" : "Hide the workspace in the archive, where it can be restored"}
              className="invisible flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted group-hover:visible hover:bg-bg hover:text-fg"
            >
              <Archive size={12} /> Archive
            </button>
          )}
          <button onClick={open} className="rounded-md bg-accent px-2.5 py-1 text-xs font-medium text-accent-fg">
            Open
          </button>
        </>
      )}
      {menu && !busy && <ChatMenu workspaceId={ws.id} title={title} readOnly={readOnly} onRename={renamable ? () => setRenaming(true) : undefined} onArchive={archived ? undefined : () => onRun(() => actions.archiveWorkspace(ws.id))} />}
    </div>
  );
}
