import { memo, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import {
  Archive,
  ChartColumn,
  ChevronRight,
  CircleDashed,
  CircleX,
  Clock,
  Download,
  EyeOff,
  FolderPlus,
  GitBranch,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  List,
  Loader2,
  Mail,
  MailOpen,
  MessageCircleQuestion,
  Pencil,
  Plus,
  Settings as SettingsIcon,
  Trash2, Cloud, UserRound } from "lucide-react";
import { checkSummary, prAppearance } from "../lib/pr";
import { useResizable } from "../lib/resize";
import { ResizeHandle } from "./ResizeHandle";
import { RenameInput } from "./RenameInput";
import { actions, canRename, cloudModel, formatCost, inList, inMainList, repositoryLost, scheduledIds, useStore, workspaceActivity, workspaceStatus } from "../lib/store";
import { type PrStatus, type Repo, type Workspace } from "../lib/api";
import { BrandMark } from "./BrandMark";
import { AddRepoMenu } from "./AddRepoMenu";
import { CloudRootButton } from "./CloudRoot";
import { RootButton } from "./RootChat";
import { openRepoSettings } from "./RepoSettings";
import { isCloudWorkspace, NO_REPOSITORY, NO_REPOSITORY_HINT } from "../lib/cloud";
import { shortModelName } from "../lib/models";
import { useScheduledShown } from "../lib/schedule";
import { useNarrow } from "../lib/narrow";
import { IS_WEB } from "../lib/platform";
import { askDeleteChat, deleteBlocked } from "../lib/web/deleteChat";
import { ChatMenu } from "./DeleteChat";
import { LocationTag } from "./LocationTag";
import { planName, planUnread, statusLabel, usePlanStore } from "../lib/plans";
import { SupportButton } from "./WebSupport";

/** Collapsed repo groups (a per-device convenience). */
function useCollapsed() {
  const key = "suneiro.collapsedRepos";
  const [collapsed, setCollapsed] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(key) ?? "[]");
    } catch {
      return [];
    }
  });
  const toggle = (id: string) => {
    setCollapsed((c) => {
      const next = c.includes(id) ? c.filter((x) => x !== id) : [...c, id];
      localStorage.setItem(key, JSON.stringify(next));
      return next;
    });
  };
  return { collapsed, toggle };
}

/**
 * Reorder repo groups by dragging their header. Uses pointer events rather
 * than HTML5 drag and drop, which webviews handle inconsistently. `drop` is
 * the index in the list the dragged repo would be inserted before.
 */
function useRepoDrag(listRef: React.RefObject<HTMLDivElement | null>) {
  const [drag, setDrag] = useState<{ id: string; drop: number } | null>(null);
  // Set once a press turns into a drag, so the click that follows doesn't toggle the group.
  const dragged = useRef(false);

  const startDrag = (id: string, e: React.PointerEvent) => {
    dragged.current = false;
    if (e.button !== 0 || (e.target as HTMLElement).closest("[data-no-drag]")) return;
    const startY = e.clientY;
    let drop = -1;
    const dropAt = (y: number) => {
      const groups = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-repo-id]") ?? [])];
      const index = groups.findIndex((g) => {
        const r = g.getBoundingClientRect();
        return y < r.top + r.height / 2;
      });
      return index < 0 ? groups.length : index;
    };
    const move = (ev: PointerEvent) => {
      if (!dragged.current && Math.abs(ev.clientY - startY) < 5) return;
      if (!dragged.current) {
        dragged.current = true;
        document.body.style.cursor = "grabbing";
      }
      const next = dropAt(ev.clientY);
      if (next !== drop) setDrag({ id, drop: (drop = next) });
    };
    const end = (ev: Event) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      window.removeEventListener("blur", end);
      document.body.style.cursor = "";
      setDrag(null);
      if (dragged.current && ev.type === "pointerup" && drop >= 0) void actions.reorderRepo(id, drop);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    window.addEventListener("blur", end);
  };

  return { drag, dragged, startDrag };
}

