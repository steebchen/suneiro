import type { Catalog, Payer, Switching } from "./api";
import { AGENT_NAMES } from "./models";

/** The models that Suneiro Cloud's available agents offer, in the server's order. */
export const offeredModels = (catalogs: Record<string, Catalog>) =>
  Object.entries(catalogs).flatMap(([family, { models }]) => models.map(({ value, name }) => ({ family, model: value, name })));

/** What a new list says about names, on top of what earlier ones said: a model that is gone keeps its name. */
export function learnNames(known: Record<string, string>, catalogs: Record<string, Catalog>): Record<string, string> {
  return { ...known, ...Object.fromEntries(offeredModels(catalogs).map(({ family, model, name }) => [nameKey(family, model), name])) };
}
export const nameKey = (family: string, model: string) => `${family}:${model}`;

const isPayer = (value: unknown): value is Payer => value === "ploy_ai" || value === "api_key";
/** Who can pay for the models of an agent, as the cloud lists it. */
export const payersOf = (agent: any): Payer[] => (Array.isArray(agent?.credentialModes) ? agent.credentialModes : [agent?.credentialMode]).filter(isPayer);
export const taskPayer = (agent: any): Payer | undefined => (isPayer(agent?.credentialSource) ? agent.credentialSource : undefined);
/** Who pays after a switch: as before where that is possible, else the other agent's usual payer. Always sent, so it never changes unseen. */
export const payerAfter = (payers: Payer[], present: Payer | undefined, same: boolean): Payer | undefined => (same || (present && payers.includes(present)) ? present : (payers[0] ?? present));
export const PAYER_TEXT: Record<Payer, string> = { ploy_ai: "included in your plan", api_key: "your own API key" };

/** What the next turn changes, read from a task whose choice waits. As `switching` in crates/core/src/cloud/model.rs. */
export function switchingOf(task: Record<string, any>, canPlan: (family: string) => boolean): Switching | undefined {
  const { agent, nextAgent: next } = task;
  if (typeof agent?.family !== "string" || typeof next?.family !== "string") return undefined;
  const payer = taskPayer(next);
  return {
    from: agent.family,
    planOff: agent.plan === true && next.plan !== true && !canPlan(next.family),
    payer: payer && payer !== taskPayer(agent) ? payer : null,
    images: agent.family !== next.family && Array.isArray(task.attachments) && task.attachments.length > 0,
  };
}
export const noPlanText = (family: string) => `${AGENT_NAMES[family] ?? "This agent"} has no Plan in Suneiro Cloud, so it may change files without asking.`;
/** Also said in a chat on this Mac, where the agent ends as soon as another one is chosen. */
export const PROGRAMS_STOP = "Programs the agent left running, such as a dev server, stop with the switch. Your files stay.";
/** Said before the message that makes it so. */
export const switchNotice = (name: string | null, family: string, { planOff, payer, images }: Switching): string[] => [
  `${name ?? "The other model"} answers from your next message on. ${PROGRAMS_STOP}`,
  ...(planOff ? [noPlanText(family)] : []),
  ...(images ? ["It gets only the names of earlier images. Attach an image again if it needs it."] : []),
  ...(payer === "api_key" ? ["It runs on your own API key, not on your plan."] : payer === "ploy_ai" ? ["It is included in your plan, and doesn't use your own API key."] : []),
];

export const CHOOSE_MODEL = "Choose the model for this task";
export const KEEPS_MODEL = "A task keeps its model. Start a new task to use another one.";
/** `kept`: the task can't have another one. */
export const modelGoneText = (name: string | null, kept: boolean) =>
  `${name ?? "This model"} is no longer offered in Suneiro Cloud. ${kept ? "Start a new task to go on." : "Choose another model."}`;
export const modelUnchangedText = (name: string | null) => `The model wasn't changed, so your message was not sent. Choose again, or send it with ${name ?? "this model"}.`;

/** The app's own check before a message goes out (phantomTransport.ts). */
export const MODEL_NOT_OFFERED = "model_not_offered";

/** A message or a choice was refused because its model isn't offered: by the web transport, the cloud, or the desktop core, which checks it first (`draft.rs`, `send.rs`) and passes the cloud's code on (`http.rs`). */
export function isModelRefusal(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return code === MODEL_NOT_OFFERED || code === "unsupported_model" || /Selected model is not advertised for this cloud agent|\(unsupported_model, HTTP /.test(String((error as { message?: unknown } | null)?.message ?? error));
}
