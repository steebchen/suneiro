import type { UpdateStatus } from "./api";
import { desktopPlatform } from "./platformDesktop";

export type FileDrop = { type: "enter" | "over" | "drop" | "leave"; paths: string[] };
export type DialogFilter = { name: string; extensions: string[] };

/** A tab that was opened in a click and shows a page of ours until its address is known. */
export type PendingTab = {
  /** Other words on that page. */
  say(text: string): void;
  /** Goes to the address, once; false when the tab was closed meanwhile. */
  go(url: string): boolean;
  /** Closes it, unless it has gone to its address. */
  close(): void;
};

/**
 * Native capabilities the UI uses outside of `api.ts`. Components call these
 * instead of importing `@tauri-apps/*`, so the same UI runs in a browser.
 */
export interface Platform {
  readonly kind: "desktop" | "web";
  openUrl(url: string): Promise<void>;
  /** Web: call it in the click itself, for an address that has yet to be asked for. null: the browser opened no tab. */
  openTab?(title: string, text: string): PendingTab | null;
  /** A folder path, or null when cancelled or unavailable (web). */
  pickDirectory(options?: { title?: string; defaultPath?: string }): Promise<string | null>;
  /** File paths (desktop). The web returns none; use `pickBlobs`. */
  pickFiles(options?: { title?: string; filters?: DialogFilter[] }): Promise<string[]>;
  /** Picked files as blobs (web). Desktop returns none; use `pickFiles`. */
  pickBlobs(accept: string): Promise<File[]>;
  confirm(message: string, options?: { title?: string; okLabel?: string }): Promise<boolean>;
  /** Shows a notification once `claim` confirms it was not shown before. */
  notify(title: string, body: string, claim: () => Promise<boolean>): Promise<void>;
  hasBadge(): boolean;
  setBadgeCount(count: number): Promise<void>;
  /** Native menu commands (desktop only). Returns an unsubscribe function. */
  onMenu(handler: (id: string) => void): () => void;
  /** Updater state (desktop only). */
  onUpdate(handler: (status: UpdateStatus) => void): () => void;
  /** Files dropped on the window, as paths (desktop only). */
  onFileDrop(handler: (drop: FileDrop) => void): () => void;
  reportError(error: unknown): Promise<void>;
}

let current: Platform = desktopPlatform;

export function setPlatform(next: Platform) {
  current = next;
}

/** Delegates to the installed platform, so callers can import it once at module load. */
export const platform: Platform = {
  get kind() {
    return current.kind;
  },
  openUrl: (url) => current.openUrl(url),
  openTab: (title, text) => current.openTab?.(title, text) ?? null,
  pickDirectory: (options) => current.pickDirectory(options),
  pickFiles: (options) => current.pickFiles(options),
  pickBlobs: (accept) => current.pickBlobs(accept),
  confirm: (message, options) => current.confirm(message, options),
  notify: (title, body, claim) => current.notify(title, body, claim),
  hasBadge: () => current.hasBadge(),
  setBadgeCount: (count) => current.setBadgeCount(count),
  onMenu: (handler) => current.onMenu(handler),
  onUpdate: (handler) => current.onUpdate(handler),
  onFileDrop: (handler) => current.onFileDrop(handler),
  reportError: (error) => current.reportError(error),
};

/** True in the web build (`vite build --mode web`). */
export const IS_WEB: boolean = (import.meta as { env?: { MODE?: string } }).env?.MODE === "web";
