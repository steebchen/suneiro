import { openUrl } from "@tauri-apps/plugin-opener";
import { isSafeCloudBrowserUrl } from "./cloud";

export async function openCloudBrowser(url: string): Promise<void> {
  if (!isSafeCloudBrowserUrl(url))
    throw new Error("Invalid cloud authorization URL.");
  await openUrl(url);
}
