import type { Platform } from "../platform";
import { openLoadingTab } from "./loadingTab";
import { permission, show } from "./notifications";

const none = () => () => {};

/** Browser implementation: no native menus, updater, folders or file paths. */
export const webPlatform: Platform = {
  kind: "web",
  async openUrl(url) {
    if (!/^https?:\/\//i.test(url)) throw new Error("Only http(s) links can be opened.");
    window.open(url, "_blank", "noopener,noreferrer");
  },
  openTab: openLoadingTab,
  pickDirectory: async () => null,
  pickFiles: async () => [],
  pickBlobs(accept) {
    return new Promise((resolve) => {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = accept;
      input.multiple = true;
      input.onchange = () => resolve([...(input.files ?? [])]);
      input.addEventListener("cancel", () => resolve([]));
      input.click();
    });
  },
  confirm: async (message, options) => window.confirm(options?.title ? `${options.title}\n\n${message}` : message),
  async notify(title, body, claim) {
    // Never the browser's own prompt here: that needs a click (`NotifyOffer`).
    if (document.hidden && permission() === "granted" && (await claim())) show(title, { body });
  },
  hasBadge: () => typeof navigator !== "undefined" && "setAppBadge" in navigator,
  async setBadgeCount(count) {
    const nav = navigator as Navigator & { setAppBadge?: (n?: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
    await (count ? nav.setAppBadge?.(count) : nav.clearAppBadge?.())?.catch(() => {});
  },
  onMenu: none,
  onUpdate: none,
  onFileDrop: none,
  async reportError(error) {
    // The web build sends no telemetry; keep errors visible in the console.
    console.error(error);
  },
};
