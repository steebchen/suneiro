import { useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { Archive, ExternalLink, GitBranch, Loader2, PanelRight } from "lucide-react";
import { useResizable } from "../lib/resize";
import { ResizeHandle } from "./ResizeHandle";
import { actions, canRename, readOnlyReason, toast, useStore } from "../lib/store";
import { PR_TAB, PrView } from "./PrView";
import { api } from "../lib/api";
import { Chat } from "./Chat";
import { ChangesPanel } from "./ChangesPanel";
import { TerminalPanel } from "./TerminalPanel";
import { PrActions } from "./PrActions";
import { SyncBadge } from "./SyncBadge";
import { Menu } from "./Menu";


import { TabHierarchy } from "./TabHierarchy";
import { SavedReplyLimits } from "./SavedReplyLimits";
import { isCloudWorkspace } from "../lib/cloud";
import { IS_WEB } from "../lib/platform";
import { useWaiting } from "../lib/web/waiting";
import { CloudRepositoryChanges } from "./CloudRepositoryChanges";
import { LocationTag } from "./LocationTag";
import { ChatMenu } from "./DeleteChat";
import { RenameInput } from "./RenameInput";

type Tab = "changes" | "terminal" | "setup";


export function WorkspaceView({ workspaceId }: { workspaceId: string }) {
  const ws = useStore((s) => s.workspaces.find((w) => w.id === workspaceId));
  const sessionId = useStore((s) => s.selectedSession[workspaceId]);
  // The chat to target from the header (e.g. "Fix checks") even while the PR tab is open.
  const chatId = useStore((s) => {
    const sel = s.selectedSession[workspaceId];
    if (sel && sel !== PR_TAB) return sel;
    const list = s.sessions[workspaceId] ?? [];
    return list[list.length - 1]?.id;
  });
  const hasSetupLog = useStore((s) => !!s.scriptLog[workspaceId]);
  const failed = useStore((s) => s.workspaces.find((w) => w.id === workspaceId)?.status === "failed");
  const editor = useStore((s) => s.settings?.editor);
  const cloudReview = useStore((s) => s.cloudFeatures.workspaceReview === true && s.cloudFeatures.workspaceCommands === true);
  // A diff the cloud saved can be read without the task's sandbox.
  const savedChanges = useStore((s) => s.cloudFeatures.savedChanges === true);
  const readOnly = useStore((s) => readOnlyReason(s, workspaceId));
  const renamable = useStore((s) => !!ws && canRename(s, ws));
  const [renaming, setRenaming] = useState(false);
  const sessionTitle = useStore((s) => (s.sessions[workspaceId] ?? []).find((x) => x.title)?.title ?? "");
  const [panel, setPanel] = useState(false);
  const [tab, setTab] = useState<Tab>("changes");
  useEffect(() => {
    if (failed) setTab("setup");
  }, [failed]);
  // Web on a phone: the panel is over the chat, and a question that is opened is below it.
  useEffect(() => {
    if (!IS_WEB) return;
    useWaiting.setState({ panel });
    return () => useWaiting.setState({ panel: false });
  }, [panel]);
  const opened = useWaiting((w) => w.opened);
  useEffect(() => {
    if (IS_WEB && opened && window.matchMedia("(max-width: 767.98px)").matches) setPanel(false);
  }, [opened]);
  const panelSize = useResizable("runner.panelWidth", 560, 320, 1100, "left");

  useEffect(() => {
    if (sessionId) actions.selectSession(workspaceId, sessionId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId]);

  if (!ws) return null;
  const cloud = isCloudWorkspace(ws);
  const title = ws.title || sessionTitle || ws.name;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-13 shrink-0 items-center gap-2 border-b border-border px-3" data-tauri-drag-region>
        <div className="flex min-w-0 items-center gap-2" data-tauri-drag-region>
          {renaming ? (
            <RenameInput
              initial={title}
              onDone={(value) => {
                setRenaming(false);
                if (value?.trim() && value.trim() !== title) void actions.renameWorkspace(ws.id, value);
              }}
              // Safari zooms into a field with smaller text on a phone.
              className="w-64 py-1 max-md:text-base"
            />
          ) : (
            <span className="max-w-64 truncate font-medium" title={title}>{title}</span>
          )}
          <span className={clsx("flex items-center gap-1 truncate text-xs text-muted", renaming && "max-md:hidden")} data-tauri-drag-region>
            <LocationTag workspace={ws} chip />{ws.branch && <GitBranch size={11} />} {ws.branch}{ws.baseBranch && ws.baseBranch !== ws.branch && ` → ${ws.baseBranch}`}
          </span>
          {!cloud && ws.status !== "creating" && ws.status !== "failed" && <SyncBadge workspace={ws} sessionId={chatId} />}
        </div>
        <div className="flex-1" data-tauri-drag-region />
        {!cloud && ws.status !== "creating" && ws.status !== "failed" && <PrActions workspace={ws} sessionId={chatId} />}
        {!cloud && <Menu
          label={
            <span className="flex items-center gap-1">
              <ExternalLink size={13} /> Open
            </span>
          }
          items={[
            ...(editor ? [{ label: `${editor}  ⌘O`, onSelect: () => api.openPath(ws.path, editor).catch((e) => toast(String(e))) }] : []),
            { label: "Finder", onSelect: () => api.openPath(ws.path) },
            { label: "Terminal", onSelect: () => api.openPath(ws.path, "Terminal") },
            { label: "Copy path", onSelect: () => void navigator.clipboard.writeText(ws.path).then(() => toast("Path copied", "info")) },
            { label: "Copy branch name", onSelect: () => void navigator.clipboard.writeText(ws.branch).then(() => toast("Branch name copied", "info")) },
          ]}
        />}
        {IS_WEB && cloud ? (
          <ChatMenu workspaceId={ws.id} title={title} readOnly={readOnly === "repository"} onRename={renamable ? () => setRenaming(true) : undefined} onArchive={ws.status === "archived" ? undefined : () => void actions.archiveWorkspace(ws.id)} />
        ) : ws.status === "archived" ? null : (
          <button
            title={cloud ? "Archive cloud task" : "Archive workspace (its folder stays as it is)"}
            onClick={() => actions.archiveWorkspace(ws.id)}
            className="rounded p-1.5 text-muted hover:bg-hover hover:text-fg"
          >
            <Archive size={14} />
          </button>
        )}
        <button
          title={panel ? "Hide changes and terminal" : "Show changes and terminal"}
            aria-label={panel ? "Hide changes and terminal" : "Show changes and terminal"}
            aria-expanded={panel}
            aria-controls="workspace-details"
          onClick={() => setPanel((p) => !p)}
          className={clsx("rounded p-1.5 hover:bg-hover", panel ? "text-fg" : "text-muted")}
        >
          <PanelRight size={14} />
        </button>
      </header>

      <div className={clsx("flex min-h-0 flex-1", IS_WEB && "relative")}>
        <section className="flex min-w-0 flex-1 flex-col">
          <TabHierarchy workspaceId={ws.id} activeId={sessionId} />
          {sessionId !== PR_TAB && <SavedReplyLimits repoId={ws.repoId} />}
          {sessionId === PR_TAB ? (
            <PrView workspaceId={ws.id} />
          ) : sessionId ? (
            <Chat key={sessionId} sessionId={sessionId} workspaceId={ws.id} />
          ) : (
            <div className="flex flex-1 items-center justify-center text-muted">Start a chat with an agent using +</div>
          )}
        </section>
        {panel && (
          <section
            id="workspace-details"
              ref={panelSize.ref as React.RefObject<HTMLElement>}
            style={{ width: panelSize.width }}
            className={clsx("relative flex max-w-[65%] shrink-0 flex-col border-l border-border bg-panel", IS_WEB && "max-md:absolute max-md:inset-0 max-md:z-30 max-md:w-full! max-md:max-w-none max-md:border-l-0")}
          >
            <ResizeHandle edge="left" onPointerDown={panelSize.onPointerDown} />
            <div className="flex h-9 shrink-0 items-center gap-1 border-b border-border px-2">
              {(["changes", ...(!cloud ? ["terminal", ...(hasSetupLog ? ["setup"] : [])] : [])] as Tab[]).map((t) => (
                <button
                  key={t}
                  onClick={() => setTab(t)}
                  className={clsx(
                    "rounded px-2 py-1 text-xs capitalize",
                    tab === t ? "bg-hover font-medium text-fg" : "text-muted hover:text-fg",
                  )}
                >
                  {t}
                </button>
              ))}
            </div>
            {ws.status === "creating" ? (
              <div className="flex flex-1 items-center justify-center gap-2 text-muted">
                <Loader2 size={13} className="animate-spin" /> {cloud ? "Creating cloud sandbox…" : "Creating worktree…"}
              </div>
            ) : (
              <>
                <div className={clsx("min-h-0 flex-1", tab !== "changes" && "hidden")}>
                  {cloud && (cloudReview || savedChanges) ? <CloudRepositoryChanges key={ws.id} workspaceId={ws.id} sessionId={chatId} readOnly={readOnly} /> : <ChangesPanel key={ws.id} workspaceId={ws.id} sessionId={chatId} />}
                </div>
                {/* Terminals stay mounted so switching tabs never loses scrollback. */}
                {!cloud && <div className={clsx("min-h-0 flex-1", tab !== "terminal" && "hidden")}>
                  <TerminalPanel workspaceId={ws.id} visible={tab === "terminal"} />
                </div>}
              </>
            )}
            {tab === "setup" && <SetupLog workspaceId={ws.id} />}
          </section>
        )}
      </div>
    </div>
  );
}

function SetupLog({ workspaceId }: { workspaceId: string }) {
  const log = useStore((s) => s.scriptLog[workspaceId] ?? "");
  const ref = useRef<HTMLPreElement>(null);
  useEffect(() => {
    ref.current?.scrollTo(0, ref.current.scrollHeight);
  }, [log]);
  return (
    <pre ref={ref} className="selectable min-h-0 flex-1 overflow-auto p-3 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap">
      {log}
    </pre>
  );
}
