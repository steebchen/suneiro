import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { api } from "../lib/api";
import clsx from "clsx";
import { ConnectRepository } from "./ConnectRepository";
import { resumeStored } from "../lib/repositoryConnect";
import {
  noRepositoryPolicy,
  registerPublicRepository,
  type RepositorySelection,
} from "../lib/repositoryConsent";
import { accountChangesLimit } from "../lib/plans";
import { actions, useStore } from "../lib/store";
import { IS_WEB } from "../lib/platform";
import { errorText, isGithubLimited } from "../lib/web/errorText";
import { PRIVATE_REPOSITORIES_UNAVAILABLE } from "../lib/web/github";

type Access = {
  authorized: boolean;
  reason: string | null;
  /** The selected repository's GitHub URL, when it could be registered as public. */
  repositoryUrl: string | null;
};
export function CloudRepositoryAccess({ repoId }: { repoId?: string }) {
  const policy = useStore((s) => s.cloudRepositoryPolicy) ?? noRepositoryPolicy;
  const known = useStore((s) => Object.keys(s.cloudFeatures).length > 0);
  const endpoint = useStore((s) => s.cloudAccount?.endpoint);
  const subject = useStore((s) => s.cloudAccount?.subject);
  const [access, setAccess] = useState<Access | null>(null);
  // null until the user edits it: the field then shows the selected repository's URL.
  const [editedUrl, setEditedUrl] = useState<string | null>(null);
  const [publicConfirmed, setPublicConfirmed] = useState(false);
  const [registered, setRegistered] = useState<RepositorySelection | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const epoch = useRef(0);
  const identity = useRef(0);
  const publicUrl = editedUrl ?? access?.repositoryUrl ?? "";
  // Registering it as public is the only way forward for the selected repository.
  const publicOnly =
    policy.publicRegistration && !policy.connections && !!access?.repositoryUrl;
  const refresh = useCallback(async () => {
    const request = ++epoch.current;
    setBusy(true);
    setError(null);
    try {
      await actions.loadCloudCatalogs();
      if (!repoId) return;
      const value = await api.cloudRepositoryAccess(repoId);
      if (request !== epoch.current) return;
      if (!value || typeof value !== "object")
        throw new Error("invalid access metadata");
      const result = value as Record<string, unknown>;
      setAccess({
        authorized: result.available === true && result.status === "authorized",
        reason: typeof result.reason === "string" ? result.reason : null,
        repositoryUrl:
          typeof result.repositoryUrl === "string"
            ? result.repositoryUrl
            : null,
      });
      if (!IS_WEB) resumeStored(result.pendingConnection);
    } catch {
      if (request === epoch.current) {
        setError(
          "Repository access could not be verified. No connection request was replayed.",
        );
        setAccess(null);
      }
    } finally {
      if (request === epoch.current) setBusy(false);
    }
  }, [repoId]);
  useEffect(() => {
    setRegistered(null);
    setEditedUrl(null);
    setPublicConfirmed(false);
    setAccess(null);
    setBusy(false);
    setError(null);
    if (repoId) void refresh();
    return () => {
      epoch.current++;
      identity.current++;
    };
    // By its values: every read of the catalogs makes a new policy, and `refresh` reads them.
  }, [policy.nativeOwner, policy.publicRegistration, policy.connections, policy.publish, policy.brokerOrigin, endpoint, subject, repoId, refresh]);
  return (
    <section
      className="space-y-2 text-xs text-muted"
      aria-label="Cloud repository access"
    >
      {repoId && (
        <p>
          {access?.authorized
            ? "This repository is authorized for cloud source access."
            : (access?.reason ??
              "Cloud source access is checked by the service; local GitHub credentials are never copied.")}
          {publicOnly && " If this repository is public, register it below."}
        </p>
      )}
      {IS_WEB && known && !policy.privateAvailable && !policy.connections && (
        <p>{PRIVATE_REPOSITORIES_UNAVAILABLE}</p>
      )}
      {!policy.nativeOwner && (
        <p>
          Repository onboarding requires browser sign-in as the native account
          owner. API keys cannot expand repository access.
        </p>
      )}
      {policy.nativeOwner &&
        !policy.connections &&
        !policy.publicRegistration && (
          <p>
            Repository connection controls are not advertised by this service.
          </p>
        )}
      {policy.publicRegistration && (
        <details open={publicOnly}>
          <summary className="cursor-pointer">
            Register a public GitHub repository
          </summary>
          <form
            className="mt-2 space-y-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (busy || !publicConfirmed) return;
              const value = publicUrl;
              const accountGeneration = identity.current;
              setBusy(true);
              setError(null);
              setRegistered(null);
              void registerPublicRepository(
                value,
                publicConfirmed,
                policy,
                (url) => api.cloudRegisterPublicRepository(url),
              )
                .then(async (repository) => {
                  if (accountGeneration !== identity.current) return;
                  setRegistered(repository);
                  setEditedUrl(null);
                  setPublicConfirmed(false);
                  await refresh();
                })
                .catch((e) => {
                  if (accountGeneration === identity.current)
                    setError(
                      accountChangesLimit(e) ?? (IS_WEB && isGithubLimited(e) ? errorText(e) : "Public registration could not be confirmed. No automatic retry was made; refresh access or explicitly submit again."),
                    );
                })
                .finally(() => {
                  if (accountGeneration === identity.current) setBusy(false);
                });
            }}
          >
            <label className="block">
              Public GitHub HTTPS URL
              <input
                aria-label="Public GitHub repository URL"
                value={publicUrl}
                onChange={(event) => setEditedUrl(event.target.value)}
                autoComplete="off"
                spellCheck={false}
                placeholder="https://github.com/owner/repository"
                className="selectable mt-1 w-full rounded border border-border bg-bg px-2 py-1.5 text-fg"
              />
            </label>
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                checked={publicConfirmed}
                onChange={(event) => setPublicConfirmed(event.target.checked)}
                className="mt-0.5"
              />
              <span>
                I confirm this repository is public and authorize cloud source
                access only. This does not grant publishing or private access.
              </span>
            </label>
            <button
              disabled={busy || !publicConfirmed || !publicUrl.trim()}
              className="rounded border border-border px-2 py-1 hover:bg-hover disabled:opacity-50"
            >
              Register public source
            </button>
          </form>
        </details>
      )}
      {registered && (
        <p role="status">
          Public source registration confirmed:{" "}
          <span className="selectable">{registered.url}</span>. No publishing
          access was granted.
        </p>
      )}
      <ConnectRepository />
      {error && (
        <p role="alert" className="text-danger">
          {error}
        </p>
      )}
      <div className="flex items-center gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => void refresh()}
          className={clsx("rounded border border-border px-2 py-1 hover:bg-hover disabled:opacity-50", policy.connections && "max-md:min-h-10")}
        >
          Refresh repository access
        </button>
        {busy && (
          <Loader2 size={12} className="animate-spin" />
        )}
      </div>
    </section>
  );
}