/** Web below the `md` width: a drawer over the content instead of a fixed column. */
const DRAWER = "max-md:fixed max-md:inset-y-0 max-md:left-0 max-md:z-40 max-md:w-[min(20rem,85vw)]! max-md:overflow-y-auto max-md:shadow-2xl";
/** Its rows and buttons are big enough for a finger, and their text follows the browser's text size. */
const ROW = IS_WEB && "max-md:min-h-11 max-md:text-sm";
/** One with only an icon. Its width doesn't follow the text size, because the row's text needs that space. */
const ICON = "flex h-11 w-[44px] shrink-0 items-center justify-center rounded-md text-muted hover:bg-hover hover:text-fg";

export function Sidebar({ drawer = false, onNavigate }: { drawer?: boolean; onNavigate?: () => void } = {}) {
  const repos = useStore((s) => s.repos);
  const { collapsed, toggle } = useCollapsed();
  const listRef = useRef<HTMLDivElement>(null);
  const { drag, dragged, startDrag } = useRepoDrag(listRef);
  const from = drag ? repos.findIndex((r) => r.id === drag.id) : -1;
  // Dropping right before or after itself leaves the order unchanged: no indicator.
  const drop = drag && drag.drop !== from && drag.drop !== from + 1 ? drag.drop : -1;
  const { width, ref, onPointerDown } = useResizable("runner.sidebarWidth", 280, 200, 480, "right");
  const narrow = useNarrow();
  const add = (
    <AddRepoMenu
      align="right"
      trigger={(open) => (
        <button onClick={open} title={IS_WEB ? "Add GitHub repository" : "Add repository"} className={narrow ? ICON : "rounded p-1.5 text-muted hover:bg-hover hover:text-fg"}>
          <FolderPlus size={narrow ? 18 : 15} />
        </button>
      )}
    />
  );
  const brand = (
    <>
      <BrandMark size={26} />
      <span className="suneiro-wordmark text-base">Suneiro</span>
    </>
  );
  return (
    <aside
      ref={ref as React.RefObject<HTMLElement>}
      style={{ width }}
      className={clsx("relative flex shrink-0 flex-col border-r border-border bg-panel", IS_WEB && [DRAWER, !drawer && "max-md:hidden"])}
      onClick={(e) => {
        // Going somewhere closes the drawer, also when it is where the user already was.
        const hit = (e.target as HTMLElement).closest("button, [role=button]");
        if (hit?.matches("[role=button], [data-navigates]")) onNavigate?.();
      }}
    >
      {narrow ? (
        <div className="flex h-12 shrink-0 items-center gap-2 pr-2 pl-4 text-fg">
          {brand}
          <span className="ml-auto flex">{add}</span>
        </div>
      ) : (
        <>
          <ResizeHandle edge="right" onPointerDown={onPointerDown} />
          <div className="flex h-13 shrink-0 items-center justify-end px-2" data-tauri-drag-region>
            {add}
          </div>
          <div className="mb-3 flex items-center gap-2 px-4 text-fg" data-tauri-drag-region>
            {brand}
          </div>
        </>
      )}
      <div className="space-y-0.5 px-2 pb-2">
        <RootButton />
        <CloudRootButton />
        <HomeButton />
        {IS_WEB && <SchedulesButton />}
        <ArchiveButton />
                  {!IS_WEB && <InsightsButton />}
      </div>
      {/* On a low screen it keeps a repository's header and three chats, and the whole drawer scrolls. */}
      <div ref={listRef} className={clsx("flex-1 overflow-y-auto px-2 pb-3", IS_WEB && "max-md:min-h-45")}>
        {repos.map((r, i) => (
          <RepoGroup
            key={r.id}
            repo={r}
            narrow={narrow}
            collapsed={collapsed.includes(r.id)}
            dragging={drag?.id === r.id}
            dropBefore={drop === i}
            dropAfter={drop === repos.length && i === repos.length - 1}
            onToggle={() => {
              if (!dragged.current) toggle(r.id);
            }}
            onPointerDown={(e) => startDrag(r.id, e)}
          />
        ))}
        <ScheduledTasks narrow={narrow} />
      </div>
      <div className="shrink-0 border-t border-border p-2">
        {!IS_WEB && <UpdateButton />}
        <CloudMovedNote />
        <CloudAccountButton />
        {IS_WEB && <AccountButton />}
        {IS_WEB && <SupportButton className={clsx("flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-muted hover:bg-hover hover:text-fg", ROW)} />}
        <button
          data-navigates
          onClick={() => actions.openSettings(useStore.getState().page !== "settings")}
          className={clsx("flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-muted hover:bg-hover hover:text-fg", ROW)}
        >
          <SettingsIcon size={14} /> Settings
          {!narrow && <span className="ml-auto text-[10px] text-faint">⌘,</span>}
        </button>
      </div>
    </aside>
  );
}

