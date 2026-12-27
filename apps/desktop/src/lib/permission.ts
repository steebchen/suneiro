/**
 * A permission request about a command, for Cloud chats: the agent's own question and the command that will run,
 * once. Codex's adapter in the cloud adds internal parts to its question. They are left out only when they match
 * exactly and say nothing more than what is shown; everything else stays part of the question. A proposed rule is
 * taken from the request's own field alone: the agent can write anything into its question.
 */
export type CommandPermission = {
  question: string;
  /** What the agent calls it, if that isn't the command itself. */
  title: string | null;
  /** All of it. */
  command: string;
  /** Proposed with it, if it covers more than this command: allows every command that starts with these words. */
  rule: string | null;
};

const SHELL = /^(?:\/(?:usr\/)?(?:local\/)?bin\/)?(?:ba|z|da)?sh$/;
/** Decisions the three buttons stand for. An unknown one is shown. */
const DECISIONS = new Set(["Approved", "ApprovedForSession", "ApprovedExecpolicyAmendment", "Denied", "Abort"]);
const DECISIONS_LABEL = "Available Decisions: ";
const AMENDMENT_LABEL = "Proposed Amendment: ";

const str = (value: unknown) => (typeof value === "string" ? value : "");
const strings = (value: unknown): string[] | null => (Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === "string") ? value : null);
const collapsed = (text: string) => text.replace(/\s+/g, " ").trim();
const code = (c: string) => `⟨U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩`;
/** Characters that hide, reorder or overwrite text, as what they are. Tabs and line breaks stay. */
export const visible = (text: string) => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u115f\u1160\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufeff\uffa0]|[\u{e0000}-\u{e0fff}]/gu, code);
/** As above, but joiners belong to words and emoji. */
export const visibleText = (text: string) => text.split(/([\u200c\u200d])/).map((part, i) => (i % 2 ? part : visible(part))).join("");

const quoted = (arg: string) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`);
const unticked = (title: string) => title.trim().replace(/^`([\s\S]*)`$/, "$1");
/** `bash -lc <script>` is the script; any other program is shown with all its arguments. */
const commandLine = (argv: string[]) => (argv.length === 3 && SHELL.test(argv[0]) && /^-l?c$/.test(argv[1]) ? argv[2] : argv.map(quoted).join(" "));

/** What a step runs: its command, or else its title. Claude's adapter calls a step `Terminal` until it knows the command. */
export function stepCommand(call: { title?: unknown; rawInput?: any }): string {
  const argv = strings(call.rawInput?.command);
  const command = argv ? commandLine(argv) : str(call.rawInput?.command);
  if (command.trim()) return command;
  const title = unticked(str(call.title));
  return title === "Terminal" ? "" : title;
}

/** The text before a label that starts a word, and what follows it. */
function split(text: string, label: string): [string, string] | null {
  const at = text.lastIndexOf(label);
  return at >= 0 && (at === 0 || /\s/.test(text[at - 1])) ? [text.slice(0, at).trimEnd(), text.slice(at + label.length)] : null;
}

/** Null for a request that isn't about a command. */
export function commandPermission(toolCall: any): CommandPermission | null {
  const input = toolCall?.rawInput;
  const argv = strings(input?.command);
  const title = str(toolCall?.title);
  let text = (Array.isArray(toolCall?.content) ? toolCall.content : [])
    .filter((c: any) => c?.type === "content" && c.content?.type === "text" && typeof c.content.text === "string")
    .map((c: any) => c.content.text)
    .join("\n\n")
    .trim();
  let command = argv ? commandLine(argv) : str(input?.command);
  // Codex's title is the command. Its internal parts say that it is Codex.
  const titled = !command.trim() && !!title.trim() && (split(text, DECISIONS_LABEL) ?? split(text, AMENDMENT_LABEL)) !== null;
  if (titled) command = title;
  if (!command.trim()) return null;

  const decisions = split(text, DECISIONS_LABEL);
  if (decisions && decisions[1].trim().split(/\s+/).every((d) => DECISIONS.has(d))) text = decisions[0];
  // The first label: the command itself could contain one.
  const at = text.search(/(?:^|(?<=\s))Proposed Amendment: /);
  let exact = false;
  if (argv && command === argv[2]) {
    // The rule is for exactly this script.
    const same = ["\n", " "].map((joint) => `${AMENDMENT_LABEL}${argv.join(joint)}`.trimEnd()).find((part) => text.endsWith(part) && (text.length === part.length || /\s/.test(text[text.length - part.length - 1])));
    if (same) text = text.slice(0, -same.length).trimEnd();
    exact = !!same;
  } else if (!argv) {
    const [, shell, script] = at >= 0 ? (/^(\S+)\s-l?c\s([\s\S]+)$/.exec(text.slice(at + AMENDMENT_LABEL.length)) ?? []) : [];
    if (shell && SHELL.test(shell)) {
      const shown = command.trimEnd();
      // A title on one line has lost the line breaks that the same command has here.
      const unbroken = titled && !shown.includes("\n") && collapsed(shown) === collapsed(script);
      if (script.trimEnd() === shown || unbroken) {
        if (unbroken) command = script;
        text = text.slice(0, at).trimEnd();
        exact = true;
      }
    }
  }
  const proposed = strings(input?.proposed_execpolicy_amendment);
  if (proposed && !exact) {
    // Codex's own copy of it is the last one, on lines of its own.
    const copy = `${AMENDMENT_LABEL}${proposed.join("\n")}`.trimEnd();
    const from = text.lastIndexOf(copy);
    const rest = text.slice(from + copy.length);
    if (from >= 0 && (from === 0 || /\s/.test(text[from - 1])) && /^(\n|$)/.test(rest)) text = (text.slice(0, from).trimEnd() + rest).trim();
  }
  // One for exactly this script says nothing more than the command.
  const onlyThis = proposed && commandLine(proposed) === proposed[2] && proposed[2] === command && (!argv || String(argv) === String(proposed));
  const rule = proposed && !onlyThis ? proposed.map(quoted).join(" ") : null;

  const named = unticked(title);
  const same = !named || collapsed(named) === collapsed(command) || (!!argv && [argv.join(" "), argv.map(quoted).join(" ")].some((whole) => collapsed(whole) === collapsed(named)));
  return {
    question: visibleText(text || str(input?.reason).trim() || "The agent asks to run this command."),
    title: same ? null : visibleText(title.trim()),
    command: visible(command),
    rule: rule && visible(rule),
  };
}
