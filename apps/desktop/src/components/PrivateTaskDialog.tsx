import { useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import { GitBranch, GitCommitHorizontal, GitPullRequest, Loader2, Lock, Search } from "lucide-react";
import { api, type PrivateRefs } from "../lib/api";
import { customerText } from "../lib/plans";
import { actions, useStore } from "../lib/store";
import { PlanGate } from "./WebBilling";
import { FORK_PR_REFUSED, revealInvisible } from "../lib/web/cloudOps";

const SHA = /^[0-9a-f]{40}$/;
type Tab = "branch" | "pr" | "commit";
/** The cloud lists at most 10 pages (1,000 branches or 500 pull requests). */
const MAX_PAGES = 10;
const EMPTY: PrivateRefs = { defaultBranch: null, branches: [], pulls: [], pages: 0, more: false };

/**
 * Web: start a cloud task on a connected private repository. Branches and open pull
 * requests come from the cloud's owner-only ref lookup (names and commit SHAs only;
 * the browser never holds a GitHub token). The task starts from exactly the head shown
 * here; if it moved meanwhile, the start is refused and the list reloads. A fork's pull
 * request is listed but can't be picked. Pasting a commit SHA stays an advanced option.
 * `addTo`: the chat of a task that hasn't started, which gets this repository too.
 */
export function PrivateTaskDialog({ repoId, onClose, addTo }: { repoId: string; onClose: () => void; addTo?: string }) {
  const repo = useStore((s) => s.repos.find((r) => r.id === repoId));
  const [tab, setTab] = useState<Tab>("branch");
  const [branches, setBranches] = useState<PrivateRefs | null>(null);
  const [prs, setPrs] = useState<PrivateRefs | null>(null);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [query, setQuery] = useState("");
  const [branch, setBranch] = useState<{ name: string; sha: string } | null>(null);
  const [pr, setPr] = useState<{ number: number; sha: string } | null>(null);
  const [revision, setRevision] = useState("");
  const [typedBase, setBase] = useState<string | null>(null);
  const base = typedBase ?? (branches?.defaultBranch || repo?.defaultBranch || "");
  const [busy, setBusy] = useState(false);
  const closed = useStore((s) => s.cloudTasksClosed);
  const load = async (kind: "branches" | "pulls", pages?: number) => {
    try {
      const refs = await api.privateRepositoryRefs(repoId, kind, pages);
      setLookupError(null);
      if (kind === "branches") {
        setBranches(refs);
        // Keep a pick only if it is still at the head that was shown; else the default branch.
        setBranch((current) => {
          const kept = current && refs.branches.find((b) => b.name === current.name && b.sha === current.sha);
          if (kept) return current;
          const first = refs.branches.find((b) => b.name === refs.defaultBranch) ?? refs.branches[0];
          return first ? { name: first.name, sha: first.sha } : null;
        });
      } else {
        setPrs(refs);
        setPr((current) => (current && refs.pulls.some((p) => p.number === current.number && p.headSha === current.sha && !p.crossRepository) ? current : null));
      }
    } catch (e) {
      if (kind === "branches") setBranches(EMPTY);
      else setPrs(EMPTY);
      setLookupError(customerText(e instanceof Error ? e.message : String(e)));
      if (kind === "branches") setTab("commit");
    }
  };
  useEffect(() => {
    void load("branches");
  }, [repoId]);
  useEffect(() => {
    if (tab === "pr" && !prs) void load("pulls");
  }, [tab, prs, repoId]);
  useEffect(() => {
    const key = (event: KeyboardEvent) => event.key === "Escape" && onClose();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);
  const q = query.trim().toLowerCase();
  const shownPrs = useMemo(() => (prs?.pulls ?? []).filter((p) => !q || `${p.number} ${p.title} ${p.headRef}`.toLowerCase().includes(q)), [prs, q]);
  const sha = revision.trim().toLowerCase();
  const valid = tab === "branch" ? !!branch : tab === "pr" ? pr !== null : SHA.test(sha) && !!base.trim();
  const start = async () => {
    if (!valid || busy || closed) return;
    setBusy(true);
    const ok = addTo !== undefined
      ? await actions.addTaskRepository(addTo, repoId, tab === "commit" ? base.trim() : tab === "branch" ? branch!.name : null, tab === "pr" ? pr!.number : null, tab === "commit" ? sha : null, tab === "commit" ? null : tab === "branch" ? branch!.sha : pr!.sha)
      : tab === "commit"
        ? await actions.createCloudTaskAt(repoId, sha, base.trim())
        : tab === "branch"
          ? await actions.createCloudTaskFrom(repoId, branch!.name, null, branch!.sha)
          : await actions.createCloudTaskFrom(repoId, null, pr!.number, pr!.sha);
    setBusy(false);
    if (ok) onClose();
    // Refused (for example, the head moved): show the current heads so the user can pick again.
    else if (tab !== "commit") void load(tab === "branch" ? "branches" : "pulls", (tab === "branch" ? branches : prs)?.pages);
  };
  const current = tab === "branch" ? branches : tab === "pr" ? prs : null;
  const loadMore = async () => {
    if (!current || loadingMore) return;
    setLoadingMore(true);
    await load(tab === "branch" ? "branches" : "pulls", Math.min(MAX_PAGES, current.pages + 3));
    setLoadingMore(false);
  };
  const loading = tab === "branch" ? branches === null : tab === "pr" ? prs === null : false;
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/30 px-4 pt-20" onMouseDown={onClose}>
      <form
        role="dialog"
        aria-modal="true"
        aria-label={addTo ? "Add private repository" : "New private repository task"}
        className="flex max-h-[75vh] w-full max-w-[540px] flex-col overflow-hidden rounded-xl border border-border bg-elevated text-xs shadow-xl"
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          void start();
        }}
      >
        <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 pt-3 pb-2">
          <Lock size={13} />
          <span className="text-sm font-medium">{addTo ? "Add repository" : "New task"}</span>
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
            <BranchRows refs={branches ?? EMPTY} query={query} selected={branch?.name ?? null} onPick={setBranch} onStart={() => void start()} />
          ) : tab === "pr" ? (
            shownPrs.length ? (
              shownPrs.map((p) => (
                <button
                  key={p.number}
                  type="button"
                  disabled={p.crossRepository}
                  aria-pressed={pr?.number === p.number}
                  onClick={() => !p.crossRepository && setPr({ number: p.number, sha: p.headSha })}
                  onDoubleClick={() => !p.crossRepository && void start()}
                  className={clsx(
                    "flex w-full items-center gap-3 rounded-md px-3 py-1.5 text-left",
                    p.crossRepository ? "cursor-not-allowed opacity-60" : pr?.number === p.number ? "bg-hover" : "hover:bg-hover/60",
                  )}
                >
                  <GitPullRequest size={13} className="shrink-0 text-muted" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px]">
                      #{p.number} {p.title}
                    </div>
                    <div className="truncate text-[11px] text-muted">
                      {p.crossRepository ? FORK_PR_REFUSED : `${revealInvisible(p.headRef)} → ${revealInvisible(p.baseRef)} · ${p.headSha.slice(0, 12)}`}
                    </div>
                  </div>
                  {(p.draft || p.crossRepository) && <span className="shrink-0 rounded border border-border px-1.5 text-[10px] text-muted">{p.crossRepository ? "fork" : "draft"}</span>}
                </button>
              ))
            ) : (
              <p className="px-3 py-3 text-muted">{query ? "Nothing matches." : "No open pull requests."}</p>
            )
          ) : (
            <div className="space-y-3 px-3 py-2">
              <p className="text-muted">Advanced: start from an exact commit. Suneiro Cloud checks it with its own access before the task starts.</p>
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
          {current && !loading && tab !== "commit" && <RefsNotice refs={current} kind={tab === "branch" ? "branches" : "pulls"} loadingMore={loadingMore} onLoadMore={() => void loadMore()} />}
        </div>
        <PlanGate where="dialog" className="mx-3 mb-2" />
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-4 py-2">
          <span className="mr-auto text-muted">
            {tab === "branch" && branch ? `Starts at ${branch.sha.slice(0, 12)}.` : tab === "pr" && pr ? `Starts at ${pr.sha.slice(0, 12)}.` : "Runs in Suneiro Cloud."} No GitHub token reaches this browser.
          </span>
          <button type="button" onClick={onClose} className="rounded px-3 py-1.5 hover:bg-hover">
            Cancel
          </button>
          <button disabled={!valid || busy || closed} className="flex items-center gap-1.5 rounded bg-accent px-3 py-1.5 text-accent-fg disabled:opacity-50">
            {busy && <Loader2 size={12} className="animate-spin" />} {addTo ? "Add repository" : "Start task"}
          </button>
        </div>
      </form>
    </div>
  );
}