/** Brings back a dismissed update toast, or shows that one is queued. */
function UpdateButton() {
  const update = useStore((s) => s.update);
  const dismissed = useStore((s) => s.updateDismissed);
  if (!update?.version || update.phase === "none") return null;
  // The toast is showing; no need for a second prompt.
  if (update.phase === "available" && dismissed !== update.version) return null;
  const queued = update.phase !== "available";
  return (
    <button
      onClick={() => useStore.setState({ updateDismissed: null })}
      disabled={queued && dismissed !== update.version}
      title={queued ? `Suneiro ${update.version} installs once agents finish` : `Suneiro ${update.version} is available`}
      className="mb-1 flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-accent hover:bg-hover disabled:hover:bg-transparent"
    >
      <Download size={14} /> {queued ? "Update queued" : "Update available"}
      <span className="ml-auto text-[10px] opacity-80">{update.version}</span>
    </button>
  );
}

function ArchiveButton() {
  const active = useStore((s) => s.page === "home" && s.homeFilter === "archived");
  return (
    <button
      data-navigates
      onClick={() => actions.openHome("archived")}
      aria-current={active ? "page" : undefined}
      className={clsx("flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left", ROW, active ? "bg-hover font-medium text-fg" : "text-fg/90 hover:bg-hover/60")}
    >
      <Archive size={14} className="shrink-0 text-muted" />
      <span className="flex-1">Archive</span>
    </button>
  );
}

function SchedulesButton() {
  const offered = useStore((s) => s.scheduleLimits !== null);
  const active = useStore((s) => s.page === "schedules");
  if (!offered) return null;
  return (
    <button data-navigates onClick={() => actions.openSchedules()} aria-current={active ? "page" : undefined} className={clsx("flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left", ROW, active ? "bg-hover font-medium text-fg" : "text-fg/90 hover:bg-hover/60")}>
      <Clock size={14} className="shrink-0 text-muted" />
      <span className="flex-1">Schedules</span>
    </button>
  );
}

function HomeButton() {
  const active = useStore((s) => s.page === "home" && s.homeFilter !== "archived");
  const count = useStore((s) => s.workspaces.filter((w) => inMainList(s, w)).length);
  return (
    <button
      data-navigates
      onClick={() => actions.openHome()}
      className={clsx(
        "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left",
        ROW,
        active ? "bg-hover font-medium text-fg" : "text-fg/90 hover:bg-hover/60",
      )}
    >
      <List size={14} className="shrink-0 text-muted" />
      <span className="flex-1">Tasks</span>
      <span className={clsx("text-[11px] text-faint", IS_WEB && "max-md:text-xs")}>{count}</span>
    </button>
  );
}

function InsightsButton() {
  const active = useStore((s) => s.page === "insights");
  const today = useStore((s) => {
    const start = new Date().setHours(0, 0, 0, 0);
    return s.usage.reduce((sum, u) => (u.ts >= start && u.cost ? sum + u.cost : sum), 0);
  });
  return (
    <button
      onClick={() => actions.openInsights()}
      className={clsx(
        "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left",
        active ? "bg-hover font-medium text-fg" : "text-fg/90 hover:bg-hover/60",
      )}
    >
      <ChartColumn size={14} className="shrink-0 text-muted" />
      <span className="flex-1">Insights</span>
      {today > 0 && (
        <span className="text-[11px] text-faint" title="Cost today">
          {formatCost(today)}
        </span>
      )}
    </button>
  );
}

