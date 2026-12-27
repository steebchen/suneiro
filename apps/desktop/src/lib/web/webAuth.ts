import type { CloudAccount } from "../api";
import { isUnanswered } from "./errorText";
import { useSignOut } from "./signOut";
import { noteCloudError } from "./support";

/**
 * Browser sign-in for Suneiro Cloud (Phantom's web client, docs/WEB.md):
 * authorization code + PKCE (S256) through Phantom's hosted Ploy Auth sign-in
 * page, redirecting back to this app over HTTPS. The access token lives only
 * in memory; Phantom keeps the rotating refresh token in an HttpOnly, Secure,
 * SameSite=Strict cookie, so a reload signs in again with one refresh call.
 * No token is written to web storage. Only the one-time PKCE verifier and
 * state survive the redirect, in sessionStorage and, for other tabs, in a short
 * list in localStorage: the link in an email opens another tab, and every
 * sign-in can turn into creating an account or resetting a password on the
 * hosted page, where this app can't see it.
 *
 * The trade-off: an abandoned sign-in leaves its verifier readable by scripts
 * of this origin for up to 24 hours, or until the next clean-up (a start, a
 * return or a sign-out) if that is later. Without the matching code, which only
 * the redirect carries, it is worth nothing.
 *
 * The tabs of a browser share the refresh cookie, so they share one Ploy Auth
 * session, in which every new access token ends the one before it. So they also
 * share the token: a tab asks the others for it first (BroadcastChannel, memory
 * only), one tab at a time gets a new one, and the others take that over.
 */
export type WebAuthMetadata = { clientId: string; authorizePath: string; tokenPath: string; refreshPath: string; signOutPath: string; accounts: { path: string; signup: boolean } | null };
/** The deployment's hosted pages. */
export type AuthPage = "signIn" | "signUp" | "resetPassword";
type Access = { token: string; expiresAt: number; subject: string | null; email: string | null };
/**
 * Between the tabs of this origin. `renewed`: the newest token of the refresh cookie's session. `signedOut`: a tab
 * signs that account out, and, once Suneiro Cloud has confirmed it, `ended`.
 */
type TabMessage = { type: "ask"; id: string } | { type: "answer"; id: string; access: Access } | { type: "renewed"; access: Access } | { type: "signedOut"; subject: string | null; ended: boolean };
/** The task to open after a sign-in. `owner`: only for this account, which was open when its session ended. */
export type Destination = { task: string; owner?: { subject: string | null } };
/** `shared`: also in the list for other tabs, which then decides whether it was used. */
type Pending = { verifier: string; state: string; redirectUri: string; shared?: boolean; destination?: Destination };
/** A started flow in the list for other tabs. A destination of one account isn't in it. */
type Waiting = { verifier: string; state: string; redirectUri: string; expiresAt: number; destination?: Destination };

const PENDING_KEY = "suneiro.webAuth.pending";
const LINK_KEY = "suneiro.webAuth.pendingLink";
/** This tab was asked to sign out, and Suneiro Cloud hasn't confirmed it: a reload must not open the account again. */
const SIGN_OUT_KEY = "suneiro.webAuth.signOut";
/** How long the verification email's link works. */
const LINK_TTL_MS = 86_400_000;
/** More started flows than this aren't kept for other tabs; the oldest go first. */
const MAX_WAITING = 10;
const REFRESH_LOCK = "suneiro.webAuth.refresh";
/** How long a tab waits for the other tabs' token. Meanwhile it reads the metadata it may need next. */
const TABS_ANSWER_MS = 250;
/**
 * How long it waits for another tab's refresh. Then it goes on alone, so that a tab that hangs stops nobody. The
 * other tab's refresh token may be used by then: for 10 s Ploy Auth answers it again with the same new token, after
 * that it ends the session in every tab. So this stays well below 10 s.
 */
const REFRESH_WAIT_MS = 5_000;
const isWaiting = (entry: any): entry is Waiting => typeof entry?.expiresAt === "number" && [entry.verifier, entry.state, entry.redirectUri].every((v) => typeof v === "string");
/** Whether the hosted page sent the browser back with an answer (`?code=` or `?error=`). */
export const isReturn = ({ searchParams }: URL) => !!(searchParams.get("code") || searchParams.get("error"));
/** Required by Phantom on refresh/sign-out: forces a CORS preflight (CSRF guard). */
export const WEB_AUTH_HEADER = "X-Phantom-Web";

