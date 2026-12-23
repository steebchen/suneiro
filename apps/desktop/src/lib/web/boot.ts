import { setPlatform } from "../platform";
import { setTransport } from "../transport";
import { PhantomWebTransport } from "./phantomTransport";
import { webPlatform } from "./platformWeb";
import { noteReturn } from "./billing";
import { isUnanswered } from "./errorText";
import { startLimit, WebAuth } from "./webAuth";

/** Suneiro Cloud deployment the web build talks to (`VITE_SUNEIRO_CLOUD_ENDPOINT`). */
export const WEB_CLOUD_ENDPOINT: string = (import.meta.env.VITE_SUNEIRO_CLOUD_ENDPOINT as string | undefined) || "https://api.cloud.suneiro.com";

export let webAuth: WebAuth | null = null;
export let webSignInError: unknown = null;

/** Installs the web platform and Phantom transport, then finishes a sign-in redirect or resumes a session. */
export async function bootWeb() {
  const auth = new WebAuth({ endpoint: WEB_CLOUD_ENDPOINT, redirectUri: `${location.origin}/`, storage: sessionStorage, linkStorage: localStorage });
  webAuth = auth;
  setPlatform(webPlatform);
  setTransport(new PhantomWebTransport({ endpoint: WEB_CLOUD_ENDPOINT, auth, storage: localStorage, draftStorage: sessionStorage }));
  const url = new URL(location.href);
  if (noteReturn(url)) history.replaceState(null, "", "/");
  const limit = startLimit();
  try {
    if (await auth.complete(url, limit)) history.replaceState(null, "", "/");
    else await auth.resume(limit);
  } catch (e) {
    // An email link or a second tab may finish a sign-in that already succeeded here.
    const again = await auth.resume(limit).catch((error: unknown) => error);
    // Without an answer the app says so itself, with another try (`WebStartProblem`).
    if (again !== true && !(isUnanswered(again) && isUnanswered(e))) webSignInError = e;
    if (new URL(location.href).searchParams.has("state")) history.replaceState(null, "", "/");
  }
}
