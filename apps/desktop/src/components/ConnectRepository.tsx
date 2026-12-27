import { useEffect } from "react";
import { Loader2 } from "lucide-react";
import { canPublishTo } from "../lib/cloudPublish";
import { closeConnection, connectRepository, manageRepositories, stopConnecting, useConnection } from "../lib/repositoryConnect";
import { actions, useStore } from "../lib/store";

const BUTTON = "rounded-md border border-border px-2.5 py-1 text-fg hover:bg-hover disabled:opacity-50 max-md:min-h-10";
const PRIMARY = "rounded-md bg-accent px-2.5 py-1 font-medium text-accent-fg disabled:opacity-50 max-md:min-h-10";
const day = (at: number) => new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });

/** While the browser is open, and how it ended if it didn't work. */
export function ConnectionProgress() {
  const { status, repository, reason, error, consentId } = useConnection((s) => s.state);
  const privateToo = useStore((s) => s.cloudRepositoryPolicy.privateAvailable);
  useEffect(() => closeConnection, []);
  const isPrivate = reason === "private_repository" || (!privateToo && repository?.visibility === "private");
  return (
    <>
      <div role="status" className="empty:hidden">
        {status === "pending" && consentId ? (
          <div className="space-y-2">
            <p className="flex items-start gap-2">
              <Loader2 size={12} className="mt-0.5 shrink-0 animate-spin" />
              Continue in your browser. This page notices when you are done. If an owner of the organization has to approve Suneiro Cloud first, come back after that and start again.
            </p>
            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={() => void connectRepository()} className={BUTTON}>Start again</button>
              <button type="button" onClick={stopConnecting} className={BUTTON}>Stop waiting</button>
            </div>
          </div>
        ) : isPrivate ? (
          <p>This repository is private. Suneiro Cloud works with public repositories only for now.</p>
        ) : status === "revoked" ? (
          <p>The repository is not connected. The link has expired, or the connection was ended.</p>
        ) : null}
      </div>
      {error && status !== "active" && !(status === "pending" && consentId && /^Suneiro Cloud didn't say/.test(error)) && <p role="alert" className="text-danger">{error}</p>}
    </>
  );
}

/** Connecting repositories on GitHub: one button, and what is connected. */
export function ConnectRepository() {
  const policy = useStore((s) => s.cloudRepositoryPolicy);
  const all = useStore((s) => s.cloudRepositories);
  const { status, repository, busy } = useConnection((s) => s.state);
  // Disconnected on the cloud's page, for example.
  useEffect(() => {
    const read = () => void actions.loadCloudCatalogs(true);
    window.addEventListener("focus", read);
    return () => window.removeEventListener("focus", read);
  }, []);
  if (!policy.connections) return null;
  // What only was named as public is not connected; without publishing the two look the same.
  const connected = all.filter((r) => (r.visibility !== "private" || policy.privateAvailable) && !(r.connectedUntil && r.connectedUntil <= Date.now()) && r.permissions.includes("read") && (!policy.publish || r.connectedUntil !== null || canPublishTo(r)));
  const waiting = status === "pending";
  const justNow = status === "active" && connected.some((r) => r.id === repository?.id);
  return (
    <div data-connect className="space-y-2">
      {!waiting && !connected.length && (
        <p>
          {policy.publish
            ? "Connect a public GitHub repository, so that you can turn a task's changes into a pull request. You choose the repository on GitHub. Suneiro asks you before every pull request."
            : "Connect a public GitHub repository, so that tasks can work in it. You choose the repository on GitHub."}
          {!policy.privateAvailable && " Private repositories aren't available yet."}
        </p>
      )}
      {connected.length > 0 && (
        <ul aria-label="Connected repositories" className="divide-y divide-border rounded-md border border-border">
          {connected.map((r) => (
            <li key={r.id} className="px-2.5 py-1.5">
              <span className="selectable font-medium break-all text-fg">{r.label}</span>
              <p>
                {canPublishTo(r) && policy.publish ? "Can open pull requests" : "Read only"}
                {r.connectedUntil !== null && ` · Connected until ${day(r.connectedUntil)}.`}
              </p>
            </li>
          ))}
        </ul>
      )}
      <ConnectionProgress />
      {justNow && <p role="status">Connected.{repository && canPublishTo(connected.find((r) => r.id === repository.id)) && policy.publish ? " New tasks in this repository can open pull requests." : ""}</p>}
      {!waiting && (
        <div className="flex flex-wrap gap-2">
          <button type="button" disabled={busy} onClick={() => void connectRepository()} className={connected.length ? BUTTON : PRIMARY}>{connected.length ? "Connect another" : "Connect on GitHub"}</button>
          {connected.length > 0 && <button type="button" onClick={manageRepositories} className={BUTTON}>Manage or disconnect</button>}
        </div>
      )}
    </div>
  );
}
