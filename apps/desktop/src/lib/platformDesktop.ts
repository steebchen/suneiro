import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { ask, open } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import type { UpdateStatus } from "./api";
import type { FileDrop, Platform } from "./platform";

const inTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/** Subscribe to a Tauri event; the returned function also cancels a pending subscription. */
function subscribe<T>(event: string, handler: (payload: T) => void): () => void {
  let unlisten: (() => void) | undefined;
  let live = true;
  listen<T>(event, (e) => handler(e.payload))
    .then((u) => (live ? (unlisten = u) : u()))
    .catch(() => {});
  return () => {
    live = false;
    unlisten?.();
  };
}

let permission: Promise<boolean> | null = null;

/** Desktop (Tauri) implementation; identical to the calls the components made before. */
export const desktopPlatform: Platform = {
  kind: "desktop",
  openUrl: (url) => openUrl(url),
  async pickDirectory(options) {
    const path = await open({ directory: true, ...options });
    return typeof path === "string" ? path : null;
  },
  async pickFiles(options) {
    const picked = await open({ multiple: true, ...options });
    return Array.isArray(picked) ? picked : picked ? [picked] : [];
  },
  pickBlobs: async () => [],
  confirm: (message, options) => ask(message, options),
  async notify(title, body, claim) {
    if (!inTauri() || location.protocol === "http:") return;
    try {
      const n = await import("@tauri-apps/plugin-notification");
      permission ??= n.isPermissionGranted().then(async (granted) => granted || (await n.requestPermission()) === "granted");
      if ((await permission) && (await claim())) n.sendNotification({ title, body });
    } catch {
      // OS delivery is best effort; claims are durable and at-most-once.
    }
  },
  hasBadge: inTauri,
  async setBadgeCount(count) {
    try {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      await getCurrentWindow().setBadgeCount(count || undefined);
    } catch {}
  },
  onMenu: (handler) => subscribe<string>("menu", handler),
  onUpdate: (handler) => subscribe<UpdateStatus>("update", handler),
  onFileDrop(handler) {
    if (!inTauri()) return () => {};
    let unlisten: (() => void) | undefined;
    let live = true;
    void import("@tauri-apps/api/webview").then(({ getCurrentWebview }) =>
      getCurrentWebview()
        .onDragDropEvent((e) => {
          const p = e.payload;
          const drop: FileDrop = p.type === "leave" ? { type: "leave", paths: [] } : { type: p.type, paths: "paths" in p ? p.paths : [] };
          handler(drop);
        })
        .then((u) => (live ? (unlisten = u) : u())),
    );
    return () => {
      live = false;
      unlisten?.();
    };
  },
  reportError: (error) => invoke("report_error", { error }),
};
