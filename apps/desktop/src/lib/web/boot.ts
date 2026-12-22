import { setPlatform } from "../platform";
import { setTransport } from "../transport";
import { PhantomWebTransport } from "./phantomTransport";
import { webPlatform } from "./platformWeb";
import { noteReturn } from "./billing";
import { WebAuth } from "./webAuth";

/** Suneiro Cloud deployment the web build talks to (`VITE_SUNEIRO_CLOUD_ENDPOINT`). */
export const WEB_CLOUD_ENDPOINT: string = (import.meta.env.VITE_SUNEIRO_CLOUD_ENDPOINT as string | undefined) || "https://cloud.suneiro.com";

export let webAuth: WebAuth | null = null;
export let webSignInError: string | null = null;

/** Installs the web platform and Phantom transport, then finishes a sign-in redirect or resumes a session. */
export async function bootWeb() {
  const auth = new WebAuth({ endpoint: WEB_CLOUD_ENDPOINT, redirectUri: `${location.origin}/`, storage: sessionStorage, linkStorage: localStorage });
  webAuth = auth;
  setPlatform(webPlatform);
  setTransport(new PhantomWebTransport({ endpoint: WEB_CLOUD_ENDPOINT, auth, storage: localStorage, draftStorage: sessionStorage }));
  const url = new URL(location.href);
  if (noteReturn(url)) history.replaceState(null, "", "/");
  try {
    if (await auth.complete(url)) history.replaceState(null, "", "/");
    else await auth.resume();
  } catch (e) {
    // An email link or a second tab may finish a sign-in that already succeeded here.
    if (!(await auth.resume().catch(() => false))) webSignInError = e instanceof Error ? e.message : String(e);
    if (new URL(location.href).searchParams.has("state")) history.replaceState(null, "", "/");
  }
}
