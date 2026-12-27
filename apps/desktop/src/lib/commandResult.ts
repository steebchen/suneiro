import type { ToolContent } from "./transcript";

/**
 * What the cloud recorded of a step (`rawOutput` of a tool call). Codex sends all of a command's output there; for a
 * command that ends quickly it sends it nowhere else.
 */
export type CommandResult = {
  /** Only if the step's content doesn't have it. */
  output?: string;
  exitCode?: number;
  /** Codex could have missed what the command printed first. */
  mayMissStart?: true;
  /** It neither ran to an end nor failed: the agent or the user refused it. */
  refused?: true;
  /** Anything without an output to read. */
  raw?: unknown;
};

/** Codex starts to listen this long after it starts a command. */
const LISTENS_AFTER_MS = 100;

export function commandResult(raw: any): CommandResult {
  if (raw === undefined || raw === null) return {};
  if (typeof raw === "string") return { output: raw };
  if (typeof raw !== "object") return { raw };
  const { secs, nanos } = raw.duration ?? {};
  const took = Number.isFinite(secs) && Number.isFinite(nanos) ? secs * 1000 + nanos / 1e6 : 0;
  return {
    ...(typeof raw.formatted_output === "string" ? { output: raw.formatted_output } : { raw }),
    ...(Number.isInteger(raw.exit_code) ? { exitCode: raw.exit_code } : {}),
    ...(raw.source === "unified_exec_startup" && took >= LISTENS_AFTER_MS ? { mayMissStart: true } : {}),
    ...(raw.status !== undefined && raw.status !== "completed" && raw.status !== "failed" ? { refused: true } : {}),
  };
}

/**
 * The command ran and ended by itself with another code than 0: a result, not a failure of the step. Not so for the codes
 * that shells and Codex keep for a command that ran out of time (124), could not run (126, 127) or was killed by a signal.
 */
export function endedByItself(result: CommandResult | undefined): boolean {
  const code = result?.exitCode;
  return code !== undefined && !result!.refused && code > 0 && code <= 255 && ![124, 126, 127].includes(code) && !(code > 128 && code <= 192);
}

/** Codex's adapter wraps an output in one code block; the text inside is the output. */
function withoutFence(text: string): string {
  const inner = /^```\w*\n([\s\S]*?)\n?```\s*$/.exec(text)?.[1];
  return inner === undefined || inner.includes("\n```") ? text : inner;
}

const isText = (c: ToolContent): c is Extract<ToolContent, { type: "content" }> => c.type === "content" && c.content?.type === "text";

/** A Cloud step after an event: its readable content, or else the recorded output. */
export function recordedStep(content: unknown, rawOutput: unknown, before?: CommandResult): { recorded: CommandResult; content?: ToolContent[] } {
  const shown = !Array.isArray(content) ? undefined : (content as ToolContent[]).map((c) => (isText(c) ? { ...c, content: { ...c.content, text: withoutFence(c.content.text ?? "") } } : c)).filter((c) => !isText(c) || !!c.content.text);
  const recorded = rawOutput === undefined || rawOutput === null ? { ...before } : commandResult(rawOutput);
  if (shown?.some(isText)) {
    delete recorded.output;
    delete recorded.raw;
  }
  return { recorded, ...(shown ? { content: shown } : {}) };
}
