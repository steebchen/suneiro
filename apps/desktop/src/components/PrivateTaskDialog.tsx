import { useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import { GitBranch, GitCommitHorizontal, GitPullRequest, Loader2, Lock, Search } from "lucide-react";
import { api, type Branch, type OpenPr } from "../lib/api";
import { actions, useStore } from "../lib/store";

const SHA = /^[0-9a-f]{40}$/;
type Tab = "branch" | "pr" | "commit";

/**
 * Web: start a cloud task on a connected private repository. Branches and open pull
 * requests come from the cloud's owner-only ref lookup (names and commit SHAs only;
 * the browser never holds a GitHub token). Pasting a commit SHA stays available as an
 * advanced option. Either way the cloud checks the commit with its own access when
 * the task launches.
 */
export function PrivateTaskDialog({ repoId, onClose }: { repoId: string; onClose: () => void }) {
  const repo = useStore((s) => s.repos.find((r) => r.id === repoId));
  const [tab, setTab] = useState<Tab>("branch");
  const [branches, setBranches] = useState<Branch[] | null>(null);
  const [prs, setPrs] = useState<OpenPr[] | null>(null);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [branch, setBranch] = useState<string | null>(null);
  const [pr, setPr] = useState<number | null>(null);
  const [revision, setRevision] = useState("");
  const [base, setBase] = useState(repo?.defaultBranch ?? "main");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    api.listBranches(repoId).then(
      (list) => {
        if (!live) return;
        setBranches(list);
        setBranch((current) => current ?? list[0]?.name ?? null);
      },
      (e) => {
        if (!live) return;
        setBranches([]);
        setLookupError(e instanceof Error ? e.message : String(e));
        setTab("commit");
      },
    );
    return () => {
      live = false;
    };
  }, [repoId]);
  useEffect(() => {
    if (tab !== "pr" || prs) return;
    let live = true;
    api.openPrs(repoId).then(
      (list) => live && setPrs(list),
      (e) => {
        if (!live) return;
        setPrs([]);
        setLookupError(e instanceof Error ? e.message : String(e));
      },
    );
    return () => {
      live = false;
    };
  }, [tab, prs, repoId]);
  useEffect(() => {
    const key = (event: KeyboardEvent) => event.key === "Escape" && onClose();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);
  const q = query.trim().toLowerCase();
  const shownBranches = useMemo(() => (branches ?? []).filter((b) => !q || b.name.toLowerCase().includes(q)).slice(0, 200), [branches, q]);
  const shownPrs = useMemo(() => (prs ?? []).filter((p) => !q || `${p.number} ${p.title} ${p.headRefName}`.toLowerCase().includes(q)), [prs, q]);
  const sha = revision.trim().toLowerCase();
  const valid = tab === "branch" ? !!branch : tab === "pr" ? pr !== null : SHA.test(sha) && !!base.trim();
  const start = async () => {
    if (!valid || busy) return;
    setBusy(true);
    const ok =
      tab === "commit"
        ? await actions.createCloudTaskAt(repoId, sha, base.trim())
        : await actions.createWorkspaceFrom(repoId, tab === "branch" ? branch : null, tab === "pr" ? pr : null, "cloud");
    setBusy(false);
    if (ok) onClose();
  };
  const loading = tab === "branch" ? branches === null : tab === "pr" ? prs === null : false;
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/30 px-4 pt-20" onMouseDown={onClose}>
      <form
        role="dialog"
        aria-modal="true"
        aria-label="New private repository task"
        className="flex max-h-[75vh] w-full max-w-[540px] flex-col overflow-hidden rounded-xl border border-border bg-elevated text-xs shadow-xl"
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          void start();
        }}
      >
        <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 pt-3 pb-2">
          <Lock size={13} />
          <span className="text-sm font-medium">New task</span>
          <span className="truncate text-muted">{repo?.name}</span>
          <div className="flex-1" />
          <div role="tablist" className="inline-flex rounded-md border border-border p-0.5">
            {(
              [
                ["branch", "Branch", GitBranch],
                ["pr", "Pull request", GitPullRequest],
                ["commit", "Commit", GitCommitHorizontal],
              ] as const
            ).map(([id, label, Icon]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={tab === id}
                onClick={() => {
                  setTab(id);
                  setQuery("");
                }}
                className={clsx("flex items-center gap-1 rounded px-2 py-1", tab === id ? "bg-hover font-medium text-fg" : "text-muted hover:text-fg")}
              >
                <Icon size={12} /> {label}
              </button>
            ))}
          </div>
        </div>
        {tab !== "commit" && (
          <div className="flex items-center gap-2 border-b border-border px-4 py-2">
            <Search size={13} className="text-muted" />
            <input
              autoFocus
              aria-label={tab === "branch" ? "Filter branches" : "Filter pull requests"}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={tab === "branch" ? "Filter branches" : "Filter pull requests by number, title or branch"}
              className="selectable flex-1 bg-transparent py-1 outline-none placeholder:text-faint"
            />
          </div>
        )}
        <div className="min-h-24 flex-1 overflow-y-auto p-1">
          {lookupError && tab !== "commit" && <p className="px-3 py-2 text-danger">{lookupError}</p>}
          {loading ? (
            <div className="flex items-center gap-2 px-3 py-3 text-muted">
              <Loader2 size={13} className="animate-spin" /> Asking Suneiro Cloud…
            </div>
          ) : tab === "branch" ? (
            shownBranches.length ? (
              shownBranches.map((b) => (
                <button
                  key={b.name}
                  type="button"
                  aria-pressed={branch === b.name}
                  onClick={() => setBranch(b.name)}
                  onDoubleClick={() => void start()}
                  className={clsx("flex w-full items-center gap-3 rounded-md px-3 py-1.5 text-left", branch === b.name ? "bg-hover" : "hover:bg-hover/60")}
                >
                  <GitBranch size={13} className="shrink-0 text-muted" />
                  <span className="min-w-0 flex-1 truncate text-[13px]">{b.name}</span>
                  <span className="shrink-0 font-mono text-[11px] text-muted">{b.subject}</span>
                </button>
              ))
            ) : (
              <p className="px-3 py-3 text-muted">{query ? "Nothing matches." : "No branches."}</p>
            )
          ) : tab === "pr" ? (
            shownPrs.length ? (
              shownPrs.map((p) => (
                <button
                  key={p.number}
                  type="button"
                  aria-pressed={pr === p.number}
                  onClick={() => setPr(p.number)}
                  onDoubleClick={() => void start()}
                  className={clsx("flex w-full items-center gap-3 rounded-md px-3 py-1.5 text-left", pr === p.number ? "bg-hover" : "hover:bg-hover/60")}
                >
                  <GitPullRequest size={13} className="shrink-0 text-muted" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px]">
                      #{p.number} {p.title}
                    </div>
                    <div className="truncate text-[11px] text-muted">
                      {p.headRefName} → {p.baseRefName}
                    </div>
                  </div>
                  {(p.isDraft || p.isCrossRepository) && <span className="shrink-0 rounded border border-border px-1.5 text-[10px] text-muted">{p.isCrossRepository ? "fork" : "draft"}</span>}
                </button>
              ))
            ) : (
              <p className="px-3 py-3 text-muted">{query ? "Nothing matches." : "No open pull requests."}</p>
            )
          ) : (
            <div className="space-y-3 px-3 py-2">
              <p className="text-muted">Advanced: start from an exact commit. Suneiro Cloud checks it with its own access when the task launches.</p>
              <label className="block text-muted">
                Commit SHA
                <input
                  autoFocus
                  aria-label="Commit SHA"
                  value={revision}
                  onChange={(e) => setRevision(e.target.value)}
                  spellCheck={false}
                  autoComplete="off"
                  placeholder="40-character commit SHA"
                  className="selectable mt-1 w-full rounded border border-border bg-bg p-2 font-mono text-fg"
                />
              </label>
              <label className="block text-muted">
                Base branch for pull requests
                <input aria-label="Base branch" value={base} onChange={(e) => setBase(e.target.value)} spellCheck={false} maxLength={250} className="selectable mt-1 w-full rounded border border-border bg-bg p-2 text-fg" />
              </label>
              {revision.trim() && !SHA.test(sha) && <p className="text-danger">Use the full 40-character commit SHA.</p>}
              {lookupError && <p className="text-muted">{lookupError}</p>}
            </div>
          )}
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-4 py-2">
          <span className="mr-auto text-muted">Runs in Suneiro Cloud. No GitHub token reaches this browser.</span>
          <button type="button" onClick={onClose} className="rounded px-3 py-1.5 hover:bg-hover">
            Cancel
          </button>
          <button disabled={!valid || busy} className="flex items-center gap-1.5 rounded bg-accent px-3 py-1.5 text-accent-fg disabled:opacity-50">
            {busy && <Loader2 size={12} className="animate-spin" />} Start task
          </button>
        </div>
      </form>
    </div>
  );
}
