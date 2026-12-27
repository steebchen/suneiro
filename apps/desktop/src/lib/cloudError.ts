/** The cloud's code of an error: a property on the web, and for the Mac a part of the text. Never the text itself. */
export const errorCode = (e: unknown): string | undefined => {
  const { code } = (e ?? {}) as { code?: unknown };
  return typeof code === "string" ? code : /(?:Phantom|Suneiro Cloud) ([a-z_]+)(?:, HTTP \d+\)| \(HTTP \d+\))/.exec(String(e))?.[1];
};
