import { Channel, invoke } from "@tauri-apps/api/core";
import type { CoreEvent } from "./api";
import type { Transport } from "./transport";

/** Desktop: Tauri commands and channels into the Rust core (unchanged behaviour). */
export const tauriTransport: Transport = {
  kind: "tauri",
  invoke: <T>(command: string, args?: Record<string, unknown>) => invoke<T>(command, args),
  subscribe(onEvents) {
    const channel = new Channel<CoreEvent[]>();
    channel.onmessage = onEvents;
    return invoke<void>("subscribe", { channel });
  },
  stream(command, args, onData, onExit) {
    const dataChannel = new Channel<ArrayBuffer>();
    dataChannel.onmessage = (buf) => onData(new Uint8Array(buf));
    const exitChannel = new Channel<boolean>();
    exitChannel.onmessage = onExit;
    return invoke<void>(command, { ...args, onData: dataChannel, onExit: exitChannel });
  },
};
