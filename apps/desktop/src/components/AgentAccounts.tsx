import { useEffect, useState } from "react";
import { ArrowDown, ArrowUp, CircleAlert, LogOut, Plus } from "lucide-react";
import { api, type Account } from "../lib/api";
import { ACCOUNT_PROVIDERS, OWN_ACCOUNT, accountName, loadAccounts, moved, useAccounts } from "../lib/accounts";
import { platform } from "../lib/platform";
import { toast } from "../lib/store";
import { LimitBars } from "./LimitBars";

/** Runs a sign-in command in the card's terminal. */
export type RunSignIn = (run: { title: string; command: string; shown: string; onExit: () => Promise<void> }) => void;

/** A provider's accounts in the user's order: add, move, sign out. */
export function AgentAccounts({ provider, onRun }: { provider: string; onRun: RunSignIn }) {
  const accounts = useAccounts((s) => s.lists[provider]);
  useEffect(() => {
    void loadAccounts().catch((e) => toast(String(e)));
  }, []);
  return accounts ? <AccountList provider={provider} accounts={accounts} onRun={onRun} /> : null;
}

export function AccountList({ provider, accounts, onRun }: { provider: string; accounts: Account[]; onRun: RunSignIn }) {
  const [busy, setBusy] = useState(false);
  const plans = ACCOUNT_PROVIDERS[provider].plans;

  const act = async (work: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await work();
    } catch (e) {
      toast(String(e));
    }
    setBusy(false);
  };

  const signIn = (account: Account | null) =>
    act(async () => {
      const { id, command } = await api.beginSignIn(provider, account?.id ?? null);
      onRun({
        title: account ? `Signing in to ${accountName(account, provider)}` : `Adding a ${plans} account`,
        command,
        shown: "claude auth login",
        onExit: async () => {
          await api.finishSignIn(provider, id);
        },
      });
    });

  const signOut = async (account: Account) => {
    const own = account.id === OWN_ACCOUNT;
    const ok = await platform.confirm(
      own
        ? "This is the login your terminal uses too. Signing out here also signs out the `claude` command."
        : "Suneiro removes this account from the list and signs it out. Your chats stay.",
      { title: `Sign out ${accountName(account, provider)}?`, okLabel: "Sign out" },
    );
    if (ok) await act(() => api.signOutAccount(provider, account.id));
  };

  return (
    <div className="mt-3 border-t border-border pt-3">
      <div className="flex items-center gap-3">
        <p className="min-w-0 flex-1 text-xs text-muted">Suneiro tries these accounts from top to bottom. At a limit the chat continues on the next one, which then gets the whole conversation. After the reset the higher one is used again.</p>
        <button
          onClick={() => void signIn(null)}
          disabled={busy}
          className="flex shrink-0 items-center gap-1 rounded-md border border-border px-2.5 py-1 text-xs font-medium hover:bg-hover disabled:opacity-50"
        >
          <Plus size={12} /> Add account
        </button>
      </div>
      <ol className="mt-2 divide-y divide-border">
        {accounts.map((a, i) => (
          <li key={a.id} className="py-2.5">
            <div className="flex items-center gap-3">
              <span className="w-4 shrink-0 text-center text-xs text-faint tabular-nums">{i + 1}</span>
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm">{accountName(a, provider)}</div>
                <AccountLine account={a} plans={plans} />
              </div>
              <Move label="Move up" disabled={busy || !moved(accounts, a.id, -1)} onClick={() => void act(() => api.orderAccounts(provider, moved(accounts, a.id, -1)!))}>
                <ArrowUp size={12} />
              </Move>
              <Move label="Move down" disabled={busy || !moved(accounts, a.id, 1)} onClick={() => void act(() => api.orderAccounts(provider, moved(accounts, a.id, 1)!))}>
                <ArrowDown size={12} />
              </Move>
              {a.signedIn === false && (
                <button onClick={() => void signIn(a)} disabled={busy} className="rounded-md bg-accent px-2.5 py-1 text-xs font-medium text-accent-fg disabled:opacity-50">
                  Sign in
                </button>
              )}
              {(a.signedIn || a.id !== OWN_ACCOUNT) && (
                <button
                  onClick={() => void signOut(a)}
                  disabled={busy}
                  className="flex items-center gap-1 rounded-md px-2 py-1 text-xs text-muted hover:bg-hover hover:text-fg disabled:opacity-50"
                >
                  <LogOut size={11} /> {a.signedIn === false ? "Remove" : "Sign out"}
                </button>
              )}
            </div>
            <LimitBars limits={a.limits} signedIn={a.signedIn === true} />
          </li>
        ))}
      </ol>
    </div>
  );
}

function AccountLine({ account: a, plans }: { account: Account; plans: string }) {
  if (a.signedIn === false)
    return (
      <div className="flex items-center gap-1 text-xs text-warn">
        <CircleAlert size={11} /> Not signed in
      </div>
    );
  const kind = !a.subscription ? "API key, billed per use" : a.plan ? `Claude ${a.plan[0].toUpperCase()}${a.plan.slice(1)}` : plans;
  return <div className="truncate text-xs text-muted">{a.id === OWN_ACCOUNT ? `${kind} · also used in your terminal` : kind}</div>;
}

function Move({ label, disabled, onClick, children }: { label: string; disabled: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button aria-label={label} title={label} disabled={disabled} onClick={onClick} className="rounded-md border border-border p-1.5 hover:bg-hover disabled:opacity-30">
      {children}
    </button>
  );
}
