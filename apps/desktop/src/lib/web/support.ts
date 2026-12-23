import { version } from "../../../package.json";
import { errorCode } from "../taskFailure";

/** Same invite as `discordUrl` in the website's site config (suneiro-web, src/lib/site.ts). */
export const DISCORD_URL = "https://discord.gg/EG6qxExkm9";
export const APP_VERSION: string = version;

export type SupportDetails = { taskId: string | null; code: string | null; at: number | null };

let lastError: { code: string; at: number } | null = null;

/** Remembers the code (never the text) of the last error Suneiro Cloud answered with. */
export function noteCloudError(code: unknown, at = Date.now()) {
  const known = errorCode(code);
  if (known) lastError = { code: known, at };
}
export const lastCloudError = () => lastError;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * What a user can paste into a support request: task ID, error code, time and app version.
 * Only validated identifiers get in, so no message, repository, account or token can.
 */
export function supportDetails({ taskId, code, at }: SupportDetails, now = Date.now()): string {
  return [
    `App: Suneiro web ${APP_VERSION}`,
    `Task: ${taskId && UUID.test(taskId) ? taskId : "none"}`,
    `Error: ${errorCode(code) ?? "none"}`,
    `Time: ${new Date(at ?? now).toISOString()}`,
  ].join("\n");
}
