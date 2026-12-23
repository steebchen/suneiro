/**
 * What Root may do without asking, and what it may read: `crates/core/src/root/policy.rs` in
 * TypeScript, for the cloud API (docs/ROOT-CLOUD.md). Same functions, same cases
 * (crates/core/tests/fixtures/root-policy.json). Keep both in sync.
 *
 * The model never decides this, and nothing here guesses what the user might have meant.
 * An action runs directly only when the user's latest message *is* that command.
 */
export type Origin =
  /** The user's latest message; `spent` once it allowed its one action. */
  | { user: string; at: number; spent: boolean }
  /** Woken by notes from chats in these projects (ids). */
  | { projects: string[] };
export type Decision = { kind: "allow" } | { kind: "confirm" | "refuse"; reason: string };
/** Something the user can call a project or chat, and the id it stands for. */
export type Name = { name: string; id: string };
export type Action = {
  tool: string;
  /** Id of the project (starting) or the chat (everything else). */
  target: string;
  /** What Root would send: prompt, message or answer. */
  text: string;
  /** For answer_question: the user's words the answer is based on. */
  quote: string;
  /** For answer_question: when the chat asked. */
  askedAt: number;
  /** For answer_question: the chat's only open question, with a single answer. */
  oneQuestion: boolean;
  /** It would start or continue work in Suneiro Cloud, which uses the user's plan. */
  cloud: boolean;
  /** Something the user should see first, however clear the command was. */
  warn: string | null;
};

const BREAK = ".";
const COMMA = ",";
/** Rust's idea of a space. JavaScript's `\s` and `trim` differ on U+FEFF and U+0085. */
const SPACE = /^\p{White_Space}/u;
const trimStart = (text: string) => text.replace(/^\p{White_Space}+/u, "");
const trimEnd = (text: string) => text.replace(/\p{White_Space}+$/u, "");
const trim = (text: string) => trimStart(trimEnd(text));
const words = (list: string) => new Set(list.split(" "));

const NEGATORS = words("not dont doesnt didnt isnt arent wont wouldnt shouldnt couldnt cant cannot never without no nothing nobody none avoid nicht nichts ohne kein keine keinen nie");
/** The user may be taking it back, or only thinking aloud. */
const DOUBTS = words("if unless until later maybe perhaps actually instead rather should would could might wait wenn falls vielleicht doch statt soll");
/** Answers that say nothing on their own: the user has to see the question. */
const BARE = words("yes no y n ok okay sure true false allow approve confirm accept continue proceed ja nein");
const EXCEPT = words("except excluding ignore ignoring skip besides apart ausser außer");
/** What may stand between "don't look at" and the project it is about. */
const FILLER = words("the in at into for from of about look looking read reading check open include including show me and or project projects chat chats ,");

/** Lowercase words; sentence ends and commas stay as their own tokens and apostrophes disappear. */
function tokens(text: string): string[] {
  const out: string[] = [];
  let word = "";
  const flush = () => {
    if (word) out.push(word);
    word = "";
  };
  for (const c of text) {
    if (/[\p{Alphabetic}\p{N}]/u.test(c)) word += c.toLowerCase();
    else if (c !== "'" && c !== "’") {
      flush();
      if (".;:!?\n".includes(c)) out.push(BREAK);
      else if (c === ",") out.push(COMMA);
    }
  }
  flush();
  return out;
}

/** `text` after `prefix`, ignoring case. */
function after(text: string, prefix: string): string | null {
  const chars = [...text];
  let i = 0;
  for (const p of prefix) {
    const c = chars[i++];
    if (c === undefined || (c !== p && c.toLowerCase() !== p.toLowerCase())) return null;
  }
  return chars.slice(i).join("");
}

/** `text` after one of these words and the space behind it. */
function word(text: string, options: string[]): string | null {
  for (const option of options) {
    const rest = after(text, option);
    if (rest !== null && SPACE.test(rest)) return trimStart(rest);
  }
  return null;
}

/** The words of a command: one sentence that neither negates nor hesitates. */
function plain(body: string, question: boolean): boolean {
  const text = trim(body);
  const chars = [...text];
  const ends = (c: string) => ".!?;".includes(c);
  for (let i = 0; i < chars.length; i++) {
    const [c, next] = [chars[i], chars[i + 1]];
    if (c === "\n" || c === "\r" || (c === "?" && !(question && next === undefined)) || (ends(c) && next !== undefined && (SPACE.test(next) || ends(next)))) return false;
  }
  return text !== "" && !tokens(body).some((w) => NEGATORS.has(w) || DOUBTS.has(w));
}

const VERBS: Record<string, string[]> = { message_chat: ["tell", "ask", "message"], stop_chat: ["stop"], clear_chats: ["clear", "archive"], answer_question: ["answer"] };

