import { create } from "zustand";
import { api, type Account, type CoreEvent } from "./api";

/** The user's CLI login, which their terminal uses too. */
export const OWN_ACCOUNT = "own";

/** Providers that support several accounts. */
export const ACCOUNT_PROVIDERS: Record<string, { name: string; plans: string }> = {
  claude: { name: "Claude", plans: "Claude Pro/Max" },
};

type AccountsState = {
  /** accounts per provider, in the user's order */
  lists: Record<string, Account[]>;
  /** account of each started chat */
  sessions: Record<string, string>;
};

export const useAccounts = create<AccountsState>(() => ({ lists: {}, sessions: {} }));

export function handleAccountEvents(events: CoreEvent[]) {
  for (const e of events) {
    if (e.type === "accounts") useAccounts.setState((s) => ({ lists: { ...s.lists, [e.provider]: e.accounts } }));
    if (e.type === "sessionAccount") useAccounts.setState((s) => ({ sessions: { ...s.sessions, [e.sessionId]: e.accountId } }));
  }
}

/** Read the accounts, then ask each provider who is signed in. */
export async function loadAccounts() {
  useAccounts.setState({ sessions: await api.sessionAccounts() });
  await Promise.all(
    Object.keys(ACCOUNT_PROVIDERS).map(async (provider) => {
      const list = await api.accounts(provider);
      useAccounts.setState((s) => ({ lists: { ...s.lists, [provider]: s.lists[provider] ?? list } }));
      await api.refreshAccounts(provider);
    }),
  );
}

export function accountName(account: Account, provider: string): string {
  return account.email ?? `${ACCOUNT_PROVIDERS[provider]?.name ?? provider} login`;
}

/** Account ids after moving one up (-1) or down (1); null when it can't move. */
export function moved(accounts: Account[], id: string, by: -1 | 1): string[] | null {
  const ids = accounts.map((a) => a.id);
  const from = ids.indexOf(id);
  const to = from + by;
  if (from < 0 || to < 0 || to >= ids.length) return null;
  [ids[from], ids[to]] = [ids[to], ids[from]];
  return ids;
}