/** Every loaded branch that matches the filter, default branch first. Nothing loaded is left undrawn. */
export function BranchRows({ refs, query, selected, onPick, onStart }: { refs: PrivateRefs; query: string; selected: string | null; onPick: (branch: { name: string; sha: string }) => void; onStart: () => void }) {
  const q = query.trim().toLowerCase();
  const rows = useMemo(() => {
    const first = (b: { name: string }) => (b.name === refs.defaultBranch ? 0 : 1);
    return [...refs.branches].sort((a, b) => first(a) - first(b) || a.name.localeCompare(b.name)).filter((b) => !q || b.name.toLowerCase().includes(q));
  }, [refs, q]);
  if (!rows.length) return <p className="px-3 py-3 text-muted">{q ? "Nothing matches." : "No branches."}</p>;
  return (
    <>
      {rows.map((b) => (
        <button
          key={b.name}
          type="button"
          data-branch-row=""
          aria-pressed={selected === b.name}
          onClick={() => onPick({ name: b.name, sha: b.sha })}
          onDoubleClick={onStart}
          className={clsx("flex w-full items-center gap-3 rounded-md px-3 py-1.5 text-left", selected === b.name ? "bg-hover" : "hover:bg-hover/60")}
        >
          <GitBranch size={13} className="shrink-0 text-muted" />
          <span className="min-w-0 flex-1 truncate text-[13px]">{revealInvisible(b.name)}</span>
          <span className="shrink-0 font-mono text-[11px] text-muted">{b.name === refs.defaultBranch ? `default · ${b.sha.slice(0, 12)}` : b.sha.slice(0, 12)}</span>
        </button>
      ))}
    </>
  );
}

/**
 * Says when the repository has more than was loaded. Every loaded entry is drawn, so the
 * count here is the number of rows the list holds.
 */
export function RefsNotice({ refs, kind, loadingMore, onLoadMore }: { refs: PrivateRefs; kind: "branches" | "pulls"; loadingMore: boolean; onLoadMore: () => void }) {
  if (!refs.more) return null;
  const count = kind === "branches" ? refs.branches.length : refs.pulls.length;
  const noun = kind === "branches" ? "branches" : "pull requests";
  return (
    <div role="status" className="flex flex-wrap items-center gap-2 px-3 py-2 text-muted">
      <span>
        Showing the first {count} {noun}. {refs.pages < MAX_PAGES ? "Filter, or load more." : "Filter, or start from a commit SHA for the rest."}
      </span>
      {refs.pages < MAX_PAGES && (
        <button type="button" onClick={onLoadMore} disabled={loadingMore} className="flex items-center gap-1 rounded border border-border px-2 py-0.5 text-fg hover:bg-hover disabled:opacity-50">
          {loadingMore && <Loader2 size={11} className="animate-spin" />} Load more
        </button>
      )}
    </div>
  );
}

