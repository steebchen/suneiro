import { isSafeCloudBrowserUrl } from "./cloud";
import { platform } from "./platform";

export async function openCloudBrowser(url: string): Promise<void> {
  if (!isSafeCloudBrowserUrl(url))
    throw new Error("Invalid cloud authorization URL.");
  await platform.openUrl(url);
}
