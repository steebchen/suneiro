import { useState } from "react";
import { Loader2, LogOut, RotateCw } from "lucide-react";
import { api } from "../lib/api";
import { BrandMark } from "./BrandMark";
import { SignInNotice } from "./SignInNotice";
import { webButton } from "./WebBilling";
import { SupportButton } from "./WebSupport";

/** Web: Suneiro Cloud refused the account or didn't answer, perhaps not even whether the user is signed in. There is no app to show yet. */
export function WebStartProblem({ text, onRetry }: { text: string; onRetry: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const retry = async () => {
    setBusy(true);
    try {
      await onRetry();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex h-full flex-col">
      <SignInNotice />
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
        <BrandMark size={56} className="mb-2 text-fg" />
        <p role="alert" className="max-w-md text-lg font-medium">
          {text}
        </p>
        <div className="mt-2 flex flex-wrap justify-center gap-2 text-xs">
          <button type="button" disabled={busy} onClick={() => void retry()} className={webButton}>
            {busy ? <Loader2 size={12} className="animate-spin" /> : <RotateCw size={12} />} Try again
          </button>
          {/* Not held up by a try that gets no answer. */}
          <button type="button" onClick={() => void api.cloudSignOut()} className={webButton}>
            <LogOut size={12} /> Sign out
          </button>
        </div>
        <SupportButton className="mt-4 flex items-center gap-1.5 text-xs text-muted hover:text-fg" />
      </div>
    </div>
  );
}
