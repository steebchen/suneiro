import { useEffect, useState } from "react";
import { Cloud, Laptop, Loader2 } from "lucide-react";
import clsx from "clsx";
import { api, type CloudConfig, type TaskLocation } from "../lib/api";
import { actions, toast, useStore } from "../lib/store";
import { CloudProviders } from "./CloudProviders";
import { openCloudBrowser } from "../lib/cloudBrowser";
import { CloudRepositoryAccess } from "./CloudRepositoryAccess";
import { CloudPlan, PlanRequiredHint } from "./Paywall";
import { MachineSizeSetting } from "./CloudMachine";
import { canStart, LOCATION_DETAIL, LOCATION_HINT, LOCATION_LABEL, MAC_KEEPS_WORKING, rememberLocation } from "../lib/taskLocation";
import { customerText, isInviteRequired, usePlanStore } from "../lib/plans";
import { useCloudReadiness, useTaskLocation } from "../lib/cloudReadiness";
import type { CloudReadiness } from "../lib/taskLocation";

/**
 * Where a task runs: Cloud and this Mac as two equal choices, Cloud first. `cloud` says
 * why Cloud isn't ready (shown under its option, so it stays visible as the other choice).
 */
export function TaskLocationPicker({
  value,
  onChange,
  disabled = false,
  cloud,
}: {
  value: TaskLocation;
  onChange: (value: TaskLocation) => void;
  disabled?: boolean;
  cloud?: CloudReadiness;
}) {
  return (
    <div role="radiogroup" aria-label="Where the task runs" className="grid grid-cols-2 gap-2 text-xs">
      {(
        [
          ["cloud", Cloud],
          ["local", Laptop],
        ] as const
      ).map(([id, Icon]) => (
        <button
          type="button"
          role="radio"
          key={id}
          aria-checked={value === id}
          aria-pressed={value === id}
          disabled={disabled}
          onClick={() => onChange(id)}
          className={clsx(
            "flex items-start gap-2 rounded-lg border px-3 py-2 text-left disabled:opacity-50",
            value === id ? "border-accent bg-hover" : "border-border hover:bg-hover/60",
          )}
        >
          <Icon size={14} className={clsx("mt-0.5 shrink-0", value === id ? "text-accent" : "text-muted")} />
          <span className="min-w-0">
            <span className="block font-medium text-fg">{LOCATION_LABEL[id]}</span>
            <span className="block text-muted">{LOCATION_HINT[id]}</span>
            {id === "cloud" && cloud?.reason && (
              <span data-testid="cloud-reason" className={clsx("mt-0.5 flex items-center gap-1", cloud.blocked ? "text-warn" : "text-muted")}>
                {cloud.checking && <Loader2 size={10} className="animate-spin" />}
                {cloud.reason}
              </span>
            )}
          </span>
        </button>
      ))}
    </div>
  );
}

export function CloudConnectionHint() {
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
      <span>Sign in to Suneiro Cloud to run this task in Cloud.</span>
      <button
        type="button"
        className="rounded-md border border-border px-2 py-1 text-fg hover:bg-hover"
        onClick={() => {
          useStore.setState({ newTaskRepo: null, newFromRepo: null });
          actions.openSettings(true);
        }}
      >
        Sign in or create account
      </button>
    </div>
  );
}

