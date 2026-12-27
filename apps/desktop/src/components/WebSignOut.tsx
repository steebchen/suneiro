import { RotateCw } from "lucide-react";
import { api } from "../lib/api";
import { BrandMark } from "./BrandMark";
import { webButton } from "./WebBilling";

/** Web: the user signed out, and Suneiro Cloud hasn't confirmed it. Nothing of the account is shown, and it isn't called signed out. */
export function WebSignOut({ failed }: { failed: boolean }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      <BrandMark size={56} className="mb-2 text-fg" />
      {failed ? (
        <>
          <div role="alert" className="max-w-md space-y-2">
            <p className="text-lg font-medium">You aren't signed out yet.</p>
            <p className="text-muted">Suneiro Cloud didn't confirm it, so this browser may still be signed in.</p>
          </div>
          <button type="button" autoFocus onClick={() => void api.cloudSignOut()} className={`${webButton} mt-2 text-xs`}>
            <RotateCw size={12} /> Try again
          </button>
        </>
      ) : (
        <p role="status" className="text-muted">
          Signing out…
        </p>
      )}
    </div>
  );
}
