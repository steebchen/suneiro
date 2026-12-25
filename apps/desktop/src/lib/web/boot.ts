import { setPlatform } from "../platform";
import { setTransport } from "../transport";
import { PhantomWebTransport } from "./phantomTransport";
import { webPlatform } from "./platformWeb";
import { openOtherAccount } from "./accountChange";
import { forgetPlace, returnFromSignIn, startAddress, waitingTask } from "./address";
import { noteReturn } from "./billing";
import { isUnanswered } from "./errorText";
import { followNotice, noticeOf, storedNotice } from "./signInNotice";
import { isReturn, startLimit, WebAuth } from "./webAuth";

/** Suneiro Cloud deployment the web build talks to (`VITE_SUNEIRO_CLOUD_ENDPOINT`). */
export const WEB_CLOUD_ENDPOINT: string = (import.meta.env.VITE_SUNEIRO_CLOUD_ENDPOINT as string | undefined) || "https://api.cloud.suneiro.com";

export let webAuth: WebAuth | null = null;
export let webSignInError: unknown = null;

/** Installs the web platform and Phantom transport, then finishes a sign-in redirect or resumes a session. */
export async function bootWeb() {
  const auth = new WebAuth({ endpoint: WEB_CLOUD_ENDPOINT, redirectUri: `${location.origin}/`, storage: sessionStorage, linkStorage: localStorage, tabs: typeof BroadcastChannel === "undefined" ? undefined : new BroadcastChannel("suneiro.webAuth"), onAccountChange: openOtherAccount, onSignedOut: forgetPlace, destination: waitingTask });
  webAuth = auth;
  setPlatform(webPlatform);
  setTransport(new PhantomWebTransport({ endpoint: WEB_CLOUD_ENDPOINT, auth, storage: localStorage, draftStorage: sessionStorage }));
  startAddress();
  const url = new URL(location.href);
  // Only `/` is a return address.
  if (url.pathname !== "/") url.search = "";
  if (noteReturn(url)) history.replaceState(null, "", "/");
  const limit = startLimit();
  let notice = storedNotice();
  try {
    if (await auth.complete(url, limit)) {
      notice = null;
      returnFromSignIn(auth.destination, auth.account());
    } else await auth.resume(limit);
  } catch (e) {
    // If there is a session now, the app opens it, but never silently: it may be another account.
    if (isReturn(url)) notice = noticeOf(e);
    // An email link or a second tab may finish a sign-in that already succeeded here.
    const again = await auth.resume(limit).catch((error: unknown) => error);
    // Without an answer the app says so itself, with another try (`WebStartProblem`).
    if (again !== true && !(isUnanswered(again) && isUnanswered(e))) webSignInError = e;
    if (isReturn(url)) returnFromSignIn(auth.destination, auth.account());
  }
  followNotice(auth, notice);
}
