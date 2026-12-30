import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { ArrowDownToLine, Folder, FolderOpen, Globe, Loader2, Lock } from "lucide-react";
import { api, type GithubRepository } from "../lib/api";
import { actions, useStore } from "../lib/store";
import { pickRepo } from "../App";
import { useConductorPending } from "./ConductorImport";
import { IS_WEB } from "../lib/platform";
import { PRIVATE_REPOSITORIES_UNAVAILABLE } from "../lib/web/github";

const tilde = (p: string) => p.replace(/^\/Users\/[^/]+/, "~");

/**
 * "Add repository": open a folder, clone from GitHub, or pick one of the
 * repos you recently used with Claude Code / Codex.
 */
export function AddRepoMenu({ trigger, align = "left" }: { trigger: (open: () => void) => ReactNode; align?: "left" | "right" | "center" }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLSpanElement>(null);
  return (
    <>
      <span ref={anchor} className="inline-flex">
        {trigger(() => {
          setOpen(true);
          void actions.loadRecents();
        })}
      </span>
      {open && anchor.current && <Popover anchor={anchor.current} align={align} onClose={() => setOpen(false)} />}
    </>
  );
}

const row = "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] hover:bg-hover";

/** Web: the way to a private repository, or that there is none. Says nothing before the service has answered once. */
export function PrivateRepositoryRow({ onClose }: { onClose: () => void }) {
  const known = useStore((s) => Object.keys(s.cloudFeatures).length > 0);
  const available = useStore((s) => s.cloudRepositoryPolicy.privateAvailable);
  if (!known) return null;
  if (!available)
    return (
      <p className="flex items-center gap-2.5 px-2.5 py-2 text-xs text-muted">
        <Lock size={14} className="shrink-0" /> {PRIVATE_REPOSITORIES_UNAVAILABLE}
      </p>
    );
  return (
    <button
      className={clsx(row, "text-xs")}
      onClick={() => {
        onClose();
        actions.openSettings(true);
      }}
    >
      <Lock size={14} className="shrink-0 text-muted" /> Private repository? Give access on GitHub
    </button>
  );
}

/** Repositories that the GitHub CLI's login can open, own and organizations', filtered by what is typed. */
function GithubRepositories({ query, busy, onPick }: { query: string; busy: boolean; onPick: (name: string) => void }) {
  const [all, setAll] = useState<GithubRepository[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let shown = true;
    api.githubRepositories().then((list) => shown && setAll(list), (e) => shown && setError(String(e)));
    return () => {
      shown = false;
    };
  }, []);
  if (error) return <p role="alert" className="px-2.5 py-2 text-xs break-words whitespace-pre-line text-muted">{error}</p>;
  if (!all)
    return (
      <p role="status" className="flex items-center gap-2 px-2.5 py-2 text-xs text-muted">
        <Loader2 size={12} className="animate-spin" /> Loading your repositories…
      </p>
    );
  const typed = query.trim().toLowerCase();
  const found = all.filter((r) => r.name.toLowerCase().includes(typed)).slice(0, 50);
  if (!found.length) return <p className="px-2.5 py-2 text-xs text-muted">{typed ? "Not in your list. Clone tries it anyway." : "GitHub lists no repositories for your account."}</p>;
  return (
    <div role="group" aria-label="Your GitHub repositories" className="max-h-64 overflow-y-auto">
      {found.map((r) => (
        <button key={r.name} disabled={busy} onClick={() => onPick(r.name)} title={r.description ?? r.name} className={clsx(row, "py-1.5 text-xs disabled:opacity-50")}>
          {r.private ? <Lock size={13} aria-label="Private" className="shrink-0 text-faint" /> : <Globe size={13} aria-label="Public" className="shrink-0 text-faint" />}
          <span className="min-w-0 flex-1 truncate">{r.name}</span>
          {(r.archived || !r.canPush) && <span className="shrink-0 text-[11px] text-muted">{r.archived ? "Archived" : "Read only"}</span>}
        </button>
      ))}
    </div>
  );
}

