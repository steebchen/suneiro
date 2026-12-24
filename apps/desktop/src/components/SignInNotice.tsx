import { useEffect, useState } from "react";
import clsx from "clsx";
import { LogOut, X } from "lucide-react";
import { api } from "../lib/api";
import { useStore } from "../lib/store";
import { closeNotice, noticeText, useSignInNotice } from "../lib/web/signInNotice";
import { webButton } from "./WebBilling";

/** Web: the browser's own session was opened instead of the sign-in that just came back, or this tab went over to another account. Stays until it is closed. */
export function SignInNotice() {
  const kept = useSignInNotice((s) => s.kept);
  const account = useStore((s) => s.cloudAccount);
  return kept && account?.connected && account.subject === kept.subject ? <Notice text={noticeText(kept, account.email)} /> : null;
}

function Notice({ text }: { text: string }) {
  // Screen readers read out what changes in a status, not what it already says when it appears.
  const [said, setSaid] = useState("");
  useEffect(() => setSaid(text), [text]);
  return (
    <div className="flex shrink-0 items-start gap-2 border-b border-border bg-panel px-4 py-2 text-xs">
      <div className="min-w-0 flex-1">
        <p role="status" className="selectable wrap-anywhere">
          {said}
        </p>
        <button type="button" onClick={() => void api.cloudSignOut()} className={clsx(webButton, "mt-1.5")}>
          <LogOut size={12} /> Sign out
        </button>
      </div>
      <button type="button" aria-label="Close this message" title="Close" onClick={closeNotice} className="flex shrink-0 items-center justify-center rounded-md p-1.5 text-muted hover:bg-hover hover:text-fg max-md:min-h-10 max-md:min-w-10">
        <X size={14} />
      </button>
    </div>
  );
}
