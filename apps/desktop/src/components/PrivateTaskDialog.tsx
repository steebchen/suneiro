import { useEffect, useState } from "react";
import { Loader2, Lock } from "lucide-react";
import { actions, useStore } from "../lib/store";

const SHA = /^[0-9a-f]{40}$/;

/**
 * Web: start a cloud task on a connected private repository. The browser holds no
 * GitHub credential, so it cannot look up a branch head; the user names the commit
 * and the cloud verifies it with its own scoped grant when the task starts.
 */
export function PrivateTaskDialog({ repoId, onClose }: { repoId: string; onClose: () => void }) {
  const repo = useStore((s) => s.repos.find((r) => r.id === repoId));
  const [revision, setRevision] = useState("");
  const [base, setBase] = useState(repo?.defaultBranch ?? "main");
  const [busy, setBusy] = useState(false);
  const sha = revision.trim().toLowerCase();
  const valid = SHA.test(sha) && !!base.trim();
  useEffect(() => {
    const key = (event: KeyboardEvent) => event.key === "Escape" && onClose();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);
  const commits = repo ? `${repo.path.replace(/\/+$/, "")}/commits` : null;
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/30 px-4 pt-24" onMouseDown={onClose}>
      <form
        role="dialog"
        aria-modal="true"
        aria-label="New private repository task"
        className="w-full max-w-[460px] space-y-3 rounded-xl border border-border bg-elevated p-4 text-xs shadow-xl"
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          if (!valid || busy) return;
          setBusy(true);
          void actions.createCloudTaskAt(repoId, sha, base.trim()).then((ok) => {
            setBusy(false);
            if (ok) onClose();
          });
        }}
      >
        <div className="flex items-center gap-2 text-sm font-medium">
          <Lock size={14} /> New task on {repo?.name ?? "private repository"}
        </div>
        <p className="text-muted">
          This repository is private. The web app never holds a GitHub token, so it cannot read branch heads. Paste the commit to start from; Suneiro Cloud checks it with its own access before the task starts.
          {commits && (
            <>
              {" "}
              <a className="text-accent underline" href={commits} target="_blank" rel="noreferrer">
                Latest commits on GitHub
              </a>
            </>
          )}
        </p>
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
          <input
            aria-label="Base branch"
            value={base}
            onChange={(e) => setBase(e.target.value)}
            spellCheck={false}
            maxLength={250}
            className="selectable mt-1 w-full rounded border border-border bg-bg p-2 text-fg"
          />
        </label>
        {revision.trim() && !SHA.test(sha) && <p className="text-danger">Use the full 40-character commit SHA.</p>}
        <div className="flex justify-end gap-2">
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
