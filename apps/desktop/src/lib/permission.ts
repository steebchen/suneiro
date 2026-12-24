/**
 * A permission request about a command, for Cloud chats: the agent's own question and the command that will run,
 * once. Codex's adapter in the cloud adds internal parts to its question. They are left out only when they match
 * exactly and say nothing more than the command shown. A proposed rule that covers more is named as one, and
 * everything else stays part of the question.
 */
export type CommandPermission = {
  question: string;
  /** What the agent calls it, if that isn't the command itself. */
  title: string | null;
  /** All of it. */
  command: string;
  /** Proposed with it: allows every command that starts with this. */
  rule: string | null;
};

const SHELL = /^(?:\/(?:usr\/)?(?:local\/)?bin\/)?(?:ba|z|da)?sh$/;
/** Decisions the three buttons stand for. An unknown one is shown. */
const DECISIONS = new Set(["Approved", "ApprovedForSession", "ApprovedExecpolicyAmendment", "Denied", "Abort"]);
const DECISIONS_LABEL = "Available Decisions: ";
const AMENDMENT_LABEL = "Proposed Amendment: ";

const str = (value: unknown) => (typeof value === "string" ? value : "");
const collapsed = (text: string) => text.replace(/\s+/g, " ").trim();
const code = (c: string) => `⟨U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩`;
/** Characters that hide, reorder or overwrite text, as what they are. Tabs and line breaks stay. */
const visible = (text: string) => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u115f\u1160\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufeff\uffa0]|[\u{e0000}-\u{e0fff}]/gu, code);
/** As above, but joiners belong to words and emoji. */
const visibleText = (text: string) => text.split(/([\u200c\u200d])/).map((part, i) => (i % 2 ? part : visible(part))).join("");

const quoted = (arg: string) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`);
/** `bash -lc <script>` is the script; any other program is shown with all its arguments. */
const commandLine = (argv: string[]) => (argv.length === 3 && SHELL.test(argv[0]) && /^-l?c$/.test(argv[1]) ? argv[2] : argv.map(quoted).join(" "));

/** The text before a label that starts a word, and what follows it. */
function split(text: string, label: string): [string, string] | null {
  const at = text.lastIndexOf(label);
  return at >= 0 && (at === 0 || /\s/.test(text[at - 1])) ? [text.slice(0, at).trimEnd(), text.slice(at + label.length)] : null;
}

/** Null for a request that isn't about a command. */
export function commandPermission(toolCall: any): CommandPermission | null {
  const input = toolCall?.rawInput;
  const argv: string[] | null = Array.isArray(input?.command) && input.command.length > 0 && input.command.every((a: unknown) => typeof a === "string") ? input.command : null;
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
  const unknown = !!decisions && !decisions[1].trim().split(/\s+/).every((d) => DECISIONS.has(d));
  if (decisions && !unknown) text = decisions[0];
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
  let rule: string | null = null;
  if (at >= 0 && !exact && !unknown) {
    const words = text.slice(at + AMENDMENT_LABEL.length).trimEnd();
    // Codex puts each word on its own line. The same words as the command are shown as it is.
    rule = words.replaceAll("\n", " ") === command ? command : words;
    text = text.slice(0, at).trimEnd();
  }

  const named = title.trim().replace(/^`([\s\S]*)`$/, "$1");
  const same = !named || collapsed(named) === collapsed(command) || (!!argv && [argv.join(" "), argv.map(quoted).join(" ")].some((whole) => collapsed(whole) === collapsed(named)));
  return {
    question: visibleText(text || str(input?.reason).trim() || "The agent asks to run this command."),
    title: same ? null : visibleText(title.trim()),
    command: visible(command),
    rule: rule && visible(rule),
  };
}
