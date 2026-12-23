import type { CloudAccount } from "../api";
import { isUnanswered } from "./errorText";
import { noteCloudError } from "./support";

/**
 * Browser sign-in for Suneiro Cloud (Phantom's web client, docs/WEB.md):
 * authorization code + PKCE (S256) through Phantom's hosted Ploy Auth sign-in
 * page, redirecting back to this app over HTTPS. The access token lives only
 * in memory; Phantom keeps the rotating refresh token in an HttpOnly, Secure,
 * SameSite=Strict cookie, so a reload signs in again with one refresh call.
 * No token is written to web storage. Only the one-time PKCE verifier and
 * state survive the redirect, in sessionStorage; for creating an account or
 * resetting a password also in localStorage (24 hours at most), because the
 * link in the email opens another tab.
 */
export type WebAuthMetadata = { clientId: string; authorizePath: string; tokenPath: string; refreshPath: string; signOutPath: string; accounts: { path: string; signup: boolean } | null };
/** The deployment's hosted pages. */
export type AuthPage = "signIn" | "signUp" | "resetPassword";
type Access = { token: string; expiresAt: number; subject: string | null; email: string | null };
type Pending = { verifier: string; state: string; redirectUri: string; expiresAt?: number };

const PENDING_KEY = "suneiro.webAuth.pending";
const LINK_KEY = "suneiro.webAuth.pendingLink";
/** How long the verification email's link works. */
const LINK_TTL_MS = 86_400_000;
/** Required by Phantom on refresh/sign-out: forces a CORS preflight (CSRF guard). */
export const WEB_AUTH_HEADER = "X-Phantom-Web";

/** `code` picks the sentence the user reads (errorText.ts). */
const authError = (code: string, message: string) => Object.assign(new Error(message), { code });
/** Browsers report an unreachable server only as "Failed to fetch" / "Load failed", and one that took too long as an abort. */
export function cloudUnreachable() {
  noteCloudError("cloud_unreachable");
  return authError("cloud_unreachable", "Suneiro Cloud can't be reached right now. Check your connection and try again.");
}

/** How long Suneiro Cloud has to answer while the app starts. After that nothing has a limit: no stream and no write. */
const START_LIMIT_MS = 15_000;
export const startLimit = () => AbortSignal.timeout(START_LIMIT_MS);
const until = (limit?: AbortSignal) => (limit ? { signal: limit } : {});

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
  /** Shared between tabs, for flows that continue from an email link. */
  linkStorage?: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  navigate?: (url: string) => void;
  now?: () => number;
};

export class WebAuth {
  private access: Access | null = null;
  private key: { token: string; subject: string } | null = null;
  private metadata: Promise<WebAuthMetadata> | null = null;
  private refreshing: Promise<boolean> | null = null;
  private error: string | null = null;
  /** Why it isn't known whether there is a session: Suneiro Cloud didn't say. */
  private unanswered: unknown = null;
  private signOuts = 0;
  private listeners = new Set<() => void>();
  readonly endpoint: string;
  private readonly fetch: typeof fetch;
  private readonly now: () => number;

  constructor(private options: WebAuthOptions) {
    this.endpoint = options.endpoint.replace(/\/+$/, "");
    const request = options.fetch ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
    this.fetch = async (...args) => {
      try {
        return await request(...args);
      } catch {
        throw cloudUnreachable();
      }
    };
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
    return { configured: !!this.endpoint, connected: !!(this.key || this.access), endpoint: this.endpoint, subject, error: this.error, ...(!this.key && this.access?.email ? { email: this.access.email } : {}) };
  }

  /** The answer can also stop halfway. */
  private async body(response: Response): Promise<any> {
    try {
      return await response.json();
    } catch {
      throw cloudUnreachable();
    }
  }

  /** Throws while Suneiro Cloud hasn't said whether there is a session: that is not signed out. */
  assertAnswered() {
    if (this.unanswered) throw this.unanswered;
  }

