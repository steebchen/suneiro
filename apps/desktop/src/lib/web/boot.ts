import { setPlatform } from "../platform";
import { setTransport } from "../transport";
import { PhantomWebTransport } from "./phantomTransport";
import { webPlatform } from "./platformWeb";
import { WebAuth } from "./webAuth";

/** Suneiro Cloud deployment the web build talks to (`VITE_SUNEIRO_CLOUD_ENDPOINT`). */
export const WEB_CLOUD_ENDPOINT: string = (import.meta.env.VITE_SUNEIRO_CLOUD_ENDPOINT as string | undefined) || "https://api.cloud.suneiro.com";

export let webAuth: WebAuth | null = null;
export let webSignInError: string | null = null;

/** Installs the web platform and Phantom transport, then finishes a sign-in redirect or resumes a session. */
export async function bootWeb() {
  const auth = new WebAuth({ endpoint: WEB_CLOUD_ENDPOINT, redirectUri: `${location.origin}/`, storage: sessionStorage });
  webAuth = auth;
  setPlatform(webPlatform);
  setTransport(new PhantomWebTransport({ endpoint: WEB_CLOUD_ENDPOINT, auth, storage: localStorage }));
  try {
    const url = new URL(location.href);
    if (await auth.complete(url)) history.replaceState(null, "", "/");
    else await auth.resume();
  } catch (e) {
    webSignInError = e instanceof Error ? e.message : String(e);
    if (new URL(location.href).searchParams.has("state")) history.replaceState(null, "", "/");
  }
}
