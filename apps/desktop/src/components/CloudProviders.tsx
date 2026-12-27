import { useCallback, useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import {
  api,
  type CloudFamily,
  type CloudProviderConnection,
} from "../lib/api";
import { actions, useStore } from "../lib/store";
import { AGENT_NAMES, AgentIcon } from "../lib/models";
import { accountChangesLimit, customerText } from "../lib/plans";

export function CloudProviders() {
  const enabled = useStore(
    (s) =>
      !!s.cloudAccount?.connected &&
      s.cloudFeatures.providerConnections === true,
  );
  const endpoint = useStore((s) => s.cloudAccount?.endpoint);
  const subject = useStore((s) => s.cloudAccount?.subject);
  const [connections, setConnections] = useState<CloudProviderConnection[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const refresh = useCallback(async () => {
    const result = await api.cloudConnections();
    setConnections(result.connections);
  }, [endpoint, subject]);
  useEffect(() => {
    if (!enabled) {
      setConnections([]);
      return;
    }
    let live = true;
    setLoading(true);
    setError(null);
    void api
      .cloudConnections()
      .then(
        (result) => {
          if (live) setConnections(result.connections);
        },
        (e) => {
          if (live) setError(customerText(String(e)));
        },
      )
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [enabled, endpoint, subject]);
  if (!enabled) return null;
  return (
    <div className="space-y-3 border-t border-border pt-4">
      <div className="flex items-center gap-2 font-medium">
        Connected providers
        {loading && <Loader2 size={12} className="animate-spin" />}
      </div>
      <p className="text-muted">
        Use provider API keys for cloud tasks. These are separately billed API
        connections, not Claude or ChatGPT subscriptions, and do not upload your
        local CLI login.
      </p>
      {error && (
        <p role="alert" className="selectable text-danger">
          {error}
        </p>
      )}
      {(["claude", "codex", "opencode"] as const).map((family) => (
        <ProviderConnection
          key={family + endpoint + subject}
          family={family}
          connection={connections.find((c) => c.family === family)}
          refresh={refresh}
        />
      ))}
    </div>
  );
}

function ProviderConnection({
  family,
  connection,
  refresh,
}: {
  family: CloudFamily;
  connection?: CloudProviderConnection;
  refresh: () => Promise<void>;
}) {
  const [provider, setProvider] = useState<"anthropic" | "openai">(
    connection?.provider ?? (family === "codex" ? "openai" : "anthropic"),
  );
  const [secret, setSecret] = useState("");
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const mutate = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(accountChangesLimit(e) ?? customerText(String(e)));
    } finally {
      try {
        await refresh();
        await actions.loadCloudCatalogs();
      } catch (e) {
        setError((current) => current ?? customerText(String(e)));
      }
      setBusy(false);
      setConfirmDisconnect(false);
    }
  };
  return (
    <fieldset disabled={busy} className="space-y-2 border-t border-border pt-3">
      <legend className="flex items-center gap-1.5 pr-2 font-medium">
        <AgentIcon agent={family} size={13} />
        {AGENT_NAMES[family]}
      </legend>
      <div className="flex items-center gap-2">
        <span className="text-muted">
          {connection
            ? connection.status === "revoking"
              ? "Revocation pending — tasks may still be stopping"
              : "Connected · " +
                (connection.provider === "anthropic" ? "Anthropic" : "OpenAI")
            : "Not connected"}
        </span>
        <span className="flex-1" />
        {connection && (
          <button
            type="button"
            onClick={() => {
              if (!confirmDisconnect) {
                setConfirmDisconnect(true);
                return;
              }
              void mutate(() => api.cloudDisconnectProvider(family));
            }}
            className="rounded border border-border px-2 py-1 hover:bg-hover disabled:opacity-50"
          >
            {confirmDisconnect
              ? "Confirm disconnect"
              : connection.status === "revoking"
                ? "Retry disconnect"
                : "Disconnect"}
          </button>
        )}
      </div>
      {error && (
        <p role="alert" className="selectable text-danger">
          {error}
        </p>
      )}
      <form
        className="space-y-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!consent || !secret.trim() || busy) return;
          const key = secret;
          setSecret("");
          setConsent(false);
          void mutate(() => api.cloudConnectProvider(family, provider, key));
        }}
      >
        <div className="flex gap-2">
          {family === "opencode" && (
            <select
              aria-label="OpenCode API provider"
              value={provider}
              onChange={(e) =>
                setProvider(e.target.value as "anthropic" | "openai")
              }
              className="rounded-md border border-border bg-bg px-2 py-1.5"
            >
              <option value="anthropic">Anthropic</option>
              <option value="openai">OpenAI</option>
            </select>
          )}
          <input
            type="password"
            aria-label={AGENT_NAMES[family] + " provider API key"}
            placeholder={
              (provider === "anthropic" ? "Anthropic" : "OpenAI") + " API key"
            }
            autoComplete="off"
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
            className="selectable min-w-0 flex-1 rounded-md border border-border bg-bg px-2.5 py-1.5 outline-none focus:border-accent"
          />
          <button
            disabled={
              !consent ||
              !secret.trim() ||
              busy ||
              connection?.status === "revoking"
            }
            className="flex shrink-0 items-center gap-1.5 rounded-md border border-border px-2.5 py-1.5 hover:bg-hover disabled:opacity-50"
          >
            {busy && <Loader2 size={12} className="animate-spin" />}
            {connection ? "Replace key" : "Connect API key"}
          </button>
        </div>
        <label className="flex items-start gap-2 text-muted">
          <input
            type="checkbox"
            checked={consent}
            onChange={(e) => setConsent(e.target.checked)}
            className="mt-0.5"
          />
          <span>
            I authorize Suneiro Cloud to store this provider API key encrypted and
            use it for my cloud tasks.
          </span>
        </label>
      </form>
    </fieldset>
  );
}