function RepoGroup({
  repo,
  narrow,
  collapsed,
  dragging,
  dropBefore,
  dropAfter,
  onToggle,
  onPointerDown,
}: {
  repo: Repo;
  narrow: boolean;
  collapsed: boolean;
  dragging: boolean;
  dropBefore: boolean;
  dropAfter: boolean;
  onToggle: () => void;
  onPointerDown: (e: React.PointerEvent) => void;
}) {
  const all = useStore((s) => s.workspaces);
  const apart = useStore(scheduledIds);
  const workspaces = useMemo(() => all.filter((w) => inList(w) && !apart.split(" ").includes(w.id)), [all, apart]);
  const list = workspaces.filter((w) => w.repoId === repo.id);
  const empty = !all.some((w) => inList(w) && w.repoId === repo.id);
  return (
    <div data-repo-id={repo.id} className={clsx("relative pb-3", dragging && "opacity-50")}>
      {(dropBefore || dropAfter) && (
        <div className={clsx("pointer-events-none absolute inset-x-1 h-0.5 rounded bg-accent", dropBefore ? "-top-px" : "bottom-1")} />
      )}
      <div
        onPointerDown={onPointerDown}
        className={clsx("group flex h-7 items-center gap-1 pr-2 pl-1 text-[11px] font-semibold tracking-wide text-muted uppercase", IS_WEB && "max-md:h-auto max-md:min-h-11 max-md:pr-0 max-md:text-[0.6875rem]")}
      >
        <button
          onClick={onToggle}
          aria-expanded={!collapsed}
          title={repo.unavailable ? NO_REPOSITORY : repo.path}
          className={clsx("flex min-w-0 flex-1 items-center gap-1 rounded py-1 text-left tracking-wide uppercase hover:text-fg", IS_WEB && "max-md:min-h-11")}
        >
          <ChevronRight size={12} className={clsx("shrink-0 text-faint transition-transform", !collapsed && "rotate-90")} />
          <span className="truncate">{repo.name}</span>
          {collapsed && list.length > 0 && <span className="font-normal text-faint">{list.length}</span>}
        </button>
        {repo.unavailable && <EyeOff size={12} aria-label={NO_REPOSITORY_HINT} className={clsx("shrink-0 text-faint", IS_WEB && "max-md:mx-[16px]")} />}
        {empty && !repo.unavailable && (
          <button
            data-no-drag
            onClick={() => actions.removeRepo(repo.id)}
            title="Remove repository"
            className={clsx("hidden rounded p-1 hover:bg-hover hover:text-fg group-hover:block", IS_WEB && "max-md:h-11 max-md:w-[44px] max-md:items-center max-md:justify-center max-md:group-hover:flex")}
          >
            <Trash2 size={12} />
          </button>
        )}
        {!IS_WEB && <><button
          data-no-drag
          onClick={() => actions.openNewFrom(repo.id)}
          title="New task from a branch or pull request (⌘⇧N)"
          className="hidden rounded p-1 hover:bg-hover hover:text-fg group-hover:block"
        >
          <GitBranch size={12} />
        </button>
        <button
          data-no-drag
          onClick={() => openRepoSettings(repo.id)}
          title="Repository settings (scripts, files to copy)"
          className="hidden rounded p-1 hover:bg-hover hover:text-fg group-hover:block"
        >
          <SettingsIcon size={12} />
        </button></>}
        {!repo.unavailable && <button
          data-no-drag
          onClick={() => actions.createWorkspace(repo.id)}
          title={narrow ? "New task" : "New task (⌘N)"}
          className={narrow ? ICON : "rounded p-1 hover:bg-hover hover:text-fg"}
        >
          <Plus size={narrow ? 16 : 13} />
        </button>}
      </div>
      {!collapsed && list.map((w) => <WorkspaceRow key={w.id} ws={w} index={workspaces.indexOf(w)} narrow={narrow} />)}
    </div>
  );
}