  /** `GET /.well-known/phantom`: the deployment must advertise its web client. */
  discover(limit?: AbortSignal): Promise<WebAuthMetadata> {
    this.metadata ??= (async () => {
      const response = await this.fetch(`${this.endpoint}/.well-known/phantom`, { credentials: "omit", ...until(limit) });
      if (!response.ok) {
        noteCloudError(`cloud_http_${response.status}`);
        throw authError("cloud_unavailable", `Suneiro Cloud is unavailable (HTTP ${response.status})`);
      }
      const value = await this.body(response);
      const web = value?.authentication?.web;
      const path = (p: unknown) => typeof p === "string" && p.startsWith("/") && !p.startsWith("//");
      if (value?.schemaVersion !== 1 || value?.authentication?.mode !== "bearer" || typeof web?.clientId !== "string" || ![web.authorizePath, web.tokenPath, web.refreshPath, web.signOutPath].every(path))
        throw authError("sign_in_unavailable", "This cloud deployment does not offer browser sign-in");
      const ploy = value.authentication.ployAuth;
      return { ...web, accounts: path(ploy?.path) ? { path: ploy.path.replace(/\/+$/, ""), signup: ploy.signup === true } : null } as WebAuthMetadata;
    })().catch((e) => {
      this.metadata = null;
      throw e;
    });
    return this.metadata;
  }

  /** Opens a hosted page with a fresh PKCE challenge. */
  async begin(page: AuthPage = "signIn") {
    const url = await this.pageUrl(page);
    (this.options.navigate ?? ((u) => location.assign(u)))(url);
  }