export function NewTaskDialog({
  repoId,
  onClose,
  initialLocation = null,
}: {
  repoId: string;
  onClose: () => void;
  /** Open with this location already chosen; it still can't start where the cloud would refuse. */
  initialLocation?: TaskLocation | null;
}) {
  const repo = useStore((s) => s.repos.find((r) => r.id === repoId));
  const readiness = useCloudReadiness(repoId);
  // Repository connection controls only when this service offers them; otherwise they are just noise here.
  const repositoryControls = useStore((s) => s.cloudRepositoryPolicy.connections || s.cloudRepositoryPolicy.publicRegistration);
  const [location, setLocation, picked] = useTaskLocation(readiness, initialLocation);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [busy, onClose]);
  const startable = canStart(location, readiness, picked);
  // Until the check settles, the default could still become Cloud: wait instead of starting somewhere else.
  const settling = !picked && readiness.checking;
  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/30 pt-24"
      onMouseDown={() => !busy && onClose()}
    >
      <form
        aria-label="New task"
        className="w-[460px] space-y-3 rounded-xl border border-border bg-elevated p-4 shadow-2xl"
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={async (e) => {
          e.preventDefault();
          if (busy || !startable) return;
          setBusy(true);
          try {
            rememberLocation(location);
            await actions.createWorkspace(repoId, location);
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="font-medium">
          New task{" "}
          <span className="text-xs font-normal text-muted">{repo?.name}</span>
        </div>
        <TaskLocationPicker value={location} onChange={setLocation} disabled={busy} cloud={readiness} />
        <p className="text-xs text-muted">{LOCATION_DETAIL[location]}</p>
        <CloudLocationHints location={location} repoId={repoId} repositoryControls={repositoryControls} />
        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="rounded-md px-3 py-1.5 text-xs hover:bg-hover"
          >
            Cancel
          </button>
          <button
            autoFocus
            disabled={busy || !startable}
            className="flex items-center gap-2 rounded-md bg-accent px-3 py-1.5 text-xs text-accent-fg disabled:opacity-50"
          >
            {(busy || settling) && <Loader2 size={12} className="animate-spin" />}
            {location === "cloud" ? "Start in Cloud" : "Start on this Mac"}
          </button>
        </div>
      </form>
    </div>
  );
}

export function CloudSettings() {
  const account = useStore((s) => s.cloudAccount);
  const [config, setConfig] = useState<CloudConfig | null>(null);
  const [dirty, setDirty] = useState(false);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void api.cloudConfig().then(
      (value) => {
        if (live) setConfig(value);
      },
      (e) => {
        if (live) setError(customerText(String(e)));
      },
    );
    void actions.refreshCloudAccount();
    return () => {
      live = false;
    };
  }, []);
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(customerText(String(e)));
    } finally {
      setBusy(false);
    }
  };
  const save = async () => {
    if (!config) throw new Error("Cloud configuration has not loaded.");
    if (!dirty) return;
    await api.saveCloudConfig(config);
    setConfig(await api.cloudConfig());
    setDirty(false);
    await actions.refreshCloudAccount();
  };

  const configured = !!config?.endpoint;
  const input =
    "selectable w-full rounded-md border border-border bg-bg px-2.5 py-1.5 text-xs outline-none focus:border-accent";
  return (
    <div className="space-y-3 text-xs">
      <p className="text-muted">
        Tasks in Cloud run in Suneiro Cloud with your Suneiro account, and keep
        running when your Mac sleeps. Agents on your Mac keep using their own CLI
        logins; nothing is uploaded implicitly.
      </p>
      <div role="status" className="flex flex-wrap items-center gap-2">
        <Cloud size={14} />
        <span>
          {account?.connected ? "Signed in" : "Not signed in"}
          {account?.connected && account.subject ? " · " + account.subject : ""}
        </span>
        {account?.connected && (
          <>
            <button
              disabled={busy}
              onClick={() => {
                void actions.loadCloudCatalogs();
                void run(() => api.cloudRefresh());
              }}
              className="ml-auto rounded border border-border px-2 py-1 hover:bg-hover"
            >
              Refresh tasks
            </button>
            <button
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await api.cloudSignOut();
                  setKey("");
                  await actions.refreshCloudAccount();
                })
              }
              className="rounded border border-border px-2 py-1 hover:bg-hover"
            >
              Sign out
            </button>
          </>
        )}
        {busy && <Loader2 size={12} className="animate-spin" />}
      </div>
      {!config && !error && (
        <p className="text-muted">Loading cloud connection settings…</p>
      )}
      {config && !configured && (
        <p className="text-muted">
          Suneiro Cloud is not configured in this build. Local tasks remain
          available.
        </p>
      )}
      {account?.notice && (
        <p role="note" data-testid="cloud-notice" className="rounded-md border border-border bg-hover px-2.5 py-2 text-fg">
          {account.notice}
        </p>
      )}
      {configured && !account?.connected && <CloudSignInForm key={account?.notice ? "moved" : "form"} prepare={save} initialMode={account?.notice ? "signUp" : "signIn"} />}
      {(error || account?.error) && (
        <p role="alert" className="selectable text-danger">
          {error || (account?.error && customerText(account.error))}
        </p>
      )}
      <CloudPlan />
      <MachineSizeSetting />
      <CloudProviders />
      {account?.connected && <div className="border-t border-border pt-3"><CloudRepositoryAccess /></div>}
      {config && (
        <details className="border-t border-border pt-3">
          <summary className="cursor-pointer text-muted">
            Advanced connection settings
          </summary>
          <p className="my-2 text-muted">
            Use the default unless you intentionally connect to another
            Suneiro Cloud deployment.
          </p>
          <label className="block space-y-1">
            <span className="text-muted">Cloud endpoint</span>
            <input
              aria-label="Cloud endpoint"
              className={input}
              value={config.endpoint}
              disabled={busy}
              onChange={(e) => {
                setConfig({ ...config, endpoint: e.target.value });
                setDirty(true);
              }}
              placeholder="https://…"
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <button
            disabled={busy || !dirty}
            onClick={() =>
              void run(async () => {
                await save();
                toast("Cloud configuration saved", "info");
              })
            }
            className="mt-3 rounded-md border border-border px-3 py-1.5 hover:bg-hover disabled:opacity-50"
          >
            Save configuration
          </button>
          <details className="mt-3">
            <summary className="cursor-pointer text-muted">
              Manual connection (development)
            </summary>
            <p className="my-2 text-muted">
              Use a tenant-scoped Suneiro Cloud service key. Credentials are kept in
              the system keyring, never browser storage.
            </p>
            <form
              className="flex gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                const secret = key;
                setKey("");
                void run(async () => {
                  await save();
                  const account = await api.cloudConnectKey(secret);
                  useStore.setState({ cloudAccount: account });
                  await actions.loadCloudCatalogs();
                });
              }}
            >
              <input
                aria-label="Tenant-scoped API key"
                type="password"
                autoComplete="off"
                value={key}
                onChange={(e) => setKey(e.target.value)}
                disabled={busy}
                className={input}
              />
              <button
                disabled={busy || !key.trim() || !config.endpoint}
                className="shrink-0 rounded-md border border-border px-3 py-1.5 hover:bg-hover disabled:opacity-50"
              >
                Connect key
              </button>
            </form>
          </details>
        </details>
      )}
    </div>
  );
}
/** Sign in to (or create) a Suneiro account. Used in onboarding and in Settings → Cloud. */
export function CloudSignInForm({ prepare, initialMode = "signIn" }: { prepare?: () => Promise<void>; initialMode?: "signIn" | "signUp" }) {
  const [mode, setMode] = useState<"signIn" | "signUp">(initialMode);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [verifying, setVerifying] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(customerText(String(e)));
    } finally {
      setBusy(false);
    }
  };
  const input = "selectable w-full rounded-md border border-border bg-bg px-2.5 py-1.5 text-xs outline-none focus:border-accent";
  return (
    <form
      aria-label={mode === "signUp" ? "Create a Suneiro account" : "Sign in to Suneiro Cloud"}
      className="space-y-2 text-xs"
      onSubmit={(e) => {
        e.preventDefault();
        void run(async () => {
          await prepare?.();
          if (mode === "signUp") {
            const next = await api.cloudSignUp(email, password);
            if (next === "verifyEmail") {
              setVerifying(email.trim());
              setMode("signIn");
              return;
            }
          } else {
            await api.cloudSignIn(email, password);
          }
          setPassword("");
          setVerifying(null);
          await actions.refreshCloudAccount();
          await actions.loadCloudCatalogs();
        });
      }}
    >
      {verifying && (
        <p role="status" className="selectable rounded-md bg-hover px-2.5 py-2">
          We sent a verification link to {verifying}. Open it, then sign in below.{" "}
          <button
            type="button"
            disabled={busy}
            className="underline hover:text-fg"
            onClick={() =>
              void run(async () => {
                await api.cloudResendVerification(verifying);
                toast("Verification email sent", "info");
              })
            }
          >
            Send it again
          </button>
        </p>
      )}
      <div className="grid gap-2 sm:grid-cols-2">
        <input aria-label="Email" type="email" autoComplete="email" placeholder="Email" value={email} onChange={(e) => setEmail(e.target.value)} disabled={busy} className={input} required />
        <input
          aria-label="Password"
          type="password"
          autoComplete={mode === "signUp" ? "new-password" : "current-password"}
          placeholder={mode === "signUp" ? "Choose a password" : "Password"}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          disabled={busy}
          className={input}
          required
        />
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <button disabled={busy || !email.trim() || !password} className="flex items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-accent-fg disabled:opacity-50">
          {busy && <Loader2 size={12} className="animate-spin" />}
          {mode === "signUp" ? "Create account" : "Sign in"}
        </button>
        <button
          type="button"
          disabled={busy}
          className="text-muted underline hover:text-fg"
          onClick={() => {
            setMode(mode === "signUp" ? "signIn" : "signUp");
            setError(null);
          }}
        >
          {mode === "signUp" ? "I already have an account" : "Create an account"}
        </button>
        {mode === "signIn" && (
          <button
            type="button"
            disabled={busy}
            className="text-muted underline hover:text-fg"
            onClick={() =>
              void run(async () => {
                await prepare?.();
                await openCloudBrowser(await api.cloudForgotPasswordUrl());
              })
            }
          >
            Forgot password?
          </button>
        )}
      </div>
      {error && (
        <p role="alert" className="selectable text-danger">
          {isInviteRequired(error) ? `Suneiro Cloud isn't open for this account yet.${MAC_KEEPS_WORKING}` : error}
        </p>
      )}
    </form>
  );
}
/** Cloud isn't open for this account yet (Phantom `cloud_invite_required`). */
export function CloudInviteHint() {
  return (
    <div role="status" className="rounded-md border border-border bg-bg px-3 py-2 text-xs text-muted">
      <span className="font-medium text-fg">Suneiro Cloud isn't open for this account yet.</span>
      {MAC_KEEPS_WORKING}
    </div>
  );
}
/** What to do next when Cloud is chosen but this account can't start a task there yet. */
export function CloudLocationHints({ location, repoId, repositoryControls }: { location: TaskLocation; repoId: string; repositoryControls: boolean }) {
  const connected = useStore((s) => s.cloudAccount?.connected ?? false);
  const planRequired = usePlanStore((s) => s.required);
  const inviteRequired = usePlanStore((s) => s.inviteRequired);
  if (location !== "cloud") return null;
  if (!connected) return <CloudConnectionHint />;
  if (inviteRequired) return <CloudInviteHint />;
  if (planRequired) return <PlanRequiredHint />;
  return repositoryControls ? <CloudRepositoryAccess repoId={repoId} /> : null;
}