/** Web: the tasks that schedules made, below the list: one quiet line until the user wants to see them. */
export const SCHEDULED_CLOCK = "Started by a schedule";
export function scheduledLine(count: number, working: number) {
  return `${count} task${count === 1 ? "" : "s"} from schedules${working ? ` · ${working} working` : ""}`;
}
function ScheduledTasks({ narrow }: { narrow: boolean }) {
  const ids = useStore(scheduledIds);
  const all = useStore((s) => s.workspaces);
  const list = useMemo(() => all.filter((w) => ids.split(" ").includes(w.id)).sort((a, b) => b.createdAt - a.createdAt), [all, ids]);
  const working = useStore((s) => (ids ? ids.split(" ").filter((id) => workspaceActivity(s, id) === "running").length : 0));
  const { shown, toggle } = useScheduledShown();
  if (!list.length) return null;
  return (
    <div data-scheduled-tasks>
      <button onClick={toggle} aria-expanded={shown} className={clsx("flex w-full items-center gap-1 rounded-md px-1 py-1.5 text-left text-xs text-muted hover:text-fg", ROW)}>
        <ChevronRight size={12} className={clsx("shrink-0 text-faint transition-transform", shown && "rotate-90")} />
        {scheduledLine(list.length, working)}
      </button>
      {shown && list.map((w) => <WorkspaceRow key={w.id} ws={w} index={9} narrow={narrow} />)}
    </div>
  );
}

const NEEDS_ANSWER = "Needs your answer";

const WorkspaceRow = memo(function WorkspaceRow({ ws, index, narrow }: { ws: Workspace; index: number; narrow: boolean }) {
  const selected = useStore((s) => s.page === "workspace" && s.selectedWorkspace === ws.id);
  const activity = useStore((s) => workspaceActivity(s, ws.id));
  const asks = IS_WEB && activity === "needs-input";
  const status = useStore((s) => workspaceStatus(s, ws.id)?.text ?? null);
  const sessionTitle = useStore((s) => (s.sessions[ws.id] ?? []).find((x) => x.title)?.title ?? "");
  const pr = useStore((s) => s.prs[ws.id]);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [renaming, setRenaming] = useState(false);
  const title = ws.title || sessionTitle;
  const display = title || (ws.status === "creating" ? "New task" : ws.name);
  const deletable = IS_WEB && isCloudWorkspace(ws);
  const blocked = useStore((s) => (deletable ? deleteBlocked(s, ws.id) : null));
  const readOnly = useStore((s) => repositoryLost(s, ws.repoId));
  const renamable = useStore((s) => canRename(s, ws));
  const off = readOnly ? NO_REPOSITORY_HINT : null;
  const showArchive = !renaming && !readOnly && ws.status !== "creating";
  const titleClass = clsx(ws.unread ? "font-semibold text-fg" : selected ? "font-medium text-fg" : "text-fg/90", !title && !ws.unread && "text-muted");
  const clock = ws.schedule && !ws.schedule.kept && <Clock size={12} role="img" aria-label={SCHEDULED_CLOCK} className="shrink-0 text-muted" />;
  const openMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    setMenu({ x: e.clientX, y: e.clientY });
  };
  const rename = (value: string | null) => {
    setRenaming(false);
    if (value !== null && value.trim() && value.trim() !== display) void actions.renameWorkspace(ws.id, value);
  };

  const contextMenu = menu && (
    <ContextMenu
      at={menu}
      onClose={() => setMenu(null)}
      items={[
        ws.unread
          ? { label: "Mark as read", icon: MailOpen, onSelect: () => actions.markUnread(ws.id, false) }
          : { label: "Mark as unread", icon: Mail, onSelect: () => actions.markUnread(ws.id, true) },
        ...(renamable ? [{ label: "Rename…", icon: Pencil, disabled: off, onSelect: () => setRenaming(true) }] : []),
        { label: "Archive", icon: Archive, disabled: off, onSelect: () => actions.archiveWorkspace(ws.id) },
        ...(deletable ? [{ label: "Delete task", icon: Trash2, disabled: blocked, onSelect: () => askDeleteChat(ws.id, display) }] : []),
      ]}
    />
  );

  if (narrow)
    return (
      <>
        <PhoneRow
          ws={ws}
          title={display}
          clock={clock}
          titleClass={titleClass}
          selected={selected}
          activity={activity}
          status={status}
          onContextMenu={openMenu}
          onRename={renaming ? rename : undefined}
          menu={<ChatMenu workspaceId={ws.id} title={display} readOnly={readOnly} buttonClass={ICON} onRename={renamable ? () => setRenaming(true) : undefined} onArchive={() => void actions.archiveWorkspace(ws.id)} />}
        />
        {contextMenu}
      </>
    );
  return (
    <>
      <div
        onContextMenu={openMenu}
        className={clsx("group relative rounded-md", selected ? "bg-hover" : "hover:bg-hover/60", menu && !selected && "bg-hover/60")}
      >
        {/* The archive button stays outside: WebKit passes an accessibility press on a button to a button inside it. */}
        <div role="button" onClick={() => !renaming && actions.selectWorkspace(ws.id)} className="flex w-full flex-col px-2 py-1.5 text-left">
          <div className="flex w-full items-center gap-2">
            <StatusDot activity={activity} setup={ws.status} label={asks ? NEEDS_ANSWER : status} />
            {renaming ? (
              <RenameInput initial={display} onDone={rename} />
            ) : (
              <>
                {clock}
                <span className={clsx("flex-1 truncate", titleClass)}>{display}</span>
              </>
            )}
            <span className={clsx("shrink-0", showArchive && "group-hover:invisible")}>
              {pr ? <PrBadge pr={pr} /> : index < 9 && <span className="text-[10px] text-faint">⌘{index + 1}</span>}
            </span>
          </div>
          <div className="flex items-center gap-1 pl-4 text-[11px] text-muted">
            <LocationTag workspace={ws} />
            {(ws.branch || asks) && <span className="text-faint">·</span>}
            {/* The dot says it to a screen reader. */}
            <span aria-hidden={asks || undefined} title={asks ? NEEDS_ANSWER : undefined} className={clsx("min-w-0 flex-1 truncate", asks && "font-medium text-warn")}>{asks ? NEEDS_ANSWER : ws.status === "creating" ? (isCloudWorkspace(ws) ? "Creating cloud sandbox…" : "Creating worktree…") : ws.branch}</span>
            <span className={clsx("shrink-0", showArchive && "group-hover:invisible")}>
              <DiffStat workspaceId={ws.id} />
            </span>
          </div>
        </div>
        {showArchive && (
          <button
            onClick={() => void actions.archiveWorkspace(ws.id)}
            // Seen on hover, but always there for a screen reader. Tab skips it, as it skips the row.
            tabIndex={-1}
            title="Archive"
            aria-label="Archive task"
            className="pointer-events-none absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-1 text-muted opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 hover:bg-hover hover:text-fg"
          >
            <Archive size={14} />
          </button>
        )}
      </div>
      {contextMenu}
    </>
  );
});

