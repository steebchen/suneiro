import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { api } from "../lib/api";
import { openCloudBrowser } from "../lib/cloudBrowser";
import {
  createRepositoryConsent,
  noRepositoryPolicy,
  registerPublicRepository,
  type ConsentState,
  type RepositorySelection,
} from "../lib/repositoryConsent";
import { accountChangesLimit } from "../lib/plans";
import { actions, useStore } from "../lib/store";
import { IS_WEB } from "../lib/platform";
import { stop as stopConsentReturn, waitForConsent } from "../lib/web/consentReturn";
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
  const [consent, setConsent] = useState<ConsentState | null>(null);
  const [read, setRead] = useState(false);
  const [publish, setPublish] = useState(false);
  const [ttl, setTtl] = useState("");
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
  const controller = useMemo(
    () =>
      createRepositoryConsent(
        policy,
        {
          begin: (permissions, lifetime) =>
            api.cloudBeginRepositoryConnection(permissions, lifetime),
          status: (id) => api.cloudRepositoryConnection(id),
          open: openCloudBrowser,
        },
        setConsent,
      ),
    [
      policy.nativeOwner,
      policy.publicRegistration,
      policy.connections,
      policy.publish,
      policy.brokerOrigin,
      endpoint,
      subject,
    ],
  );
  const current = consent ?? controller.getState();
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
      controller.restore(result.pendingConnection);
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
  }, [repoId, controller]);
  useEffect(() => {
    setConsent(controller.getState());
    setRead(false);
    setPublish(false);
    setRegistered(null);
    setEditedUrl(null);
    setPublicConfirmed(false);
    setTtl("");
    setAccess(null);
    setBusy(false);
    setError(null);
    if (repoId) void refresh();
    return () => {
      epoch.current++;
      identity.current++;
      controller.stop();
    };
  }, [controller, repoId, refresh]);
  // Web: keep watching from here on, so the approval brings the user back to their draft.
  useEffect(() => {
    if (IS_WEB && current.status === "pending" && current.consentId) waitForConsent(current.consentId, current.ticketExpiresAt);
  }, [current.status, current.consentId, current.ticketExpiresAt]);
  const begin = async () => {
    if (!read || current.busy || !policy.connections) return;
    setError(null);
    try {
      await controller.begin(
        publish && policy.publish ? ["read", "publish"] : ["read"],
        ttl ? Number(ttl) : null,
      );
    } catch {
      setError(
        "The requested repository permissions are not available. No request was replayed.",
      );
    }
  };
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
      {IS_WEB && known && !policy.privateAvailable && (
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
      {policy.connections && (
        <p>
          To give access, open your browser and choose the repository on GitHub,
          installing the GitHub App if needed.{" "}
          {IS_WEB
            ? "Then come back to this tab: the repository list refreshes by itself and the task you were writing opens again."
            : "Then come back and press Refresh repository access."}
        </p>
      )}
      {policy.connections && (
        <details>
          <summary className="cursor-pointer">
            Give access on GitHub in your browser
          </summary>
          <div className="mt-2 space-y-2">
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                checked={read}
                onChange={(event) => setRead(event.target.checked)}
                className="mt-0.5"
              />
              <span>
                Request read access to repositories I select for cloud tasks.
              </span>
            </label>
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                checked={publish && policy.publish}
                disabled={!policy.publish}
                onChange={(event) => setPublish(event.target.checked)}
                className="mt-0.5"
              />
              <span>
                Separately request publishing access for push and pull requests
                {!policy.publish ? " (not advertised by this service)" : ""}.
              </span>
            </label>
            <label className="block">
              Requested repository access lifetime
              <select
                aria-label="Requested repository grant lifetime"
                value={ttl}
                onChange={(event) => setTtl(event.target.value)}
                className="ml-2 rounded border border-border bg-bg px-2 py-1 text-fg"
              >
                <option value="">Service default</option>
                <option value="3600">1 hour</option>
                <option value="86400">1 day</option>
                <option value="604800">7 days</option>
              </select>
            </label>
            <p>
              The one-time browser link lasts at most 30 minutes. It is
              separate from the requested access lifetime and is never saved.
            </p>
            <button
              type="button"
              disabled={!read || current.busy || busy}
              onClick={() => void begin()}
              className="rounded border border-border px-2 py-1 hover:bg-hover disabled:opacity-50"
            >
              {current.status === "unconfirmed" ||
              current.status === "cancelled"
                ? "Start a new explicit browser consent"
                : "Open browser to give access on GitHub"}
            </button>
          </div>
        </details>
      )}
      {current.status !== "idle" && (
        <div role="status" className="space-y-1 border-l border-border pl-2">
          <p>
            {current.status === "pending"
              ? "Consent pending; browser opening is not proof of approval."
              : current.status === "unconfirmed"
                ? "Consent acknowledgement unconfirmed. No POST request was replayed."
                : current.status === "cancelled"
                  ? "Stopped waiting locally. No approved repository grant was revoked."
                  : current.status === "revoked"
                    ? "The service reports this consent is revoked."
                    : "The service reports consent is active; source and publish access depend on the returned selection."}
          </p>
          {current.ticketExpiresAt && (
            <p>
              Browser ticket expires:{" "}
              {new Date(current.ticketExpiresAt).toLocaleTimeString()}.
              Requested grant lifetime:{" "}
              {current.requestedGrantTtlSeconds === null
                ? "service default"
                : current.requestedGrantTtlSeconds + " seconds"}
              .
            </p>
          )}
          {current.repository && (
            <p className="selectable">
              Selected: {current.repository.url}. Confirmed permissions:{" "}
              {current.repository.permissions.length
                ? current.repository.permissions.join(", ")
                : "none returned; access was not assumed"}
              .
            </p>
          )}
          {current.consentId && (
            <button
              type="button"
              disabled={current.busy}
              onClick={() => {
                void controller.refresh().then(() => {
                  if (controller.getState().status === "active" && repoId)
                    void refresh();
                });
              }}
              className="mr-2 rounded border border-border px-2 py-1 hover:bg-hover disabled:opacity-50"
            >
              Check consent status
            </button>
          )}
          {(current.status === "pending" ||
            current.status === "unconfirmed") && (
            <button
              type="button"
              onClick={() => {
                controller.cancel();
                if (IS_WEB) stopConsentReturn();
              }}
              className="rounded border border-border px-2 py-1 hover:bg-hover"
            >
              Cancel waiting
            </button>
          )}
        </div>
      )}
      {(error || current.error) && (
        <p role="alert" className="text-danger">
          {error || current.error}
        </p>
      )}
      <div className="flex items-center gap-2">
        <button
          type="button"
          disabled={busy || current.busy}
          onClick={() => void refresh()}
          className="rounded border border-border px-2 py-1 hover:bg-hover disabled:opacity-50"
        >
          Refresh repository access
        </button>
        {(busy || current.busy) && (
          <Loader2 size={12} className="animate-spin" />
        )}
      </div>
    </section>
  );
}
