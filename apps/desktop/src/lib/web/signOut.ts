import { create } from "zustand";

/**
 * Web: the user signed out, and Suneiro Cloud hasn't confirmed it yet ("waiting") or didn't ("failed"). Set by WebAuth.
 * Not a part of the account: a copy of that read a moment before could bring an old state back.
 */
export const useSignOut = create<{ state: "waiting" | "failed" | null }>(() => ({ state: null }));