/** What the dot says without words of its own. */
const STATE_WORDS = { "needs-input": NEEDS_ANSWER, running: "Working", error: "Failed", unread: "Unread", idle: null };

/**
 * Web below the `md` width: a chat on one line, `status · title · model · menu`. The title keeps its space: what doesn't fit
 * beside it in full wraps to a second line, which is cut off. So the model is there as a whole or not at all.
 */
function PhoneRow({ ws, title, clock, titleClass, selected, activity, status, menu, onContextMenu, onRename }: {
  ws: Workspace;
  title: string;
  /** A schedule made it. */
  clock?: React.ReactNode;
  titleClass: string;
  selected: boolean;
  activity: ReturnType<typeof workspaceActivity>;
  status: string | null;
  menu: React.ReactNode;
  onContextMenu: (e: React.MouseEvent) => void;
  /** Its title is being changed. */
  onRename?: (value: string | null) => void;
}) {
  // One chat per task, so it has one model. Its name is the one at the message box.
  const model = useStore((s) => cloudModel(s, ws.id, s.sessions[ws.id]?.[0]?.id ?? "").name ?? "");
  const asks = activity === "needs-input";
  // As `StatusDot` chooses its dot, for whoever doesn't see it.
  const starts = ws.status === "creating" || (ws.status === "setting_up" && activity === "idle");
  const failed = ws.status === "setup_failed" || ws.status === "failed";
  const state = asks ? NEEDS_ANSWER : (status ?? (starts ? "Working" : failed ? "Failed" : (STATE_WORDS[activity] ?? (ws.unread ? "Unread" : null))));
  const short = shortModelName(model);
  const mark = (
    <span className="flex w-[16px] shrink-0 items-center justify-center" {...(state ? { role: "img", "aria-label": state, title: state, "data-workspace-status": "" } : {})}>
      {asks ? <MessageCircleQuestion size={14} className="text-warn" /> : <StatusDot activity={activity} setup={ws.status} label={null} />}
    </span>
  );
  const open = () => actions.selectWorkspace(ws.id);
  return (
    <div onContextMenu={onContextMenu} className={clsx("flex items-center rounded-md not-last:mb-0.5", selected ? "bg-hover" : "hover:bg-hover/60")}>
      {onRename ? (
        <div className="flex min-h-11 min-w-0 flex-1 items-center gap-2 pl-2">
          {mark}
          {/* Safari zooms into a field with smaller text. */}
          <RenameInput initial={title} onDone={onRename} className="py-1 max-md:text-base" />
        </div>
      ) : (
        <div
          role="button"
          tabIndex={0}
          onClick={open}
          onKeyDown={(e) => {
            if (e.key !== "Enter" && e.key !== " ") return;
            e.preventDefault();
            e.currentTarget.click();
          }}
          className="relative flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-md pl-2 text-left"
        >
          {mark}
          {clock}
          <span className="flex h-lh min-w-0 flex-1 flex-wrap content-start items-baseline gap-x-2 overflow-hidden text-sm">
            <span className={clsx("max-w-full min-w-0 grow truncate", titleClass)}>{title}</span>
            {(asks || short) && (
              <span aria-hidden className={clsx("shrink-0 text-xs leading-[inherit]", asks ? "font-medium text-warn" : "text-muted")}>
                {asks ? NEEDS_ANSWER : short}
              </span>
            )}
          </span>
          {model && <span className="sr-only">{` Model ${model}`}</span>}
        </div>
      )}
      {menu}
    </div>
  );
}

