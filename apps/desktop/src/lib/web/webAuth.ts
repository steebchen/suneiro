import type { CloudAccount } from "../api";

/**
 * Browser sign-in for Suneiro Cloud (Phantom's web client, docs/WEB.md):
 * authorization code + PKCE (S256) through Phantom's hosted Ploy Auth sign-in
 * page, redirecting back to this app over HTTPS. The access token lives only
 * in memory; Phantom keeps the rotating refresh token in an HttpOnly, Secure,
 * SameSite=Strict cookie, so a reload signs in again with one refresh call.
 * Nothing is written to localStorage. Only the one-time PKCE verifier and
 * state survive the redirect, in sessionStorage.
 */
export type WebAuthMetadata = { clientId: string; authorizePath: string; tokenPath: string; refreshPath: string; signOutPath: string };
type Access = { token: string; expiresAt: number; subject: string | null };
type Pending = { verifier: string; state: string; redirectUri: string };

const PENDING_KEY = "suneiro.webAuth.pending";
/** Required by Phantom on refresh/sign-out: forces a CORS preflight (CSRF guard). */
export const WEB_AUTH_HEADER = "X-Phantom-Web";

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const random = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)));
export async function pkceChallenge(verifier: string) {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}

export type WebAuthOptions = {
  endpoint: string;
  redirectUri: string;
  fetch?: typeof fetch;
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  navigate?: (url: string) => void;
  now?: () => number;
};

export class WebAuth {
  private access: Access | null = null;
  private key: { token: string; subject: string } | null = null;
  private metadata: Promise<WebAuthMetadata> | null = null;
  private refreshing: Promise<boolean> | null = null;
  private error: string | null = null;
  private listeners = new Set<() => void>();
  readonly endpoint: string;
  private readonly fetch: typeof fetch;
  private readonly now: () => number;

  constructor(private options: WebAuthOptions) {
    this.endpoint = options.endpoint.replace(/\/+$/, "");
    this.fetch = options.fetch ?? ((...args) => globalThis.fetch(...args));
    this.now = options.now ?? Date.now;
  }

  onChange(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private changed() {
    for (const l of this.listeners) l();
  }

  account(): CloudAccount {
    const subject = this.key?.subject ?? this.access?.subject ?? null;
    return { configured: !!this.endpoint, connected: !!(this.key || this.access), endpoint: this.endpoint, subject, error: this.error };
  }

  /** `GET /.well-known/phantom`: the deployment must advertise its web client. */
  discover(): Promise<WebAuthMetadata> {
    this.metadata ??= (async () => {
      const response = await this.fetch(`${this.endpoint}/.well-known/phantom`, { credentials: "omit" });
      if (!response.ok) throw new Error(`Suneiro Cloud is unavailable (HTTP ${response.status})`);
      const value = await response.json();
      const web = value?.authentication?.web;
      const path = (p: unknown) => typeof p === "string" && p.startsWith("/") && !p.startsWith("//");
      if (value?.schemaVersion !== 1 || value?.authentication?.mode !== "bearer" || typeof web?.clientId !== "string" || ![web.authorizePath, web.tokenPath, web.refreshPath, web.signOutPath].every(path))
        throw new Error("This cloud deployment does not offer browser sign-in");
      return web as WebAuthMetadata;
    })().catch((e) => {
      this.metadata = null;
      throw e;
    });
    return this.metadata;
  }

  /** Starts sign-in: redirects to Phantom's hosted page with a fresh PKCE challenge. */
  async begin() {
    const meta = await this.discover();
    const pending: Pending = { verifier: random(48), state: random(24), redirectUri: this.options.redirectUri };
    this.options.storage?.setItem(PENDING_KEY, JSON.stringify(pending));
    const url = new URL(meta.authorizePath, this.endpoint);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: meta.clientId,
      redirect_uri: pending.redirectUri,
      code_challenge: await pkceChallenge(pending.verifier),
      code_challenge_method: "S256",
      state: pending.state,
    }).toString();
    (this.options.navigate ?? ((u) => location.assign(u)))(url.toString());
  }

  /** Finishes a redirect (`?code=&state=`); returns false when the URL is not a callback. */
  async complete(url: URL): Promise<boolean> {
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    const failure = url.searchParams.get("error");
    if (!code && !failure) return false;
    const raw = this.options.storage?.getItem(PENDING_KEY);
    this.options.storage?.removeItem(PENDING_KEY);
    const pending: Pending | null = raw ? JSON.parse(raw) : null;
    if (failure) throw new Error("Sign-in was cancelled or refused.");
    if (!pending || !state || pending.state !== state) throw new Error("Sign-in response did not match this browser tab; start again.");
    const meta = await this.discover();
    const response = await this.fetch(new URL(meta.tokenPath, this.endpoint), {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json", [WEB_AUTH_HEADER]: "1" },
      body: JSON.stringify({ grant_type: "authorization_code", client_id: meta.clientId, code, code_verifier: pending.verifier, redirect_uri: pending.redirectUri }),
    });
    if (!response.ok) throw new Error(`Sign-in failed (HTTP ${response.status})`);
    this.accept(await response.json());
    return true;
  }

  /** Silent sign-in from the refresh cookie; false when there is no valid session. */
  resume(): Promise<boolean> {
    this.refreshing ??= (async () => {
      try {
        const meta = await this.discover();
        const response = await this.fetch(new URL(meta.refreshPath, this.endpoint), {
          method: "POST",
          credentials: "include",
          headers: { [WEB_AUTH_HEADER]: "1" },
        });
        if (!response.ok) {
          if (this.access) this.error = "Cloud sign-in expired; sign in again.";
          this.access = null;
          return false;
        }
        this.accept(await response.json());
        return true;
      } finally {
        this.refreshing = null;
        this.changed();
      }
    })();
    return this.refreshing;
  }

  private accept(value: any) {
    const token = value?.accessToken;
    const expiresAt = value?.expiresAt;
    if (typeof token !== "string" || !token || typeof expiresAt !== "number") throw new Error("Sign-in response omitted the access token");
    this.access = { token, expiresAt, subject: typeof value.subject === "string" ? value.subject : null };
    this.error = null;
    this.changed();
  }

  /** Development/testing: a tenant-scoped Phantom key, kept in memory for this tab only. */
  connectKey(token: string, subject: string) {
    if (!token.trim() || /[\r\n]/.test(token)) throw new Error("A tenant-scoped Phantom key is required");
    this.key = { token: token.trim(), subject };
    this.changed();
  }

  /** A current bearer token, refreshing a minute before expiry. */
  async token(): Promise<string> {
    if (this.key) return this.key.token;
    if (this.access && this.access.expiresAt - 60_000 > this.now()) return this.access.token;
    if (!(await this.resume()) || !this.access) throw new Error("Sign in to Suneiro Cloud first");
    return this.access.token;
  }

  /** After a 401: one refresh attempt. */
  async unauthorized(): Promise<boolean> {
    if (this.key) return false;
    this.access = null;
    return this.resume();
  }

    /** Forgets the tokens; the refresh cookie is revoked and cleared unless this tab only used a key. */
      async signOut() {
        const keyOnly = !!this.key && !this.access;
        this.access = null;
        this.key = null;
        this.error = null;
        this.changed();
        if (keyOnly) return;
        const meta = await this.discover().catch(() => null);
        if (meta)
          await this.fetch(new URL(meta.signOutPath, this.endpoint), { method: "POST", credentials: "include", headers: { [WEB_AUTH_HEADER]: "1" } }).catch(() => {});
      }
}
