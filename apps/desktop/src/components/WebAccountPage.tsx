import { useState } from "react";
import clsx from "clsx";
import { Check, Copy, KeyRound, Loader2, LogOut, Mail } from "lucide-react";
import { api } from "../lib/api";
import { actions, useStore } from "../lib/store";
import { openPasswordPage, useBilling } from "../lib/web/billing";
import { AccountPlan, webButton, WebPage, WebRow } from "./WebBilling";

/** Mail, not support: that is our public Discord. */
const PRIVACY_EMAIL = "privacy@suneiro.com";
const deletionMail = (subject: string | null) => `mailto:${PRIVACY_EMAIL}?subject=${encodeURIComponent("Delete my Suneiro account")}${subject ? `&body=${encodeURIComponent(`Account ID: ${subject}`)}` : ""}`;

/** Web: who is signed in, the password, signing out, and how to have the account deleted. */
export function AccountPage() {
  const account = useStore((s) => s.cloudAccount);
  const leaving = useBilling((s) => s.leaving);
  const problem = useBilling((s) => s.problem);
  const [busy, setBusy] = useState(false);
  const subject = account?.subject ?? null;
  const apiKey = subject?.startsWith("key:") ?? false;
  const signOut = async () => {
    setBusy(true);
    try {
      await api.cloudSignOut();
      useStore.setState({ page: "workspace" });
      await actions.refreshCloudAccount();
    } finally {
      setBusy(false);
    }
  };
  return (
    <WebPage title="Account">
      <section aria-label="Signed in" className="space-y-3">
        <h2 className="text-[15px] font-semibold">{apiKey ? "Signed in with an API key" : "Signed in"}</h2>
        <dl className="divide-y divide-border rounded-lg border border-border">
          {account?.email && (
            <WebRow label="Email">
              <span className="selectable wrap-anywhere">{account.email}</span>
            </WebRow>
          )}
          {subject && (
            <WebRow label={apiKey ? "Key" : "Account ID"}>
              <span className="selectable min-w-0 flex-1 font-mono text-[11px] wrap-anywhere">{subject}</span>
              <CopyId value={subject} />
            </WebRow>
          )}
        </dl>
        <button type="button" disabled={busy} onClick={() => void signOut()} className={webButton}>
          {busy ? <Loader2 size={12} className="animate-spin" /> : <LogOut size={12} />} Sign out
        </button>
      </section>
      <AccountPlan />
      {!apiKey && (
        <>
          <section aria-label="Password" className="space-y-3">
            <h2 className="text-[15px] font-semibold">Password</h2>
            <p className="text-muted">You change it on the password reset page: it sends a link to your email address, and you sign in again with the new password. Your unsent drafts are kept in this tab.</p>
            <button type="button" disabled={leaving !== null} onClick={() => void openPasswordPage()} className={webButton}>
              {leaving === "account" ? <Loader2 size={12} className="animate-spin" /> : <KeyRound size={12} />} Change password
            </button>
            {problem && (
              <p role="alert" className="text-danger">
                {problem.message}
              </p>
            )}
          </section>
          <section aria-label="Delete account" className="space-y-3">
            <h2 className="text-[15px] font-semibold">Delete account</h2>
            <p className="text-muted">
              You can't delete your account in the app yet. To have it deleted, write to <span className="selectable text-fg">{PRIVACY_EMAIL}</span> from your account's email address.
            </p>
            <a href={deletionMail(subject)} className={clsx(webButton, "w-fit")}>
              <Mail size={12} /> Write the email
            </a>
          </section>
        </>
      )}
    </WebPage>
  );
}

function CopyId({ value }: { value: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  return (
    <button
      type="button"
      aria-label="Copy account ID"
      onClick={() =>
        void navigator.clipboard
          .writeText(value)
          .then(() => setState("copied"))
          .catch(() => setState("failed"))
      }
      className="flex items-center gap-1 rounded px-1.5 py-1 text-muted hover:bg-hover hover:text-fg max-md:min-h-10"
    >
      {state === "copied" ? <Check size={12} /> : <Copy size={12} />} {state === "copied" ? "Copied" : state === "failed" ? "Couldn't copy" : "Copy"}
    </button>
  );
}