function DiffStat({ workspaceId }: { workspaceId: string }) {
  const stats = useStore((s) => s.diffStats[workspaceId]);
  if (!stats?.files) return null;
  return (
    <span className="shrink-0 font-mono text-[10px]" title={`${stats.files} changed file${stats.files === 1 ? "" : "s"}`}>
      <span className="text-add-fg">+{stats.add}</span> <span className="text-del-fg">−{stats.del}</span>
    </span>
  );
}

/** Failed/pending checks icon, then the PR icon + number in its state color. */
function PrBadge({ pr }: { pr: PrStatus }) {
  const { color, label } = prAppearance(pr);
  const checks = checkSummary(pr);
  const Icon = pr.state === "MERGED" ? GitMerge : pr.state === "CLOSED" ? GitPullRequestClosed : GitPullRequest;
  const open = pr.state === "OPEN";
  return (
    <span
      className="flex shrink-0 items-center gap-1 text-[10.5px]"
      title={`PR #${pr.number} · ${label}${open && checks.failed.length ? ` · failing: ${checks.failed.join(", ")}` : open && checks.pending ? " · checks running" : ""}`}
    >
      {open && checks.state === "failure" && <CircleX size={11} className="text-del-fg" />}
      {open && checks.state === "pending" && <CircleDashed size={11} className="animate-spin text-warn [animation-duration:3s]" />}
      <Icon size={11} className={color} />
      <span className={color}>#{pr.number}</span>
    </span>
  );
}

/** `disabled`: why the item can't be used now. */
type MenuItem = { label: string; icon: typeof Archive; disabled?: string | null; onSelect: () => void };

function ContextMenu({ at, items, onClose }: { at: { x: number; y: number }; items: MenuItem[]; onClose: () => void }) {
  useEffect(() => {
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key !== "Escape") return;
      onClose();
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", close);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", close);
      window.removeEventListener("blur", close);
    };
  }, [onClose]);
  return createPortal(
    <div
      className="fixed z-50 min-w-44 rounded-md border border-border bg-elevated p-1 shadow-xl"
      style={{ left: Math.min(at.x, window.innerWidth - 190), top: Math.min(at.y, window.innerHeight - 40 * items.length) }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {items.map((item) => (
        <button
          key={item.label}
          disabled={!!item.disabled}
          onClick={() => {
            onClose();
            item.onSelect();
          }}
          className={clsx("flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[13px]", !item.disabled && "hover:bg-hover")}
        >
          <item.icon size={13} className="shrink-0 text-muted" />
          {item.disabled ? (
            <span className="max-w-52 text-muted">
              {item.label}
              <span className="block text-[11px]">{item.disabled}</span>
            </span>
          ) : (
            item.label
          )}
        </button>
      ))}
    </div>,
    document.body,
  );
}

