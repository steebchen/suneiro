import { useStore } from "../store";
import { forgetUnsent } from "./consentReturn";
import { DRAFTS_KEY, LEAVE_KEY, RESULT_KEY } from "./keys";
import { keepNotice } from "./signInNotice";

/**
 * Web: another tab signed in to another account, and this tab learned it with its next token. Nothing of the first
 * account may stay or go out as the other one, so the page forgets what it kept and loads again: that ends every
 * stream, queue, timer and answer on its way. WebAuth gives this page no token any more.
 */
export function openOtherAccount() {
  forgetUnsent();
  // Not connected, so `pagehide` in billing.ts keeps nothing either.
  useStore.setState({ ready: false, startProblem: null, cloudAccount: null });
  try {
    for (const key of [DRAFTS_KEY, LEAVE_KEY, RESULT_KEY]) sessionStorage.removeItem(key);
  } catch {}
  keepNotice({ refused: true, switched: true });
  location.reload();
}
