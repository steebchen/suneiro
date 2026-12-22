import type { Account, CoreEvent, Limits } from "../lib/api";

/** Several Claude accounts for the browser preview; a sign-in succeeds after a moment. */
export function mockAccounts(emit: (...events: CoreEvent[]) => unknown) {
  const hour = 3600_000;
  const limits = (id: string): Limits => ({
    windows: [
      { key: "five_hour", label: "5h", used: id === "own" ? 0 : null, resetsAt: null, out: false },
      { key: "seven_day", label: "weekly", used: id === "own" ? 100 : 31, resetsAt: Date.now() + (id === "own" ? 24 : 70) * hour, out: id === "own" },
      { key: "model:fable", label: "weekly · Fable", used: id === "own" ? 49 : 78, resetsAt: Date.now() + (id === "own" ? 24 : 70) * hour, out: false },
    ],
    checkedAt: Date.now(),
    unavailable: false,
    paid: false,
  });
  const account = (id: string, email: string): Account => ({ id, email, organization: "org", plan: "max", signedIn: true, subscription: true, limits: limits(id) });
  let accounts = [account("own", "dev@example.com"), account("a2", "studio@example.com")];
  let next = 3;
  const changed = () => {
    emit({ type: "accounts", provider: "claude", accounts });
    return accounts;
  };
  return {
    accounts: () => accounts,
    session_accounts: () => ({}),
    refresh_accounts: () => changed(),
    begin_sign_in: (a: { accountId: string | null }) => ({ id: a.accountId ?? `a${next++}`, command: "claude auth login" }),
    finish_sign_in: (a: { accountId: string }) => {
      const known = accounts.some((x) => x.id === a.accountId);
      accounts = known ? accounts.map((x) => (x.id === a.accountId ? { ...x, signedIn: true } : x)) : [...accounts, account(a.accountId, `${a.accountId}@example.com`)];
      return changed();
    },
    order_accounts: (a: { accountIds: string[] }) => {
      accounts = a.accountIds.map((id) => accounts.find((x) => x.id === id)!);
      return changed();
    },
    sign_out_account: (a: { accountId: string }) => {
      accounts = a.accountId === "own" ? accounts.map((x) => (x.id === "own" ? { ...x, signedIn: false } : x)) : accounts.filter((x) => x.id !== a.accountId);
      return changed();
    },
  };
}
