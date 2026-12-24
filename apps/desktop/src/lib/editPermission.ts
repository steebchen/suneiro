/**
 * A permission request about files: what will be written, as the request itself says it. Whatever else it carries is
 * named, and a change that it doesn't describe has no lines.
 */
import { type DiffLine, lineDiff } from "./diff";
import { visible, visibleText } from "./permission";

export type FileChange = {
  path: string;
  /** Where the file goes with this change. */
  to: string | null;
  /** "whole": all of its content is written. Whether the file exists already isn't known. */
  kind: "whole" | "edit" | "delete" | "unknown";
  /** Null: the request doesn't say what will be written. */
  lines: DiffLine[] | null;
};
export type EditPermission = {
  question: string;
  /** What the agent calls it, if that says more than the question and the files. */
  title: string | null;
  files: FileChange[];
  /** Everything else in the request: its name and its value. */
  more: [string, string][];
};

const EDITS = new Set(["edit", "delete", "move"]);
/** Numbers of the call and the parts that are shown in their own place. */
const SHOWN = new Set(["call_id", "turn_id", "started_at_ms", "changes", "reason"]);
const CHANGE_PARTS = new Set(["type", "content", "unified_diff", "move_path"]);
const NAMES: Record<string, string> = { grant_root: "Also asks to write in this folder for the rest of the session" };
const NO_NEWLINE = "No newline at the end of the file";

type Fields = Record<string, any>;
const fields = (value: unknown): Fields | null => (value && typeof value === "object" && !Array.isArray(value) ? value : null);
const str = (value: unknown) => (typeof value === "string" ? value : "");
const said = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));
const empty = (value: unknown) => value == null || value === false || value === "" || (typeof value === "object" && Object.keys(value as object).length === 0);

/** All lines of a file that is written or deleted. */
function whole(text: string, type: "add" | "del"): DiffLine[] {
  if (!text) return [];
  const lines = text.split("\n");
  const ends = lines.at(-1) === "";
  if (ends) lines.pop();
  return [...lines.map((line) => ({ type, text: line })), ...(ends ? [] : [{ type: "gap" as const, text: NO_NEWLINE }])];
}

/** A unified diff, line by line; one that is neither added, removed nor kept is shown as it is. */
function patch(diff: string): DiffLine[] {
  const lines = diff.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const types: Record<string, DiffLine["type"]> = { "+": "add", "-": "del", " ": "ctx" };
  return lines.map((line) => (types[line[0]] ? { type: types[line[0]], text: line.slice(1) } : { type: "gap", text: line.replace(/^\\ /, "") }));
}

/** One entry of Codex's own list of changes. */
function listed(path: string, change: any): FileChange {
  const to = str(change?.move_path) || null;
  if (change?.type === "add" && typeof change.content === "string") return { path, to, kind: "whole", lines: whole(change.content, "add") };
  if (change?.type === "delete") return { path, to, kind: "delete", lines: whole(str(change.content), "del") };
  if (change?.type === "update" && typeof change.unified_diff === "string") return { path, to, kind: "edit", lines: change.unified_diff || to ? patch(change.unified_diff) : null };
  return { path, to, kind: "unknown", lines: (JSON.stringify(change, null, 2) ?? "").split("\n").map((text) => ({ type: "gap", text })) };
}

/** A diff as the agent's adapter shows it: the text before and after. */
function compared({ path, oldText, newText }: Fields): FileChange {
  const file = { path: str(path), to: null };
  if (typeof newText !== "string") return { ...file, kind: "unknown", lines: null };
  if (typeof oldText !== "string") return { ...file, kind: "whole", lines: whole(newText, "add") };
  const both = oldText.endsWith("\n") && newText.endsWith("\n");
  return { ...file, kind: "edit", lines: both ? lineDiff(oldText.slice(0, -1), newText.slice(0, -1)) : lineDiff(oldText, newText) };
}

function asks(files: FileChange[]): string {
  if (files.length !== 1) return `May the agent change these ${files.length} files?`;
  return { whole: "May the agent write this file?", delete: "May the agent delete this file?", edit: "May the agent change this file?", unknown: "May the agent change this file?" }[files[0].kind];
}

/** Null for a request that isn't about files. */
export function editPermission(toolCall: any): EditPermission | null {
  const input = fields(toolCall?.rawInput) ?? {};
  const content: any[] = Array.isArray(toolCall?.content) ? toolCall.content : [];
  const diffs = content.filter((c) => c?.type === "diff");
  const about = EDITS.has(toolCall?.kind);
  const changes = fields(input.changes) ?? {};
  const paths = Object.keys(changes);
  if (!about && !diffs.length) return null;
  if (input.command !== undefined && !(about && (diffs.length || paths.length))) return null;

  let files = paths.map((path) => listed(path, changes[path]));
  // The adapter names a moved file by its new path.
  const named = files.flatMap((f) => [f.path, f.to]);
  files.push(...diffs.filter((d) => !named.includes(d.path)).map(compared));
  if (!files.length)
    files = (Array.isArray(toolCall.locations) ? toolCall.locations : []).filter((l: any) => str(l?.path)).map((l: any) => ({ path: l.path, to: null, kind: "unknown", lines: null }));

  // Claude's tools repeat in their input what the diff shows.
  const drawn = new Set<string>([...files.map((f) => f.path), ...diffs.flatMap((d) => [str(d.oldText), str(d.newText)])]);
  const more: [string, string][] = [];
  for (const path of paths)
    if (fields(changes[path]) && ["add", "delete", "update"].includes(changes[path].type))
      for (const [key, value] of Object.entries(changes[path])) if (!CHANGE_PARTS.has(key) && !empty(value)) more.push([`${path}: ${key}`, said(value)]);
  if (!empty(input.changes) && !paths.length) more.push(["changes", said(input.changes)]);
  for (const [key, value] of Object.entries(input)) if (!SHOWN.has(key) && !empty(value) && !drawn.has(value)) more.push([NAMES[key] ?? key, said(value)]);
  if (!fields(toolCall.rawInput) && !empty(toolCall.rawInput)) more.push(["input", said(toolCall.rawInput)]);

  const isText = (c: any) => c?.type === "content" && c.content?.type === "text" && typeof c.content.text === "string";
  for (const c of content) if (c?.type !== "diff" && !isText(c)) more.push(["content", said(c)]);
  const texts = content.filter(isText).map((c) => c.content.text.trim());
  const reason = str(input.reason).trim();
  if (reason && !texts.some((text) => text.includes(reason))) texts.unshift(reason);
  const own = texts.filter(Boolean).join("\n\n");
  const title = str(toolCall.title).trim();
  // "Edit" and the paths say nothing that isn't there.
  const rest = files.reduce((left, f) => left.replaceAll(f.path, ""), title).replace(/[\s,`]+/g, " ").trim();
  const known = files.length > 0 && /^(?:edit|write|create|delete|update|move)?$/i.test(rest);
  return {
    question: visibleText(own || (known ? asks(files) : title) || "The agent asks to change files."),
    title: own && !known && title && title !== own ? visibleText(title) : null,
    files: files.map((f) => ({ ...f, path: visible(f.path), to: f.to && visible(f.to), lines: f.lines?.map((line) => ({ ...line, text: visible(line.text) })) ?? null })),
    more: more.map(([name, value]) => [visible(name), visible(value)]),
  };
}
