import { Cloud, KeyRound, Loader2, UserPlus } from "lucide-react";
import { api } from "../lib/api";
import { actions, useStore } from "../lib/store";
import { BrandMark } from "./BrandMark";
import { DesktopNudge, DESKTOP_DOWNLOAD_URL, WEBSITE_DOWNLOAD_URL } from "./DesktopNudge";
import { SupportButton } from "./WebSupport";
import { useEffect, useState } from "react";
import clsx from "clsx";
import { waitingTask } from "../lib/web/address";
import { errorText, isSignInAgain } from "../lib/web/errorText";

const startupError = () => import("../lib/web/boot").then((m) => m.webSignInError).catch(() => null);

/** What an account gets while plans aren't on sale. Remove this and its paragraph below when they are: the app can't know it before the sign-in. */
const BEFORE_PLANS = "With an account you can sign in and add public repositories. Running tasks needs a Cloud plan, which we grant ourselves for now. Plans aren't on sale yet.";

/** Web build, signed out: sign in to Suneiro Cloud (redirect + PKCE), or use a tenant key for development. */
export function WebSignIn() {
  const account = useStore((s) => s.cloudAccount);
  const waiting = useStore(() => waitingTask() !== null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [keyMode, setKeyMode] = useState(false);
  const [key, setKey] = useState("");
  useEffect(() => {
    void startupError().then((e) => e && setError(e));
  }, []);
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex h-full flex-col">
      <DesktopNudge />
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center-safe gap-3 overflow-y-auto px-6 py-6">
        <BrandMark size={56} className="mb-2 text-fg" />
        <div className="text-lg font-medium">Suneiro on the web</div>
        {waiting && <p className="max-w-md text-center font-medium">Sign in to open this task.</p>}
        <p className="max-w-md text-center text-muted">
          Suneiro on the web is for coding tasks that run in Suneiro Cloud. Local repositories, terminals and your own agent logins need the{" "}
          <a className="text-accent underline" href={WEBSITE_DOWNLOAD_URL} target="_blank" rel="noreferrer">
            desktop app
          </a>
          .
        </p>
        <p className="max-w-md text-center text-muted">{BEFORE_PLANS}</p>
        {!account ? (
          <Loader2 size={16} className="mt-2 animate-spin text-muted" />
        ) : (
          <div className="mt-2 flex w-full max-w-xs flex-col gap-2">
            <button
              disabled={busy}
              onClick={() => void run(() => api.cloudSignIn("", ""))}
              className="flex items-center justify-center gap-2 rounded-md bg-accent px-3 py-2 font-medium text-accent-fg disabled:opacity-50"
            >
              {busy ? <Loader2 size={14} className="animate-spin" /> : <Cloud size={14} />} Sign in to Suneiro Cloud
            </button>
            <button
              disabled={busy}
              onClick={() => void run(() => api.cloudSignUp("", ""))}
              className="flex items-center justify-center gap-2 rounded-md border border-border px-3 py-2 font-medium hover:bg-hover disabled:opacity-50"
            >
              <UserPlus size={14} /> Create account
            </button>
            <button
              disabled={busy}
              onClick={() => void run(async () => location.assign(await api.cloudForgotPasswordUrl()))}
              className="py-1 text-xs text-muted underline hover:text-fg disabled:opacity-50"
            >
              Forgot password?
            </button>
            {keyMode ? (
              <form
                className="flex gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void run(async () => {
                    await api.cloudConnectKey(key);
                    setKey("");
                    await actions.refreshCloudAccount();
                  });
                }}
              >
                <input
                  autoFocus
                  type="password"
                  autoComplete="off"
                  value={key}
                  onChange={(e) => setKey(e.target.value)}
                  placeholder="Tenant API key (kept in this tab only)"
                  className="selectable min-w-0 flex-1 rounded-md border border-border bg-bg px-2.5 py-1.5 text-xs outline-none focus:border-accent"
                />
                <button disabled={busy || !key.trim()} className="rounded-md border border-border px-2.5 text-xs hover:bg-hover disabled:opacity-50">
                  Use key
                </button>
              </form>
            ) : (
              <button onClick={() => setKeyMode(true)} className="flex items-center justify-center gap-1.5 text-xs text-muted hover:text-fg">
                <KeyRound size={12} /> Use a tenant API key
              </button>
            )}
            {error || account.error ? (
              <p role={isSignInAgain(error) ? "status" : "alert"} className={clsx("text-center text-xs", isSignInAgain(error) ? "text-muted" : "text-red-500")}>
                {error ? errorText(error) : account.error}
              </p>
            ) : null}
          </div>
        )}
        <a className="mt-6 text-xs text-muted underline" href={DESKTOP_DOWNLOAD_URL}>
          Download Suneiro for macOS
        </a>
        <SupportButton className="flex items-center gap-1.5 text-xs text-muted hover:text-fg" />
      </div>
    </div>
  );
}

/** Settings → Cloud in the web build. */
export function WebAccount() {
  const account = useStore((s) => s.cloudAccount);
  const [busy, setBusy] = useState(false);
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await action();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div role="status" className="flex flex-wrap items-center gap-2 text-xs">
      <Cloud size={14} />
      <span>
        {account?.connected ? "Signed in" : "Not signed in"}
        {account?.connected && account.subject ? ` · ${account.subject}` : ""}
      </span>
      <span className="text-muted">{account?.endpoint}</span>
      {account?.connected && (
        <>
          <button type="button" onClick={() => actions.openAccount()} className="ml-auto rounded border border-border px-2 py-1 hover:bg-hover">
            Account
          </button>
          <button disabled={busy} onClick={() => void run(() => api.cloudRefresh())} className="rounded border border-border px-2 py-1 hover:bg-hover">
            Refresh tasks
          </button>
          <button
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await api.cloudSignOut();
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
  );
}
