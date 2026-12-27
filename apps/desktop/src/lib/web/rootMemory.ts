import type { RootMemory } from "../api";
import { errorText } from "./errorText";

/** Web: what Root remembers (`/v1/root/memories`): the entries as the cloud sends them, and why one wasn't saved or removed. */

/** One entry may have this much text. The cloud decides about everything else. */
const MAX_BYTES = 1024;

/** The text as the cloud keeps it, or the cloud's own refusal without asking it. */
export function checkText(words: string): string {
  const text = words.trim();
  if (!text || new TextEncoder().encode(text).length > MAX_BYTES) throw Object.assign(new Error("The text of an entry is 1 to 1024 bytes"), { code: "invalid_memory" });
  return text;
}

/** An entry of the cloud's answer, or null when it isn't one. */
export function readMemory(value: any): RootMemory | null {
  const { id, text, kind, projectId, source, createdAt, updatedAt } = value ?? {};
  if (typeof id !== "string" || !id || typeof text !== "string" || !text) return null;
  return {
    id,
    text,
    kind: kind === "project" ? "project" : "preference",
    projectId: typeof projectId === "string" && projectId ? projectId : null,
    source: source === "user" || source === "task" ? source : null,
    updatedAt: String(updatedAt ?? createdAt ?? ""),
  };
}

const LATER = "Suneiro Cloud couldn't do that. Try again later.";
const PROBLEMS: Record<string, string> = {
  invalid_memory: "This text is empty or too long to save. Change it and try again.",
  root_memory_secret: "This looks like a password or key, so it wasn't saved.",
  repository_forbidden: "Your account can't use this project any more. Choose another one.",
  root_memory_full: "Root's memory is full. Remove something first, then try again.",
  memory_not_found: "This entry is no longer there.",
  root_memory_unavailable: "Root's memory isn't available right now. Try again later.",
};
/** These say the same wherever they come from. */
const SHARED = new Set(["unauthorized", "forbidden", "sign_in_again"]);

const statusOf = (error: unknown) => Number((error as { status?: unknown } | null)?.status) || 0;
const codeOf = (error: unknown) => String((error as { code?: unknown } | null)?.code ?? "");

/** The cloud said no: nothing was changed. Anything else can have arrived. */
export function isRefusedMemory(error: unknown): boolean {
  const status = statusOf(error);
  return Object.hasOwn(PROBLEMS, codeOf(error)) || status === 507 || (status >= 400 && status < 500 && status !== 408);
}

/** One sentence per refusal; the cloud's own text is never shown. `reading`: the list itself couldn't be read. */
export function memoryProblem(error: unknown, reading = false): string {
  const code = codeOf(error);
  if (Object.hasOwn(PROBLEMS, code)) return PROBLEMS[code];
  if (SHARED.has(code) || (code === "storage_pressure" && statusOf(error) === 507)) return errorText(error);
  if (statusOf(error) === 429) return "Too many requests. Wait a minute, then try again.";
  if (isRefusedMemory(error)) return LATER;
  return reading ? errorText({ status: 503 }) : "Suneiro Cloud didn't confirm this. Check your connection and try again.";
}
