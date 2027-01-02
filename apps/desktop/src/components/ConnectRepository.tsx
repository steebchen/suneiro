import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { canPublishTo } from "../lib/cloudPublish";
import { closeConnection, connectRepository, manageRepositories, openConnection, SLOW_MS, stopConnecting, useConnection } from "../lib/repositoryConnect";
import { actions, useStore } from "../lib/store";

const BUTTON = "rounded-md border border-border px-2.5 py-1 text-fg hover:bg-hover disabled:opacity-50 max-md:min-h-10";
const PRIMARY = "rounded-md bg-accent px-2.5 py-1 font-medium text-accent-fg disabled:opacity-50 max-md:min-h-10";
const day = (at: number) => new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });

/** The button that had the focus is gone: a keyboard or a screen reader goes on here. */
const takeFocus = (el: HTMLElement | null) => {
  if (!document.activeElement || document.activeElement === document.body) el?.focus({ preventScroll: true });
};

/** While the browser is open, and how it ended if it didn't work. */
export function ConnectionProgress() {
  const { status, repositories, reason, error, consentId, unopened } = useConnection((s) => s.state);
  const privateToo = useStore((s) => s.cloudRepositoryPolicy.privateAvailable);
  const waiting = useRef<HTMLDivElement>(null);
  const [slow, setSlow] = useState(false);
  const opening = status === "pending" && !consentId;
  useEffect(() => closeConnection, []);
  useEffect(() => {
    if (status === "pending") takeFocus(waiting.current);
  }, [status]);
  useEffect(() => {
    setSlow(false);
    if (!opening) return;
    const timer = setTimeout(() => setSlow(true), SLOW_MS);
    return () => clearTimeout(timer);
  }, [opening]);
  const isPrivate = reason === "private_repository" || (!privateToo && repositories.length > 0 && repositories.every((r) => r.visibility === "private"));
  return (
    <>
      <div role="status" className="empty:hidden">
        {status === "pending" ? (
          <div ref={waiting} tabIndex={-1} className="space-y-2 outline-none">
            <p className="flex items-start gap-2">
              {!unopened && <Loader2 size={12} className="mt-0.5 shrink-0 animate-spin" />}
              {opening
                ? slow ? "Opening GitHub is taking longer than usual. You can keep waiting, or cancel and try again." : "Opening GitHub…"
                : unopened
                  ? unopened === "again"
                    ? "Your browser opened no tab again. Allow pop-ups for this site, then open GitHub."
                    : "GitHub is ready, but your browser has no tab open for it."
                  : "Continue in your browser. This page notices when you are done. If an owner of the organization has to approve Suneiro Cloud first, come back after that and start again."}
            </p>
            <div className="flex flex-wrap gap-2">
              {unopened && <button type="button" onClick={() => void openConnection()} className={PRIMARY}>Open GitHub</button>}
              {!opening && !unopened && <button type="button" onClick={() => void connectRepository()} className={BUTTON}>Start again</button>}
              <button type="button" onClick={stopConnecting} className={BUTTON}>{opening ? "Cancel" : "Stop waiting"}</button>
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
  const { status, repositories } = useConnection((s) => s.state);
  const connect = useRef<HTMLButtonElement>(null);
  const waited = useRef(false);
  // Disconnected on the cloud's page, for example.
  useEffect(() => {
    const read = () => void actions.loadCloudCatalogs(true);
    window.addEventListener("focus", read);
    return () => window.removeEventListener("focus", read);
  }, []);
  const waiting = status === "pending";
  useEffect(() => {
    if (waited.current && !waiting) takeFocus(connect.current);
    waited.current = waiting;
  }, [waiting]);
  if (!policy.connections) return null;
  // What only was named as public is not connected; without publishing the two look the same.
  const connected = all.filter((r) => (r.visibility !== "private" || policy.privateAvailable) && !(r.connectedUntil && r.connectedUntil <= Date.now()) && r.permissions.includes("read") && (!policy.publish || r.connectedUntil !== null || canPublishTo(r)));
  const added = status === "active" ? connected.filter((r) => repositories.some((x) => x.id === r.id)) : [];
  const publishes = policy.publish && added.length > 0 && added.every((r) => canPublishTo(r));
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
        <ul aria-label="Connected repositories" tabIndex={connected.length > 6 ? 0 : undefined} className="max-h-72 divide-y divide-border overflow-y-auto rounded-md border border-border">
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
      {added.length > 0 && (
        <p role="status">
          {added.length > 1 ? `${added.length} repositories connected.` : "Connected."}
          {publishes && ` New tasks in ${added.length > 1 ? "them" : "this repository"} can open pull requests.`}
        </p>
      )}
      {!waiting && (
        <div className="flex flex-wrap gap-2">
          <button ref={connect} type="button" onClick={() => void connectRepository()} className={connected.length ? BUTTON : PRIMARY}>{connected.length ? "Connect another" : "Connect on GitHub"}</button>
          {connected.length > 0 && <button type="button" onClick={manageRepositories} className={BUTTON}>Manage or disconnect</button>}
        </div>
      )}
    </div>
  );
}
