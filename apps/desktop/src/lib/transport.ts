import type { CoreEvent } from "./api";
import { tauriTransport } from "./tauriTransport";

/**
 * How the UI reaches a backend. Every call in `api.ts` goes through the
 * current transport:
 * - `tauriTransport` (desktop, default): Tauri commands into the Rust core.
 * - `PhantomWebTransport` (web build): the cloud subset, straight to Phantom.
 */
export interface Transport {
  readonly kind: "tauri" | "web";
  /** Run a named command (same names and argument shapes as the Tauri commands). */
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
  /** Deliver core events in batches, like the desktop `subscribe` channel. */
  subscribe(onEvents: (events: CoreEvent[]) => void): Promise<void>;
  /** Open a byte stream (terminals); `onData`/`onExit` are passed as channels on desktop. */
  stream(
    command: string,
    args: Record<string, unknown>,
    onData: (data: Uint8Array) => void,
    onExit: () => void,
  ): Promise<void>;
  canOpenTask?(id: string): boolean;
}

let current: Transport = tauriTransport;

export function setTransport(next: Transport) {
  current = next;
}

export function transport(): Transport {
  return current;
}

/** Thrown by transports for commands that do not exist on that platform. */
export class UnsupportedCommand extends Error {
  constructor(readonly command: string, reason = "is not available in the web app; use the desktop app") {
    super(`${command} ${reason}`);
    this.name = "UnsupportedCommand";
  }
}
