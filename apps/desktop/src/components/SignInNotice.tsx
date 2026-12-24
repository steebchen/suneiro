import { useEffect, useState } from "react";
import { LogOut, X } from "lucide-react";
import { api } from "../lib/api";
import { useStore } from "../lib/store";
import { closeNotice, noticeText, useSignInNotice } from "../lib/web/signInNotice";
import { webButton } from "./WebBilling";

/** Web: the browser's own session was opened instead of the sign-in that just came back. Stays until it is closed. */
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
    <div className="flex shrink-0 flex-wrap items-center justify-end gap-x-2 gap-y-1.5 border-b border-border bg-panel px-4 py-2 text-xs">
      <p role="status" className="selectable min-w-0 flex-1 basis-60 wrap-anywhere">
        {said}
      </p>
      <button type="button" onClick={() => void api.cloudSignOut()} className={webButton}>
        <LogOut size={12} /> Sign out
      </button>
      <button type="button" aria-label="Close this message" title="Close" onClick={closeNotice} className="flex items-center justify-center rounded-md p-1.5 text-muted hover:bg-hover hover:text-fg max-md:min-h-10 max-md:min-w-10">
        <X size={14} />
      </button>
    </div>
  );
}