  /**
   * The hosted page's URL. Creating an account and resetting a password happen on the
   * deployment's Ploy Auth pages, which return to the same authorize request afterwards
   * (a path on their own origin, so it is an allowed return target): the user signs in
   * there and lands back in this app.
   */
  async pageUrl(page: AuthPage): Promise<string> {
    const meta = await this.discover();
    if (page !== "signIn" && !meta.accounts) throw authError("accounts_unavailable", "This cloud deployment does not offer accounts on the web");
    if (page === "signUp" && !meta.accounts!.signup) throw authError("sign_up_unavailable", "Creating an account is not available on this cloud deployment");
    const pending: Pending = { verifier: random(48), state: random(24), redirectUri: this.options.redirectUri };
    this.options.storage?.setItem(PENDING_KEY, JSON.stringify(pending));
    if (page !== "signIn") this.options.linkStorage?.setItem(LINK_KEY, JSON.stringify({ ...pending, expiresAt: this.now() + LINK_TTL_MS }));
    const url = new URL(meta.authorizePath, this.endpoint);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: meta.clientId,
      redirect_uri: pending.redirectUri,
      code_challenge: await pkceChallenge(pending.verifier),
      code_challenge_method: "S256",
      state: pending.state,
    }).toString();
    if (page === "signIn") return url.toString();
    const hosted = new URL(`${meta.accounts!.path}/${page === "signUp" ? "sign-up" : "forgot-password"}`, this.endpoint);
    hosted.searchParams.set("redirectTo", url.pathname + url.search);
    return hosted.toString();
  }

  /** The started request this response belongs to: this tab's, or one continued from an email link. */
  private takePending(state: string | null): Pending | null {
    const { storage, linkStorage } = this.options;
    const read = (from: typeof storage, key: string): Pending | null => {
      try {
        return JSON.parse(from?.getItem(key) ?? "null");
      } catch {
        return null;
      }
    };
    const here = read(storage, PENDING_KEY);
    storage?.removeItem(PENDING_KEY);
    const link = read(linkStorage, LINK_KEY);
    const expired = !!link && !(typeof link.expiresAt === "number" && link.expiresAt > this.now());
    const matches = (p: Pending | null) => !!p && !!state && p.state === state;
    if (expired || matches(link)) linkStorage?.removeItem(LINK_KEY);
    return matches(here) ? here : !expired && matches(link) ? link : null;
  }

  /** Finishes a redirect (`?code=&state=`); returns false when the URL is not a callback. */
  async complete(url: URL, limit?: AbortSignal): Promise<boolean> {
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    const failure = url.searchParams.get("error");
    if (!code && !failure) return false;
    const pending = this.takePending(state);
    if (failure) throw authError("sign_in_cancelled", "Sign-in was cancelled or refused.");
    if (!pending) throw authError("sign_in_again", "This sign-in did not match this browser, or its link was already used. Sign in again to continue.");
    const meta = await this.discover(limit);
    const response = await this.fetch(new URL(meta.tokenPath, this.endpoint), {
      method: "POST",
      ...until(limit),
      credentials: "include",
      headers: { "Content-Type": "application/json", [WEB_AUTH_HEADER]: "1" },
      body: JSON.stringify({ grant_type: "authorization_code", client_id: meta.clientId, code, code_verifier: pending.verifier, redirect_uri: pending.redirectUri }),
    });
    if (!response.ok) {
      noteCloudError(`sign_in_http_${response.status}`);
      throw authError("sign_in_failed", `Sign-in failed (HTTP ${response.status})`);
    }
    this.accept(await this.body(response));
    return true;
  }

  /**
   * Silent sign-in from the refresh cookie; false when there is no valid session. Throws when
   * Suneiro Cloud doesn't answer or can't say right now (429, 5xx): the user stays signed in.
   */
  resume(limit?: AbortSignal): Promise<boolean> {
    this.refreshing ??= (async () => {
      const { signOuts } = this;
      try {
        const meta = await this.discover(limit);
        const response = await this.fetch(new URL(meta.refreshPath, this.endpoint), {
          method: "POST",
          credentials: "include",
          headers: { [WEB_AUTH_HEADER]: "1" },
          ...until(limit),
        });
        if (response.status === 429 || response.status >= 500) {
          noteCloudError(`cloud_http_${response.status}`);
          throw authError("cloud_unavailable", `Suneiro Cloud is unavailable (HTTP ${response.status})`);
        }
        const value = response.ok ? await this.body(response) : null;
        // Signed out meanwhile: this answer signs nobody in again.
        if (signOuts !== this.signOuts) return false;
        if (response.ok) {
          this.accept(value);
          return true;
        }
        if (this.access) this.error = "Cloud sign-in expired; sign in again.";
        this.access = null;
        this.unanswered = null;
        this.changed();
        return false;
      } catch (e) {
        if (!this.access && signOuts === this.signOuts) this.unanswered = isUnanswered(e) ? e : null;
        throw e;
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  private accept(value: any) {
    const token = value?.accessToken;
    const expiresAt = value?.expiresAt;
    if (typeof token !== "string" || !token || typeof expiresAt !== "number") throw new Error("Sign-in response omitted the access token");
    this.access = { token, expiresAt, subject: typeof value.subject === "string" ? value.subject : null, email: typeof value.email === "string" && value.email.length <= 320 && value.email.includes("@") ? value.email : null };
    this.error = null;
    this.unanswered = null;
    this.changed();
  }

  /** Development/testing: a tenant-scoped Phantom key, kept in memory for this tab only. */
  connectKey(token: string, subject: string) {
    if (!token.trim() || /[\r\n]/.test(token)) throw new Error("A tenant-scoped Phantom key is required");
    this.key = { token: token.trim(), subject };
    this.unanswered = null;
    this.changed();
  }

  /** A current bearer token, refreshing a minute before expiry. */
  async token(limit?: AbortSignal): Promise<string> {
    if (this.key) return this.key.token;
    if (this.access && this.access.expiresAt - 60_000 > this.now()) return this.access.token;
    if (!(await this.resume(limit)) || !this.access) throw new Error("Sign in to Suneiro Cloud first");
    return this.access.token;
  }

  /** After a 401: one refresh attempt. */
  async unauthorized(limit?: AbortSignal): Promise<boolean> {
    if (this.key) return false;
    // Not used again, but the user is signed out only when Suneiro Cloud refuses a new one.
    if (this.access) this.access = { ...this.access, expiresAt: 0 };
    return this.resume(limit);
  }

    /** Forgets the tokens; the refresh cookie is revoked and cleared unless this tab only used a key. */
      async signOut() {
        const keyOnly = !!this.key && !this.access;
        this.access = null;
        this.key = null;
        this.error = null;
        this.unanswered = null;
        this.signOuts++;
        this.changed();
        if (keyOnly) return;
        const meta = await this.discover().catch(() => null);
        if (meta)
          await this.fetch(new URL(meta.signOutPath, this.endpoint), { method: "POST", credentials: "include", headers: { [WEB_AUTH_HEADER]: "1" } }).catch(() => {});
      }
}