/** `label`: what a Cloud task is doing, in words. */
function StatusDot({ activity, setup, label }: { activity: ReturnType<typeof workspaceActivity>; setup: string; label: string | null }) {
  if (setup === "creating" || (setup === "setting_up" && activity === "idle")) {
    return <Loader2 size={10} className="shrink-0 animate-spin text-muted" />;
  }
  const cls =
    setup === "setup_failed" || setup === "failed"
      ? "bg-del-fg"
      : {
          "needs-input": "bg-warn",
          running: "bg-accent pulse",
          error: "bg-del-fg",
          unread: "bg-add-fg",
          idle: "bg-faint/50",
        }[activity];
  return <span className={clsx("h-2 w-2 shrink-0 rounded-full", cls)} {...(label ? { role: "img", "aria-label": label, title: label, "data-workspace-status": "" } : {})} />;
}
/** Tells someone who used an account on the previous cloud deployment that accounts moved; stays until dismissed or signed in. */
export function CloudMovedNote() {
  const key = "suneiro.cloudMovedDismissed";
  const notice = useStore((s) => s.cloudAccount?.notice);
  const [dismissed, setDismissed] = useState(() => localStorage.getItem(key) === "1");
  if (!notice || dismissed) return null;
  return (
    <div role="note" data-testid="cloud-moved" className="mb-1 rounded-md border border-border bg-elevated px-2 py-1.5 text-xs text-muted">
      <p>{notice}</p>
      <button
        onClick={() => {
          localStorage.setItem(key, "1");
          setDismissed(true);
        }}
        className="mt-1 text-fg hover:underline"
      >
        Got it
      </button>
    </div>
  );
}

/** Web: the account page. */
function AccountButton() {
  const active = useStore((s) => s.page === "account");
  return (
    <button data-navigates onClick={() => actions.openAccount()} className={clsx("flex w-full items-center gap-2 rounded-md px-2 py-1.5 hover:bg-hover hover:text-fg", ROW, active ? "bg-hover text-fg" : "text-muted")}>
      <UserRound size={14} className="shrink-0" /> Account
    </button>
  );
}

/** The Suneiro Cloud account and plan, one click from anywhere: sign in, choose a plan, or see the current plan. */
function CloudAccountButton() {
  const account = useStore((s) => s.cloudAccount);
  const current = usePlanStore((s) => s.current);
  // Web: a plan that can't be read now is not a missing one.
  const unread = usePlanStore((s) => IS_WEB && planUnread(s));
  const required = usePlanStore((s) => s.required) && !unread;
  if (!account?.configured) return null;
  const label = !account.connected
    ? "Sign in to Suneiro Cloud"
    : required
      ? IS_WEB ? (current?.status === "past_due" ? "Payment failed" : "No active plan") : "Choose a Cloud plan"
      : current && current.status !== "unknown" && !unread
        ? `${planName(current.planId)} · ${statusLabel(current)}`
        : "Suneiro Cloud";
  return (
    <button
      data-navigates
      onClick={() => (IS_WEB ? actions.openBilling() : actions.openSettings(true))}
      title={IS_WEB ? "Billing" : account.connected ? `Suneiro Cloud${account.subject ? " · " + account.subject : ""}` : "Sign in or create a Suneiro account"}
      className={clsx("flex w-full items-center gap-2 rounded-md px-2 py-1.5 hover:bg-hover", ROW, required ? "text-warn" : account.connected ? "text-fg" : "text-accent")}
    >
      <Cloud size={14} className={IS_WEB ? "max-md:shrink-0" : undefined} /> <span className="truncate">{label}</span>
      {account.connected && !required && <span className="ml-auto size-1.5 shrink-0 rounded-full bg-accent" aria-label="Signed in" />}
    </button>
  );
}
