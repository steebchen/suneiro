import type { RootClaude, RootModelChoice } from "../api";
import { errorText } from "./errorText";

/** Web: the user's own Claude for Root (`/v1/root/claude`). The cloud keeps the token or key; this app has it only from the paste until it is sent. */

/** The connection in the cloud's answer, or null when it isn't one. */
export function readClaude(value: any): RootClaude | null {
  const { kind, addedAt, state, inUse } = value ?? {};
  if ((kind !== "api_key" && kind !== "plan_token") || !["connected", "not_accepted", "ended"].includes(state)) return null;
  return { kind, addedAt: String(addedAt ?? ""), state, ...(inUse === false ? { inUse } : {}) };
}

/** What a model of the cloud's list says about who pays. */
export function payerOf(model: any): Pick<RootModelChoice, "payer" | "connect"> {
  if (model?.connect === true) return { connect: true };
  if (model?.payer === undefined || model.payer === null) return {};
  return { payer: ["claude_plan", "anthropic_key"].includes(model.payer) ? model.payer : "other" };
}

const PAYERS = { claude_plan: "your Claude plan", anthropic_key: "your Anthropic key", other: "not included in Suneiro Cloud" };
/** Beside the name of a model, wherever one can be chosen. */
export const payerText = ({ payer, connect }: Pick<RootModelChoice, "payer" | "connect">) => (connect ? "connect Claude" : payer ? PAYERS[payer] : "included in Suneiro Cloud");

/** In place of the model, where Root has none that can answer. */
export const CONNECTION_STATE: Record<Exclude<RootClaude["state"], "connected">, string> = {
  not_accepted: errorText({ code: "claude_refused" }),
  ended: errorText({ code: "claude_reconnect" }),
};

const statusOf = (error: unknown) => Number((error as { status?: unknown } | null)?.status) || 0;
const codeOf = (error: unknown) => String((error as { code?: unknown } | null)?.code ?? "");
/** These say the same wherever they come from. */
const SHARED = new Set(["unauthorized", "forbidden", "sign_in_again", "root_busy"]);

/** The cloud said no: nothing was changed. Anything else can have arrived. */
export function isRefusedClaude(error: unknown): boolean {
  const status = statusOf(error);
  return /claude/.test(codeOf(error)) || status === 507 || (status >= 400 && status < 500 && status !== 408);
}

/** One sentence per refusal; neither the cloud's own text nor the provider's is ever shown. */
export function claudeProblem(error: unknown, doing: "read" | "save" | "remove"): string {
  const code = codeOf(error);
  const known = errorText({ code });
  if (SHARED.has(code) || (/claude/.test(code) && known !== errorText(null))) return known;
  if (code === "storage_pressure" && statusOf(error) === 507) return errorText(error);
  if (statusOf(error) === 429) return "Too many requests. Wait a minute, then try again.";
  if (isRefusedClaude(error)) return doing === "save" ? "Suneiro Cloud didn't take this. Check it, then paste it again." : "Suneiro Cloud couldn't do that. Try again later.";
  return doing === "read" ? errorText({ status: 503 }) : "Suneiro Cloud didn't confirm this. Check your connection and try again.";
}
