import type { Catalog } from "./api";

/** The models that Suneiro Cloud's available agents offer, in the server's order. */
export const offeredModels = (catalogs: Record<string, Catalog>) =>
  Object.entries(catalogs).flatMap(([family, { models }]) => models.map(({ value, name }) => ({ family, model: value, name })));

/** What a new list says about names, on top of what earlier ones said: a model that is gone keeps its name. */
export function learnNames(known: Record<string, string>, catalogs: Record<string, Catalog>): Record<string, string> {
  return { ...known, ...Object.fromEntries(offeredModels(catalogs).map(({ family, model, name }) => [nameKey(family, model), name])) };
}
export const nameKey = (family: string, model: string) => `${family}:${model}`;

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
