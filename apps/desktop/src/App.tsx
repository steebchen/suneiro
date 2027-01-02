import { useEffect, useState } from "react";
import clsx from "clsx";
import { FolderPlus, Menu as MenuIcon } from "lucide-react";
import { actions, inMainList, startBadgeSync, toast, useStore } from "./lib/store";
import { CommandPalette } from "./components/CommandPalette";
import { AddRepoMenu } from "./components/AddRepoMenu";
import { PR_TAB } from "./components/PrView";
import { api } from "./lib/api";
import { BrandMark } from "./components/BrandMark";
import { Sidebar } from "./components/Sidebar";
import { WorkspaceView } from "./components/WorkspaceView";
import { ArchiveMessage, FirstArchiveDialog, RemoveRepositoryDialog } from "./components/ArchiveMessages";
import { Toast } from "./components/Toast";
import { UpdateToast } from "./components/UpdateToast";
import type { UpdateStatus } from "./lib/api";
import { Settings } from "./components/Settings";
import { Welcome } from "./components/Welcome";
import { Home } from "./components/Home";
import { RootView } from "./components/RootChat";
import { CloudRootView } from "./components/CloudRoot";
import { RootMemoryPage } from "./components/RootMemory";
import { SchedulesPage } from "./components/Schedules";
import { Insights } from "./components/Insights";
import { NewWorkspaceDialog } from "./components/NewWorkspaceDialog";
import { ConductorHint, ConductorImportDialog } from "./components/ConductorImport";
import { Shortcuts } from "./components/Shortcuts";
import { NewTaskDialog } from "./components/CloudSettings";
import { isCloudWorkspace } from "./lib/cloud";
import { IS_WEB, platform } from "./lib/platform";
import { WaitingLine } from "./components/TaskLine";
import { startWaiting } from "./lib/web/waiting";
import { DesktopNudge } from "./components/DesktopNudge";
import { SignInNotice } from "./components/SignInNotice";
import { WebSignIn } from "./components/WebSignIn";
import { TaskAddress } from "./components/TaskAddress";
import { WebSignOut } from "./components/WebSignOut";
import { Connecting } from "./components/Connecting";
import { WebStartProblem } from "./components/WebStartProblem";
import { PrivateTaskDialog } from "./components/PrivateTaskDialog";
import { AccountPage } from "./components/WebAccountPage";
import { BillingPage, PlanGate } from "./components/WebBilling";
import { DeleteChatDialog } from "./components/DeleteChat";
import { openingAtStart } from "./lib/web/address";
import { resumeBilling } from "./lib/web/billing";
import { startChatSync } from "./lib/web/chatSync";
import { useDeleteChat } from "./lib/web/deleteChat";
import { useSignOut } from "./lib/web/signOut";
import { resumeConsentReturn } from "./lib/web/consentReturn";
import { guardDrops } from "./lib/web/drops";

export async function pickRepo() {
      if (IS_WEB) return;
      const path = await platform.pickDirectory({ title: "Choose a git repository" });
      if (typeof path === "string") await actions.addRepo(path);
}

/** Where a new workspace goes when none is open. */
const firstRepo = (s: ReturnType<typeof useStore.getState>) => s.repos.find((r) => !r.unavailable)?.id;

/** Handle a command from the native menu or a keyboard shortcut. */
type Toggle = (open: boolean | ((o: boolean) => boolean)) => void;

function runCommand(id: string, setPalette: Toggle, setShortcuts?: Toggle) {
  const s = useStore.getState();
  const ws = s.workspaces.find((w) => w.id === s.selectedWorkspace);
  switch (id) {
    case "settings":
      return actions.openSettings(true);
    case "check-updates":
      toast("Checking for updates…", "info");
      return void api
        .checkForUpdates()
        .then((update) => {
          // Asking again brings back a dismissed update.
          useStore.setState({ update, updateDismissed: null });
          if (!update.version) toast("Suneiro is up to date", "info");
        })
        .catch((e) => toast(`Update check failed: ${e}`));
    case "palette":
      return setPalette((o) => !o);
    case "shortcuts":
      return setShortcuts?.((o) => !o);
    case "new-workspace": {
      const repoId = ws?.repoId ?? firstRepo(s);
      if (repoId) void actions.createWorkspace(repoId);
      return;
    }
    case "import-conductor":
      return actions.openConductorImport();
    case "new-workspace-from": {
      const repoId = ws?.repoId ?? firstRepo(s);
      if (repoId) actions.openNewFrom(repoId);
      return;
    }
    case "new-chat": {
      if (!ws || s.page !== "workspace") return;
      void actions.newChat(ws.id);
      return;
    }
    case "close-chat": {
      const sid = ws && s.selectedSession[ws.id];
      if (ws && sid && sid !== PR_TAB && s.page === "workspace") void actions.closeSession(ws.id, sid);
      return;
    }
  }
}

