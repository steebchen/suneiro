import { useEffect, useState } from "react";
import { Cloud, Laptop, Loader2 } from "lucide-react";
import clsx from "clsx";
import { api, type CloudConfig, type TaskLocation } from "../lib/api";
import { actions, toast, useStore } from "../lib/store";
import { CloudProviders } from "./CloudProviders";
import { openCloudBrowser } from "../lib/cloudBrowser";
import { CloudRepositoryAccess } from "./CloudRepositoryAccess";

export function TaskLocationPicker({
  value,
  onChange,
  disabled = false,
}: {
  value: TaskLocation;
  onChange: (value: TaskLocation) => void;
  disabled?: boolean;
}) {
  return (
    <div
      role="group"
      aria-label="Task location"
      className="inline-flex rounded-md border border-border p-0.5 text-xs"
    >
      {(
        [
          ["local", "Local", Laptop],
          ["cloud", "Cloud", Cloud],
        ] as const
      ).map(([id, label, Icon]) => (
        <button
          type="button"
          key={id}
          aria-pressed={value === id}
          disabled={disabled}
          onClick={() => onChange(id)}
          className={clsx(
            "flex items-center gap-1.5 rounded px-2.5 py-1 disabled:opacity-50",
            value === id ? "bg-hover font-medium" : "text-muted hover:text-fg",
          )}
        >
          <Icon size={12} />
          {label}
        </button>
      ))}
    </div>
  );
}

export function CloudConnectionHint() {
  return (
    <p className="text-xs text-muted">
      Sign in to Suneiro Cloud in{" "}
      <button
        type="button"
        className="underline hover:text-fg"
        onClick={() => {
          useStore.setState({ newTaskRepo: null, newFromRepo: null });
          actions.openSettings(true);
        }}
      >
        Cloud settings
      </button>{" "}
      to run this task remotely.
    </p>
  );
}

export function NewTaskDialog({
  repoId,
  onClose,
}: {
  repoId: string;
  onClose: () => void;
}) {
  const repo = useStore((s) => s.repos.find((r) => r.id === repoId));
  const connected = useStore((s) => s.cloudAccount?.connected ?? false);
  const [location, setLocation] = useState<TaskLocation>("local");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [busy, onClose]);
  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/30 pt-24"
      onMouseDown={() => !busy && onClose()}
    >
      <form
        aria-label="New task"
        className="w-[420px] rounded-xl border border-border bg-elevated p-4 shadow-2xl"
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={async (e) => {
          e.preventDefault();
          if (busy || (location === "cloud" && !connected)) return;
          setBusy(true);
          try {
            await actions.createWorkspace(repoId, location);
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="mb-4 font-medium">
          New task{" "}
          <span className="text-xs font-normal text-muted">{repo?.name}</span>
        </div>
        <TaskLocationPicker
          value={location}
          onChange={setLocation}
          disabled={busy}
        />
        <div className="my-3 text-xs text-muted">
          {location === "local"
            ? "A separate git worktree on this computer."
            : "A separate checkout in a Phantom cloud sandbox."}
        </div>
        {location === "cloud" && !connected && <CloudConnectionHint />}
        {location === "cloud" && connected && (
          <CloudRepositoryAccess repoId={repoId} />
        )}
        <div className="mt-4 flex justify-end gap-2">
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
            disabled={busy || (location === "cloud" && !connected)}
            className="flex items-center gap-2 rounded-md bg-accent px-3 py-1.5 text-xs text-accent-fg disabled:opacity-50"
          >
            {busy && <Loader2 size={12} className="animate-spin" />}Create task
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
  const [chosen, setMode] = useState<"signIn" | "signUp" | null>(null);
  // Accounts of the previous deployment don't work here, so the form opens on "Create account".
  const mode = chosen ?? (account?.notice ? "signUp" : "signIn");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [verifying, setVerifying] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void api.cloudConfig().then(
      (value) => {
        if (live) setConfig(value);
      },
      (e) => {
        if (live) setError(String(e));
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
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };
  const save = async () => {
    if (!config) throw new Error("Cloud configuration has not loaded.");
    if (!dirty) return;
    await api.saveCloudConfig(config);
    await actions.reloadWorkspaces();
    setConfig(await api.cloudConfig());
    setDirty(false);
    await actions.refreshCloudAccount();
  };
  const signedIn = async () => {
    setPassword("");
    setVerifying(null);
    await actions.refreshCloudAccount();
    await actions.loadCloudCatalogs();
  };
  const submit = () =>
    void run(async () => {
      await save();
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
      await signedIn();
    });
  const configured = !!config?.endpoint;
  const input =
    "selectable w-full rounded-md border border-border bg-bg px-2.5 py-1.5 text-xs outline-none focus:border-accent";
  return (
    <div className="space-y-3 text-xs">
      <p className="text-muted">
        Optional cloud tasks run on Suneiro Cloud with your Suneiro account.
        Local agents keep using their own CLI logins; nothing is uploaded
        implicitly.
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
      {configured && !account?.connected && (
        <form
          className="space-y-2"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          {verifying && (
            <p role="status" className="selectable rounded-md bg-hover px-2.5 py-2">
              We sent a verification link to {verifying}. Open it, then sign in
              below.{" "}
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
            <input
              aria-label="Email"
              type="email"
              autoComplete="email"
              placeholder="Email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              disabled={busy}
              className={input}
              required
            />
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
            <button
              disabled={busy || !email.trim() || !password}
              className="rounded-md bg-accent px-3 py-1.5 text-accent-fg disabled:opacity-50"
            >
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
              {mode === "signUp"
                ? "I already have an account"
                : "Create an account"}
            </button>
            {mode === "signIn" && (
              <button
                type="button"
                disabled={busy}
                className="text-muted underline hover:text-fg"
                onClick={() =>
                  void run(async () => {
                    await save();
                    await openCloudBrowser(await api.cloudForgotPasswordUrl());
                  })
                }
              >
                Forgot password?
              </button>
            )}
          </div>
        </form>
      )}
      {(error || account?.error) && (
        <p role="alert" className="selectable text-danger">
          {error || account?.error}
        </p>
      )}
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
              Use a tenant-scoped Phantom service key. Credentials are kept in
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