function Popover({ anchor, align, onClose }: { anchor: HTMLElement; align: "left" | "right" | "center"; onClose: () => void }) {
  const recents = useStore((s) => s.recents);
  const conductor = useStore((s) => !!s.conductor?.detected);
  const pending = useConductorPending();
  // The web app adds public GitHub repositories only (no folders, recents or imports).
  const [cloning, setCloning] = useState(IS_WEB);
  const [spec, setSpec] = useState("");
  const [busy, setBusy] = useState(false);
  const [active, setActive] = useState(-1);
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: 0, top: 0 });

  useLayoutEffect(() => {
    const r = anchor.getBoundingClientRect();
    const width = 340;
    const left = align === "right" ? r.right - width : align === "center" ? r.left + r.width / 2 - width / 2 : r.left;
    setPos({ left: Math.max(8, Math.min(left, window.innerWidth - width - 8)), top: r.bottom + 6 });
  }, [anchor, align]);

  useEffect(() => {
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && onClose();
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", key);
    };
  }, [onClose]);

  const add = (path: string) => {
    onClose();
    void actions.addRepo(path);
  };

  const clone = async (name = spec.trim()) => {
    if (!name || busy) return;
    setBusy(true);
    const ok = await actions.cloneRepo(name);
    setBusy(false);
    if (ok) onClose();
  };

  return createPortal(
    <div
      ref={ref}
      style={pos}
      className="fixed z-50 w-[340px] rounded-xl border border-border bg-elevated p-1.5 shadow-2xl"
      onKeyDown={(e) => {
        if (cloning) return;
        if (e.key === "ArrowDown") setActive((a) => Math.min(recents.length - 1, a + 1));
        else if (e.key === "ArrowUp") setActive((a) => Math.max(0, a - 1));
        else if (e.key === "Enter" && recents[active]) add(recents[active].path);
      }}
      tabIndex={-1}
    >
      {IS_WEB ? (
        <div className="px-2.5 pt-1.5 pb-0.5 text-[11px] text-muted">Public GitHub repository for cloud tasks</div>
      ) : (
        <button
          className={row}
          onClick={() => {
            onClose();
            void pickRepo();
          }}
        >
          <FolderOpen size={15} className="text-muted" /> Open project…
        </button>
      )}
      {cloning ? (
        <>
        <div className="flex items-center gap-2 px-2.5 py-1.5">
          <Globe size={15} className="shrink-0 text-muted" />
          <input
            autoFocus
            value={spec}
            onChange={(e) => setSpec(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void clone();
              if (e.key === "Escape") (IS_WEB ? onClose() : setCloning(false));
            }}
            placeholder={IS_WEB ? "owner/repo or URL" : "Search yours, or owner/repo or URL"}
            disabled={busy}
            className="selectable min-w-0 flex-1 rounded-md border border-border bg-bg px-2 py-1 text-[13px] outline-none focus:border-accent"
          />
          <button
            onClick={() => void clone()}
            disabled={busy || !spec.trim()}
            className="flex items-center gap-1 rounded-md bg-accent px-2.5 py-1 text-xs font-medium text-accent-fg disabled:opacity-50"
          >
            {busy && <Loader2 size={11} className="animate-spin" />}
            {IS_WEB ? (busy ? "Adding" : "Add") : busy ? "Cloning" : "Clone"}
          </button>
        </div>
        {IS_WEB ? (
          <PrivateRepositoryRow onClose={onClose} />
        ) : (
          <GithubRepositories
            query={spec}
            busy={busy}
            onPick={(name) => {
              setSpec(name);
              void clone(name);
            }}
          />
        )}
        </>
      ) : (
        <button className={row} onClick={() => setCloning(true)}>
          <Globe size={15} className="text-muted" /> Clone from GitHub…
        </button>
      )}
      {conductor && !IS_WEB && (
        <button
          className={row}
          onClick={() => {
            onClose();
            actions.openConductorImport();
          }}
        >
          <ArrowDownToLine size={15} className="text-muted" /> Import from Conductor…
          {pending > 0 && <span className="ml-auto text-[11px] text-muted">{pending}</span>}
        </button>
      )}
      {recents.length > 0 && !IS_WEB && (
        <>
          <div className="mx-1 my-1.5 h-px bg-border" />
          <div className="px-2.5 pt-0.5 pb-1 text-[11px] text-muted" title="Repositories you recently used with Claude Code or Codex">
            Recents
          </div>
          {recents.map((r, i) => (
            <button
              key={r.path}
              onClick={() => add(r.path)}
              onMouseEnter={() => setActive(i)}
              className={clsx(row, "py-1.5 text-xs", i === active && "bg-hover")}
              title={r.path}
            >
              <Folder size={14} className="shrink-0 text-faint" />
              <span className="truncate">{tilde(r.path)}</span>
            </button>
          ))}
        </>
      )}
    </div>,
    document.body,
  );
}