/** ⌘⇧[ / ⌘⇧]: previous / next chat in the current workspace. */
function cycleChat(dir: number) {
  const s = useStore.getState();
  const ws = s.selectedWorkspace;
  const list = ws ? (s.sessions[ws] ?? []) : [];
  if (!ws || list.length < 2) return;
  const i = list.findIndex((x) => x.id === s.selectedSession[ws]);
  const next = list[(i + dir + list.length) % list.length];
  actions.selectSession(ws, next.id);
}

/** Reads everything; on the web then goes on where the user was. After a failed try that waits for the next one. */
async function start() {
  if ((await actions.init(IS_WEB ? openingAtStart : undefined)) && IS_WEB) await resumeConsentReturn().then(resumeBilling);
}

/** Web, Try again: first the session, if Suneiro Cloud hasn't said yet whether there is one. */
async function retryStart() {
  await api.cloudResume();
  await start();
}

export function App() {
  const ready = useStore((s) => s.ready);
  const startProblem = useStore((s) => s.startProblem);
  const selected = useStore((s) => s.selectedWorkspace);
  const hasRepos = useStore((s) => s.repos.length > 0);
  const page = useStore((s) => s.page);
  const [palette, setPalette] = useState(false);
  const [shortcuts, setShortcuts] = useState(false);
  const newFromRepo = useStore((s) => s.newFromRepo);
  const conductorImport = useStore((s) => s.conductorImport);
  const newTaskRepo = useStore((s) => s.newTaskRepo);
  const cloudConnected = useStore((s) => s.cloudAccount?.connected ?? false);
  const signOut = useSignOut((s) => s.state);
  const deleting = useDeleteChat((s) => s.target);
  const asksArchive = useStore((s) => s.archiveAsk !== null);
  const asksRemoval = useStore((s) => s.removeAsk !== null);
  // Web on a narrow screen: the sidebar is a drawer behind the menu button.
  const [drawer, setDrawer] = useState(false);
  useEffect(() => setDrawer(false), [page, selected]);

  useEffect(() => {
    void start();
    startBadgeSync();
    // Native menu items (Settings…, New Chat, Close Chat, …).
    const unlisten = platform.onMenu((id) => runCommand(id, setPalette, setShortcuts));
    const unlistenUpdate = platform.onUpdate((update: UpdateStatus) => useStore.setState({ update }));
    const stopSync = IS_WEB ? startChatSync() : undefined;
    const stopWaiting = IS_WEB ? startWaiting() : undefined;
    const stopDrops = IS_WEB ? guardDrops(window) : undefined;
    return () => {
      stopDrops?.();
      stopWaiting?.();
      stopSync?.();
      unlisten();
      unlistenUpdate();
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.metaKey) return;
      const s = useStore.getState();
      const shortcut: Record<string, string> = { ",": "settings", k: "palette", t: "new-chat", w: "close-chat", "/": "shortcuts" };
      if (!e.shiftKey && shortcut[e.key]) {
        e.preventDefault();
        runCommand(shortcut[e.key], setPalette, setShortcuts);
      } else if (e.shiftKey && (e.key === "[" || e.key === "]" || e.key === "{" || e.key === "}")) {
        e.preventDefault();
        cycleChat(e.key === "[" || e.key === "{" ? -1 : 1);
      } else if (e.key === "o" && !e.shiftKey) {
        const ws = s.workspaces.find((w) => w.id === s.selectedWorkspace);
        if (ws && s.page === "workspace") {
          e.preventDefault();
          if (isCloudWorkspace(ws)) { toast("Local editors are unavailable for cloud tasks.", "info"); return; }
          void api.openPath(ws.path, s.settings?.editor || undefined).catch((err) => toast(String(err)));
        }
      } else if (e.key === "0" && !e.shiftKey && !IS_WEB) {
        e.preventDefault();
        actions.openRoot();
      } else if (e.key >= "1" && e.key <= "9") {
        const ws = s.workspaces.filter((w) => inMainList(s, w))[Number(e.key) - 1];
        if (ws) {
          e.preventDefault();
          actions.selectWorkspace(ws.id);
        }
      } else if (e.key === "n" && !e.shiftKey) {
        const ws = s.workspaces.find((w) => w.id === s.selectedWorkspace);
        const repoId = ws?.repoId ?? firstRepo(s);
        if (repoId) {
          e.preventDefault();
          void actions.createWorkspace(repoId);
        }
      } else if (e.key.toLowerCase() === "n" && e.shiftKey) {
        e.preventDefault();
        runCommand("new-workspace-from", setPalette);
      } else if (e.key === "o" && e.shiftKey) {
        e.preventDefault();
        void pickRepo();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (!ready) return IS_WEB ? <Connecting /> : <div className="h-full" data-tauri-drag-region />;
  if (IS_WEB && signOut) return <WebSignOut failed={signOut === "failed"} />;
  if (startProblem) return <WebStartProblem text={startProblem} onRetry={retryStart} />;
  if (IS_WEB && !cloudConnected) return <WebSignIn />;

  return (
    <div className="flex h-full flex-col">
    {IS_WEB && <WaitingLine />}
    {IS_WEB && <SignInNotice />}
    {IS_WEB && <DesktopNudge />}
    {IS_WEB && (
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border bg-panel px-2 md:hidden">
        <button type="button" aria-label="Open navigation" aria-expanded={drawer} onClick={() => setDrawer(true)} className="rounded-md p-2.5 text-muted hover:bg-hover hover:text-fg">
          <MenuIcon size={18} />
        </button>
        <BrandMark size={20} className="text-fg" />
        <span className="suneiro-wordmark text-sm">Suneiro</span>
      </div>
    )}
    <div className="flex min-h-0 flex-1">
      {IS_WEB && drawer && <div data-testid="drawer-backdrop" className="fixed inset-0 z-30 bg-black/40 md:hidden" onClick={() => setDrawer(false)} />}
      <Sidebar drawer={drawer} onNavigate={() => setDrawer(false)} />
      <main className="flex min-w-0 flex-1 flex-col outline-none">
        {page === "settings" ? (
          <Settings />
        ) : page === "home" ? (
          <Home />
        ) : IS_WEB && page === "task" ? (
          <TaskAddress />
        ) : IS_WEB && page === "billing" ? (
          <BillingPage />
        ) : IS_WEB && page === "account" ? (
          <AccountPage />
        ) : IS_WEB && page === "schedules" ? (
          <SchedulesPage />
        ) : IS_WEB && page === "rootMemory" ? (
          <RootMemoryPage />
        ) : page === "root" ? (
          <RootView />
        ) : !IS_WEB && page === "cloudRoot" ? (
          <CloudRootView />
        ) : page === "insights" ? (
          <Insights />
        ) : selected ? (
          <WorkspaceView key={selected} workspaceId={selected} />
        ) : !IS_WEB && !hasRepos ? (
          <Welcome />
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-3" data-tauri-drag-region>
            <BrandMark size={64} className="mb-3 text-fg" />
            <div className="text-lg font-medium">{hasRepos ? "No task open" : "Welcome to Suneiro"}</div>
            <div className="max-w-sm text-center text-muted">
              {IS_WEB
                ? "Run coding tasks in Suneiro Cloud on your GitHub repositories."
                : "Start a task with + next to a repository. Choose Cloud to run it in Suneiro Cloud, or This Mac to run it on your Mac."}
            </div>
            <AddRepoMenu
              align="center"
              trigger={(open) => (
                <button onClick={open} className="mt-2 flex items-center gap-2 rounded-md bg-accent px-3 py-1.5 font-medium text-accent-fg">
                                      <FolderPlus size={14} /> {IS_WEB ? "Add GitHub repository" : "Add repository"}
                </button>
              )}
            />
            {IS_WEB && <PlanGate where="dialog" className="mx-4 mt-2 max-w-lg" />}
            {!IS_WEB && <ConductorHint className="mt-4 w-full max-w-lg" />}
          </div>
        )}
      </main>
      <div className={clsx("fixed right-4 bottom-4 z-50 flex flex-col items-end gap-2", IS_WEB && "max-md:top-28 max-md:bottom-auto max-md:left-4")}>
        <UpdateToast />
        <Toast />
        <ArchiveMessage />
      </div>
      {palette && <CommandPalette onClose={() => setPalette(false)} onShortcuts={() => setShortcuts(true)} />}
      {shortcuts && <Shortcuts onClose={() => setShortcuts(false)} />}
      {newTaskRepo && (IS_WEB ? page !== "billing" && page !== "account" && <PrivateTaskDialog repoId={newTaskRepo} onClose={actions.closeNewTask} /> : <NewTaskDialog repoId={newTaskRepo} onClose={actions.closeNewTask} />)}
      {asksArchive && <FirstArchiveDialog />}
      {asksRemoval && <RemoveRepositoryDialog />}
      {IS_WEB && deleting && <DeleteChatDialog key={deleting.workspaceId} target={deleting} />}
      {newFromRepo && <NewWorkspaceDialog repoId={newFromRepo} onClose={() => actions.openNewFrom(null)} />}
      {conductorImport && <ConductorImportDialog onClose={() => actions.openConductorImport(false)} />}
    </div>
    </div>
  );
}