/** `code` picks the sentence the user reads (errorText.ts). */
const authError = (code: string, message: string) => Object.assign(new Error(message), { code });
/** Browsers report an unreachable server only as "Failed to fetch" / "Load failed", and one that took too long as an abort. */
export function cloudUnreachable() {
  noteCloudError("cloud_unreachable");
  return authError("cloud_unreachable", "Suneiro Cloud can't be reached right now. Check your connection and try again.");
}

const accountChanged = () => authError("account_changed", "This browser is signed in to another account now.");

/** How long Suneiro Cloud has to answer while the app starts, and to a sign-out. Nothing else has a limit: no stream and no other write. */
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
  /** The browser's locks between tabs (default: `navigator.locks`). */
  locks?: Pick<LockManager, "request">;
  /** To the other tabs of this browser (a `BroadcastChannel`). Without it each tab gets its own tokens. */
  tabs?: Pick<BroadcastChannel, "postMessage" | "onmessage">;
  navigate?: (url: string) => void;
  /** The browser's session is another account's now. This page gets no token any more and has to go. */
  onAccountChange?: () => void;
  /** The user signed out in another tab. */
  onSignedOut?: () => void;
  /** Where a sign-in that starts now leads. It stays in this browser, beside the verifier. */
  destination?: () => Destination | null;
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
  /** The last check said clearly whether there is a session: a token or a 401. */
  private clear = false;
  private signOuts = 0;
  /** `access` belongs to the refresh cookie's session, as far as this tab knows: another tab may use it. */
  private sharing = false;
  /** Tokens Suneiro Cloud refused: no other tab's answer brings one back. */
  private refused = new Set<string>();
  /** The question to the other tabs that is open now. */
  private asked: { id: string; end: () => void } | null = null;
  /** Another tab's token, for this tab's next step towards one. */
  private offered: Access | null = null;
  /** A sign-out without a confirmation. No session is opened until there is one. */
  private signingOut: "waiting" | "failed" | null = null;
  /** The account this page works for, also after its session expired. It never takes a token of another one. */
  private opened: { subject: string | null } | null = null;
  private left = false;
  /** Whom `signingOut` is about, for the other tabs: "Try again" has no token any more. */
  private signingOutOf: string | null = null;
  private listeners = new Set<() => void>();
  /** Where the sign-in leads that came back to this page (`complete`), whether or not it signed somebody in. Not checked. */
  destination: Destination | null = null;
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
    if (options.tabs) options.tabs.onmessage = ({ data }: MessageEvent<TabMessage>) => this.hear(data);
    try {
      const kept = options.storage?.getItem(SIGN_OUT_KEY);
      if (kept) this.signingOut = "failed";
      this.signingOutOf = JSON.parse(kept ?? "null")?.subject ?? null;
    } catch {}
    useSignOut.setState({ state: this.signingOut });
  }

  onChange(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private changed() {
    for (const l of this.listeners) l();
  }
  /** Until something changes, or for as long as another tab has to answer. */
  private change() {
    return new Promise<void>((resolve) => {
      const end = () => {
        clearTimeout(timer);
        off();
        resolve();
      };
      const timer = setTimeout(end, TABS_ANSWER_MS);
      const off = this.onChange(end);
    });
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

  /** Suneiro Cloud has said clearly whether there is a session. */
  get answered() {
    return this.clear;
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
    const destination = this.options.destination?.() ?? undefined;
    const waiting: Waiting = { ...pending, expiresAt: this.now() + LINK_TTL_MS, ...(destination && !destination.owner ? { destination } : {}) };
    const shared = await this.oneTabAtATime(() => this.writeWaiting([...this.readWaiting().waiting, waiting].slice(-MAX_WAITING)));
    this.options.storage?.setItem(PENDING_KEY, JSON.stringify({ ...pending, shared, destination }));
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

  /** Changes the list of waiting flows while no other tab does. `step` never throws. */
  private async oneTabAtATime<T>(step: () => T): Promise<T> {
    const locks = this.options.locks ?? globalThis.navigator?.locks;
    if (!locks) return step();
    try {
      return await locks.request(LINK_KEY, step);
    } catch {
      return step();
    }
  }

  /** The flows other tabs may finish, without expired ones. One object instead of a list is from an earlier version. */
  private readWaiting(): { waiting: Waiting[]; readable: boolean } {
    try {
      const kept: unknown = JSON.parse(this.options.linkStorage?.getItem(LINK_KEY) ?? "[]");
      const entries: unknown[] = Array.isArray(kept) ? kept : [kept];
      const valid = entries.filter(isWaiting);
      return { waiting: valid.filter((entry) => entry.expiresAt > this.now()), readable: valid.length === entries.length };
    } catch {
      return { waiting: [], readable: false };
    }
  }

  /** False when the storage didn't take it. */
  private writeWaiting(waiting: Waiting[]): boolean {
    const { linkStorage } = this.options;
    if (!linkStorage) return false;
    try {
      if (waiting.length) linkStorage.setItem(LINK_KEY, JSON.stringify(waiting));
      else linkStorage.removeItem(LINK_KEY);
      return true;
    } catch {
      return false;
    }
  }

  /** The started request this response belongs to, this tab's or another one's. No tab gets it a second time. */
  private async takePending(state: string | null): Promise<Pending | null> {
    const { storage } = this.options;
    let here: Pending | null = null;
    try {
      here = JSON.parse(storage?.getItem(PENDING_KEY) ?? "null");
    } catch {}
    storage?.removeItem(PENDING_KEY);
    const matches = (p: Pending | null) => !!p && !!state && p.state === state;
    const { link, decides } = await this.oneTabAtATime(() => {
      const { waiting, readable } = this.readWaiting();
      const written = this.writeWaiting(waiting.filter((entry) => !matches(entry)));
      // What can't be removed isn't handed out: another tab could take it as well.
      return { link: (written && waiting.find(matches)) || null, decides: readable && written };
    });
    this.destination = (matches(here) ? here : link)?.destination ?? null;
    // This tab's own copy counts only when the list can't say whether another tab used it.
    return matches(here) && !(here!.shared && decides) ? here : link;
  }

  /** Finishes a redirect (`?code=&state=`); returns false when the URL is not a callback. */
  async complete(url: URL, limit?: AbortSignal): Promise<boolean> {
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    const failure = url.searchParams.get("error");
    if (!isReturn(url)) return false;
    const pending = await this.takePending(state);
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

  private hear(message: TabMessage) {
    if (this.left || this.key) return;
    switch (message.type) {
      case "ask":
        if (this.sharing && this.usable()) this.tell({ type: "answer", id: message.id, access: this.access! });
        return;
      case "answer":
        if (message.id === this.asked?.id) this.offer(message.access);
        return;
      case "signedOut":
        if (!this.access || this.access.subject !== message.subject) return;
        this.sharing = false;
        // Suneiro Cloud decides: it refuses this tab, too, once the session has ended.
        if (message.ended) void this.unauthorized().then((signedIn) => signedIn || this.options.onSignedOut?.()).catch(() => {});
        return;
      case "renewed":
        // A tab without an account takes it only if it is looking for one.
        if (!this.access) return this.offer(message.access);
        if (this.refused.has(message.access.token)) return;
        try {
          this.adopt(message.access);
        } catch {
          // Another account's: this page has been left.
        }
        this.asked?.end();
    }
  }
  private tell(message: TabMessage) {
    this.options.tabs?.postMessage(message);
  }

  /** Asks the other tabs for their token, which is then `offered`. */
  private askTabs(): Promise<void> {
    const id = random(9);
    return new Promise((resolve) => {
      const end = () => {
        clearTimeout(timer);
        this.asked = null;
        resolve();
      };
      const timer = setTimeout(end, TABS_ANSWER_MS);
      this.asked = { id, end };
      this.tell({ type: "ask", id });
    });
  }
  private offer(access: Access) {
    if (this.refused.has(access.token)) return;
    this.offered = access;
    this.asked?.end();
  }

  private locks() {
    return this.options.tabs ? (this.options.locks ?? globalThis.navigator?.locks) : undefined;
  }
  /** `step`, unless another tab is getting a token: then null. */
  private async ifFree(step: () => Promise<boolean>): Promise<boolean | null> {
    const locks = this.locks();
    if (!locks) return step();
    let begun = false;
    try {
      return await locks.request(REFRESH_LOCK, { ifAvailable: true }, async (lock) => {
        begun = !!lock;
        return lock ? step() : null;
      });
    } catch (e) {
      if (begun) throw e;
      return step();
    }
  }
  /** Until the tab that is getting a token has ended, or `limit`. */
  private async otherTab(limit = AbortSignal.timeout(REFRESH_WAIT_MS)) {
    await this.locks()?.request(REFRESH_LOCK, { signal: limit }, () => {}).catch(() => {});
  }

  private usable() {
    return !!this.access && this.access.expiresAt - 60_000 > this.now();
  }

  /**
   * Silent sign-in from another tab's token or the refresh cookie; false when there is no valid
   * session. Throws when Suneiro Cloud doesn't answer or can't say right now (429, 5xx): the user
   * stays signed in.
   * Throws too when the session is another account's than this page's.
   */
  resume(limit?: AbortSignal): Promise<boolean> {
    if (this.left) return Promise.reject(accountChanged());
    if (this.signingOut) return Promise.resolve(false);
    this.refreshing ??= (async () => {
      const { signOuts } = this;
      try {
        const metadata = this.discover(limit);
        metadata.catch(() => {});
        /** Null while this tab has to get a token itself. */
        const ready = () => {
          if (this.left) throw accountChanged();
          if (signOuts !== this.signOuts) return false;
          const other = this.offered;
          this.offered = null;
          if (other && !this.usable()) this.adopt(other);
          return this.options.tabs && this.usable() ? true : null;
        };
        const renew = async () => ready() ?? this.refresh(await metadata, signOuts, limit);
        this.offered = null;
        // Nothing here waits for a timer while it holds the lock: a hidden tab's run once a minute.
        for (let wait: AbortSignal | undefined; ; ) {
          if (this.options.tabs && ready() === null) await this.askTabs();
          const done = ready() ?? (await this.ifFree(renew));
          if (done !== null) return done;
          if (wait?.aborted) return await renew();
          // Then it asks again: the tab that was first has the new token.
          await this.otherTab((wait ??= AbortSignal.timeout(REFRESH_WAIT_MS)));
        }
      } catch (e) {
        if (signOuts === this.signOuts) this.clear = false;
        if (!this.access && signOuts === this.signOuts) this.unanswered = isUnanswered(e) ? e : null;
        throw e;
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  private async refresh(meta: WebAuthMetadata, signOuts: number, limit?: AbortSignal): Promise<boolean> {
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
    this.clear = response.status === 401;
    this.changed();
    return false;
  }

  private accept(value: any) {
    const token = value?.accessToken;
    const expiresAt = value?.expiresAt;
    if (typeof token !== "string" || !token || typeof expiresAt !== "number") throw new Error("Sign-in response omitted the access token");
    const access: Access = { token, expiresAt, subject: typeof value.subject === "string" ? value.subject : null, email: typeof value.email === "string" && value.email.length <= 320 && value.email.includes("@") ? value.email : null };
    // Also when this page has to go: another tab must not hand its old account's token to the reloaded one.
    if (!this.left) this.tell({ type: "renewed", access });
    this.adopt(access);
  }

  /** Every token comes through here, this tab's own and another tab's. */
  private adopt(access: Access) {
    if (this.left || (this.opened && this.opened.subject !== access.subject)) this.leave();
    this.opened = { subject: access.subject };
    if (this.signingOut) this.setSigningOut(null);
    this.access = access;
    this.sharing = true;
    this.error = null;
    this.unanswered = null;
    this.clear = true;
    this.changed();
  }

  /** Whatever still waits for a token began as the last account, so it gets none. */
  private leave(): never {
    if (this.left) throw accountChanged();
    this.left = true;
    this.access = null;
    this.clear = false;
    this.options.onAccountChange?.();
    this.changed();
    throw accountChanged();
  }

  private setSigningOut(state: "waiting" | "failed" | null, subject: string | null = null) {
    this.signingOut = state;
    this.signingOutOf = subject;
    useSignOut.setState({ state });
    try {
      if (state) this.options.storage?.setItem(SIGN_OUT_KEY, JSON.stringify({ subject }));
      else this.options.storage?.removeItem(SIGN_OUT_KEY);
    } catch {}
  }

  /** Development/testing: a tenant-scoped Phantom key, kept in memory for this tab only. */
  connectKey(token: string, subject: string) {
    if (!token.trim() || /[\r\n]/.test(token)) throw new Error("A tenant-scoped Suneiro Cloud key is required");
    this.key = { token: token.trim(), subject };
    this.unanswered = null;
    this.changed();
  }

  /** A current bearer token, refreshing a minute before expiry. */
  async token(limit?: AbortSignal): Promise<string> {
    if (this.key) return this.key.token;
    if (this.usable()) return this.access!.token;
    if (!(await this.resume(limit)) || !this.access) throw new Error("Sign in to Suneiro Cloud first");
    return this.access.token;
  }

  /** After a 401: one refresh attempt, unless there is a newer token than the refused one (`used`) already. */
  async unauthorized(limit?: AbortSignal, used?: string): Promise<boolean> {
    if (this.key) return false;
    if (used && this.usable() && this.access!.token !== used) return true;
    if (this.access) this.refused.add(this.access.token);
    // Not used again, but the user is signed out only when Suneiro Cloud refuses a new one.
    if (this.access) this.access = { ...this.access, expiresAt: 0 };
    return this.resume(limit);
  }

  /** Whether there is a newer token than `used`, this tab's or another one's: that ends the streams of the old one. */
  async replaced(used: string): Promise<boolean> {
    // Another tab may be getting it right now. The lock can be free a moment before its message is here.
    if (this.access?.token === used && (await this.ifFree(async () => true)) === null) {
      await this.otherTab();
      if (this.access?.token === used) await this.change();
    }
    return this.usable() && this.access!.token !== used;
  }

  /**
   * Forgets the tokens and every started sign-in at once, and asks Suneiro Cloud to end the browser's session
   * unless this tab only used a key. Until that is confirmed the app says so (`useSignOut`), after a reload too.
   */
  async signOut(limit = startLimit()) {
    const keyOnly = !!this.key && !this.access;
    const subject = this.access?.subject ?? this.signingOutOf ?? this.opened?.subject ?? null;
    this.access = null;
    this.key = null;
    this.error = null;
    this.unanswered = null;
    const id = ++this.signOuts;
    if (!keyOnly) {
      this.clear = false;
      this.setSigningOut("waiting", subject);
    }
    this.changed();
    this.options.storage?.removeItem(PENDING_KEY);
    await this.oneTabAtATime(() => this.writeWaiting([]));
    if (keyOnly) return;
    // From now on no new tab gets this session's token from another one.
    this.tell({ type: "signedOut", subject, ended: false });
    const ended = await this.endSession(limit).catch(() => false);
    if (ended) this.tell({ type: "signedOut", subject, ended: true });
    if (id !== this.signOuts) return;
    this.clear = ended;
    this.setSigningOut(ended ? null : "failed", ended ? null : subject);
    this.changed();
  }

  /** False when Suneiro Cloud refused. A 401 says that there is no session any more. */
  private async endSession(limit: AbortSignal): Promise<boolean> {
    // A refresh on its way could set its cookie after this one is cleared, and the session would be back.
    limit.throwIfAborted();
    if (this.refreshing) await Promise.race([this.refreshing.catch(() => {}), new Promise((_, reject) => limit.addEventListener("abort", reject))]);
    const meta = await this.discover(limit);
    const response = await this.fetch(new URL(meta.signOutPath, this.endpoint), { method: "POST", credentials: "include", headers: { [WEB_AUTH_HEADER]: "1" }, ...until(limit) });
    const ended = response.ok || response.status === 401;
    if (!ended) noteCloudError(`sign_out_http_${response.status}`);
    return ended;
  }
}