/** Target id and words, if the whole message is a command for this tool. */
function command(tool: string, text: string, names: Name[]): { target: string; words: string } | null {
  let rest: string | null = trim(text);
  rest = word(rest, ["please"]) ?? rest;
  if (tool === "start_chat") {
    for (const step of [["start", "create", "open"], ["a new", "another", "a"], ["task", "chat"], ["in"]]) {
      rest = word(rest, step);
      if (rest === null) return null;
    }
  } else {
    rest = VERBS[tool] ? word(rest, VERBS[tool]) : null;
    if (rest === null) return null;
  }
  rest = word(rest, ["the"]) ?? rest;
  const quoted = /^["“]/.test(rest);
  if (quoted) rest = rest.slice(1);

  const found: { target: string; words: string }[] = [];
  for (const { name, id } of names) {
    if (!trim(name)) continue;
    let tail = after(rest, trim(name));
    if (tail === null) continue;
    if (quoted) {
      if (!/^["”]/.test(tail)) continue;
      tail = tail.slice(1);
    }
    tail = after(tail, " chat") ?? after(tail, " project") ?? tail;
    const colon = tail.startsWith(":") ? trim(tail.slice(1)) : null;
    let body: string | null;
    if (tool === "stop_chat" || tool === "clear_chats") body = ["", ".", "!"].includes(trim(tail)) ? "" : null;
    else {
      body = colon ?? (tool !== "answer_question" && SPACE.test(tail) ? word(trimStart(tail), ["to"]) : null);
      if (body !== null && !plain(body, tool === "message_chat" && colon !== null)) body = null;
    }
    if (body !== null) found.push({ target: id, words: body });
  }
  const first = found[0];
  return first && found.every((f) => f.target === first.target && f.words === first.words) ? first : null;
}

/** The user's words, unchanged. A capital first letter and the final full stop don't matter. */
function same(a: string, b: string): boolean {
  const bare = (s: string) => [...trimEnd(trim(s).replace(/[.!]+$/, ""))];
  const [x, y] = [bare(a), bare(b)];
  return x.length > 0 && y.length > 0 && x[0].toLowerCase() === y[0].toLowerCase() && x.slice(1).join("") === y.slice(1).join("");
}

const phrase = (text: string) => ` ${tokens(text).filter((t) => t !== BREAK && t !== COMMA).join(" ")} `;

/** Whether `quote` is something the user really wrote in the Root chat. */
export function quoted(quote: string, userWords: string[]): boolean {
  const wanted = phrase(quote);
  return trim(wanted) !== "" && userWords.some((text) => phrase(text).includes(wanted));
}

export function decide(origin: Origin, action: Action, names: Name[], userWords: string[]): Decision {
  const answering = action.tool === "answer_question";
  const ask = (reason: string): Decision => ({ kind: "confirm", reason });
  if (answering && !quoted(action.quote, userWords))
    return { kind: "refuse", reason: "userQuote must repeat the user's own words from this Root chat. The user has not settled this question; ask them instead." };
  if (!("user" in origin)) return ask("A note from a chat led to this, not a message from you. Check that it gives away nothing from another project.");
  // Neither sends text nor uses the plan.
  const silent = action.tool === "stop_chat" || action.tool === "clear_chats";
  if (action.cloud && !silent) return ask("This runs in Suneiro Cloud and uses your plan.");
  if (action.cloud && action.tool === "clear_chats") return ask("A Suneiro Cloud task may not be restorable once it is cleared.");
  if (origin.spent) return ask("Your message already allowed one action. Every further one needs your OK.");
  if (action.warn) return ask(action.warn);
  const said = command(action.tool, origin.user, names);
  if (!said) return ask("Your last message isn't a clear command for exactly this.");
  if (said.target !== action.target) return ask("Your last message doesn't name exactly this project or chat.");
  // Agents mark an option as "EUR (Recommended)"; the user just says "EUR".
  const text = answering ? action.text.replace(/(\(Recommended\))+$/, "") : action.text;
  if (!silent && !same(text, said.words)) return ask("Root wrote this text. It isn't word for word what you typed.");
  if (answering && (!action.oneQuestion || action.askedAt >= origin.at)) return ask("This may not be the question you meant.");
  if (answering && tokens(text).some((w) => BARE.has(w))) return ask("Check the question before this answer goes out.");
  return { kind: "allow" };
}

/** Projects Root may read for this message: those it names, else all but the ones it rules out. */
export function scope(text: string, projects: Name[]): string[] {
  const said = tokens(text);
  const all: { start: number; end: number; id: string }[] = [];
  for (const p of projects) {
    const name = tokens(p.name);
    if (!name.length) continue;
    for (let start = 0; start + name.length <= said.length; start++)
      if (name.every((w, i) => said[start + i] === w)) all.push({ start, end: start + name.length, id: p.id });
  }
  // "web-shop" doesn't also mention a project called "web".
  const mentions = all.filter((m) => !all.some((o) => o.start <= m.start && o.end >= m.end && o.end - o.start > m.end - m.start)).sort((a, b) => a.start - b.start || a.end - b.end);
  const judged: { end: number; id: string; out: boolean }[] = [];
  for (const { start, end, id } of mentions) {
    let out = false;
    for (let i = start; i > 0; i--) {
      const before = judged.find((j) => j.end === i);
      if (before) {
        out = before.out;
        break;
      }
      const w = said[i - 1];
      if (!FILLER.has(w)) {
        out = EXCEPT.has(w) || NEGATORS.has(w);
        break;
      }
    }
    judged.push({ end, id, out });
  }
  const named = judged.filter((j) => !j.out).map((j) => j.id);
  if (named.length) return [...new Set(named)];
  return [...new Set(projects.map((p) => p.id))].filter((id) => !judged.some((j) => j.id === id));
}
