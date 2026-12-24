import { create } from "zustand";
import type { WebAuth } from "./webAuth";

/**
 * Web: a return from the hosted sign-in page signed nobody in, but this browser has a session.
 * The app opens that session and says so until the user closes the message, over a reload too
 * (sessionStorage): it may be another account than the one just used on that page. The app
 * can't know whether it is: a code that wasn't redeemed doesn't say whose it is.
 */
type Kept = {
  /** False when Suneiro Cloud didn't say what became of the sign-in. */
  refused: boolean;
  /** The account ID of the session it is about; missing until Suneiro Cloud has said whether there is one. */
  subject?: string | null;
};

const KEY = "suneiro.web.signInNotice";
/** Nothing came of a sign-in with one of these (webAuth.ts). */
const REFUSED = ["sign_in_again", "sign_in_cancelled", "sign_in_failed"];

export const useSignInNotice = create<{ kept: Kept | null }>(() => ({ kept: null }));

export const noticeOf = (error: unknown): Kept => ({ refused: REFUSED.includes((error as { code?: string } | null)?.code ?? "") });

/** From before a reload. */
export function storedNotice(): Kept | null {
  try {
    const kept = JSON.parse(sessionStorage.getItem(KEY) ?? "null");
    return typeof kept?.refused === "boolean" ? kept : null;
  } catch {
    return null;
  }
}

function keep(kept: Kept | null) {
  useSignInNotice.setState({ kept });
  try {
    if (kept) sessionStorage.setItem(KEY, JSON.stringify(kept));
    else sessionStorage.removeItem(KEY);
  } catch {}
}
export const closeNotice = () => keep(null);

/** Keeps the message for as long as the session it is about: not after a sign-out or for the next account. */
export function followNotice(auth: WebAuth, first: Kept | null) {
  keep(first);
  const follow = () => {
    const { kept } = useSignInNotice.getState();
    if (!kept) return;
    const { connected, subject } = auth.account();
    if (!connected) {
      if (auth.answered) keep(null);
    } else if (kept.subject === undefined) keep({ ...kept, subject });
    else if (kept.subject !== subject) keep(null);
  };
  follow();
  auth.onChange(follow);
}

/** `email`: only what Suneiro Cloud sent for this session. */
export function noticeText({ refused }: Kept, email?: string) {
  const what = refused
    ? `This browser was already signed in${email ? ` as ${email}` : ""}, so this sign-in was not used.`
    : `Suneiro Cloud didn't confirm this sign-in. This browser is signed in${email ? ` as ${email}` : ", maybe to another account"}.`;
  return `${what} To use another account, sign out first.`;
}
