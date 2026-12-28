/**
 * Hides what an agent's raw error can give away before it is shown: absolute paths, local
 * addresses, hosts with a port, and keys or tokens. Everything else stays readable (relative
 * paths with line numbers, model names, versions, public links, commit and request IDs).
 */
const MAX_INPUT = 4_000;

/** Links, paths and hosts are found in one pass, so a public link isn't taken for a path. */
const PLACES = new RegExp(
  [
    /[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>]+/, // any link
    /"(?:~?\/|[a-z]:[\\/]|\\\\)[^"\n]*"|'(?:~?\/|[a-z]:[\\/]|\\\\)[^'\n]*'|`(?:~?\/|[a-z]:[\\/]|\\\\)[^`\n]*`/, // a quoted path may contain spaces
    /(?:^|[\s"'`(=:,<>|[{])(?:~?\/|[a-z]:[\\/]|\\\\)(?:\\ |[^\s"'`()<>|,;:[\]{}])+/,
    /\[[0-9a-f:.]*:[0-9a-f:.]*\](?::\d{1,5})?/, // [::1]:8787
    /(?:^|[\s"'`(=,@])(?:::1|f(?:e80|[cd][0-9a-f]{2}):[0-9a-f:]+)(?![\w:])/,
    /\b[a-z0-9](?:[a-z0-9_-]*[a-z0-9])?(?:\.[a-z0-9_-]+)*(?::\d{1,5})?(?!\w|:\d)/, // host, host:port
  ]
    .map((r) => `(?:${r.source})`)
    .join("|"),
  "gi",
);
const ROOTS = /^\/(?:app|applications|bin|data|dev|etc|home|library|mnt|opt|private|proc|repo|root|run|sbin|srv|sys|system|tmp|users|usr|var|volumes|work|workdir|workspace|workspaces)$/i;
const LOCAL_NAME = /^localhost$|\.(?:local|localhost|internal|intranet|lan|corp|svc|cluster)$/i;
const PRIVATE_IP = /^(?:0|10|127|169\.254|192\.168|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./;
const IP = /^\d{1,3}(?:\.\d{1,3}){3}$/;
/** `src/app.ts:1042` is a line and `status:1006` a number, not a host and its port. */
const FILE = /\.(?:c|cc|cpp|cs|css|go|h|html?|java|jsx?|json|kt|lock|log|lua|md|mjs|cjs|php|py|rb|rs|scss|sh|sql|svelte|swift|toml|tsx?|txt|vue|xml|ya?ml)$/i;
const LABEL = /^(?:at|char|code|col|column|errno|error|exit|http|id|length|line|lines|offset|pid|pos|position|row|size|status|time|timeout|took|tokens)$/i;

const isLocal = (host: string) => (LOCAL_NAME.test(host) && host !== "env.local") || (IP.test(host) && PRIVATE_IP.test(host)) || host.startsWith("[");

function hideLink(link: string): string {
  const [, scheme, authority] = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)/i.exec(link)!;
  if (scheme.toLowerCase() === "file") return "[path]";
  const [, user, host, port] = /^(.*@)?(\[[^\]]*\]|[^:]*)(:\d+)?/.exec(authority)!;
  return user || port || isLocal(host) || !host.includes(".") ? `[address]${/[.,;:!?)\]}]*$/.exec(link)![0]}` : link;
}

function hideHost(match: string, files: boolean): string {
  const [, host, port] = /^(.*?)(?::(\d+))?$/.exec(match)!;
  if (files && !port && !IP.test(host)) return match;
  if (isLocal(host)) return "[address]";
  if (!port) return match;
  if (IP.test(host)) return "[address]";
  // 12:30, a line in a file, a labelled number.
  if (!/[a-z]/i.test(host) || FILE.test(host) || LABEL.test(host)) return match;
  // One bare word needs a port that looks like one; a model tag such as `v2:0` doesn't have it.
  return port.length >= (host.includes(".") ? 2 : 4) ? "[address]" : match;
}

function hidePlace(match: string, files: boolean): string {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(match)) return hideLink(match);
  if (/^\[[0-9a-f:.]+\]/i.test(match)) return /::|(?:[^:]*:){4}/.test(match) ? "[address]" : match;
  const lead = /^[\s"'`(=:,<>|[{@]/.exec(match)?.[0] ?? "";
  const rest = match.slice(lead.length);
  if (/^(?:::1|f(?:e80|[cd][0-9a-f]{2}):)/i.test(rest)) return `${lead}[address]`;
  if (!/^(?:~?\/|[a-z]:[\\/]|\\\\)/i.test(rest)) return hideHost(match, files);
  const quote = rest.endsWith(lead) && /["'`]/.test(lead) ? lead : "";
  const path = quote ? rest.slice(0, -1) : rest;
  // An API route, a slash command or a lone slash is not somebody's file.
  const readable = /^\/v\d+(?:\/|$)/.test(path) || (/^\/[^/]*\/?$/.test(path) && !ROOTS.test(path.replace(/[./]+$/, "")));
  if (readable) return match;
  const end = quote ? "" : (/\.+$/.exec(path)?.[0] ?? "");
  return `${lead}[path]${end}${quote}`;
}

const PEM = /-----BEGIN [A-Z ]+-----[\s\S]*?(?:-----END [A-Z ]+-----|$)/g;
const SCHEME = /\b(Bearer|Basic)(\s+)([\w.~+/=-]{8,})/gi;
const HEADER = /((?:authorization|cookie)["']?\s*[:=]\s*["']?)[^"'\n,}]+/gi;
const NAMED = /((?:api[ _-]?key|access[ _-]?key|private[ _-]?key|token|secret|password|passwd|pwd|credentials?|signature)["']?\s*([:=])\s*["']?)([^\s"'`,;)}&\][]+)/gi;
const PREFIXED = /\b(?:(?:sk|pk|rk|whsec|phsk)[-_][\w-]{8,}|gh[a-z]_\w{16,}|github_pat_\w{16,}|glpat-[\w-]{12,}|xox[a-z]-[\w-]{8,}|npm_\w{16,}|hf_\w{16,}|(?:AKIA|ASIA)[A-Z0-9]{12,}|AIza[\w-]{20,}|ya29\.[\w-]{10,}|eyJ[\w-]{8,}(?:\.[\w-]*){0,4})/g;
const WORDS = /[\w-]{20,}/g;

function hideNamed(match: string, name: string, sign: string, value: string): string {
  if (/^(?:null|undefined|true|false|none|not|no|is|missing|required|invalid|incorrect|expired|empty|unset|unexpected)$/i.test(value)) return match;
  // "token: unexpected end of JSON" is a sentence and "token=4096" a count; a password is always hidden.
  if (!/secret|passw|pwd/i.test(name) && (/^\d+$/.test(value) || (sign === ":" && !(value.length >= 8 && /[\d_+/=-]/.test(value))))) return match;
  return `${name}[key]`;
}

/** A long run that mixes letters and digits, as random keys do; names and IDs don't look like that. */
function hideWord(word: string, at: number, whole: string): string {
  if (/^(?:req|msg|resp|run|call|toolu)_/.test(word)) return word;
  if (/^[0-9a-f]{40}$/.test(word) && /\b(?:commit|revision|sha|head|ref|tree|object)["']?[\s:=]+["']?$/i.test(whole.slice(Math.max(0, at - 20), at))) return word;
  const random = /[a-z]/.test(word) && /[A-Z]/.test(word) && /\d/.test(word) && word.length >= 32;
  return random || word.split(/[-_]/).some((part) => part.length >= 20 && /[a-z]/i.test(part) && /\d/.test(part)) ? "[key]" : word;
}

/** `files`: the text names files of the repository, so a bare name such as `.env.production.local` is one of them and no host. */
export function redact(text: string, { files = false }: { files?: boolean } = {}): string {
  // Cut between words, so half a key can't slip through unrecognized.
  const input = text.length > MAX_INPUT ? text.slice(0, MAX_INPUT).replace(/\S*$/, "") : text;
  return input
    .replace(PEM, "[key]")
    .replace(PLACES, (match) => hidePlace(match, files))
    .replace(SCHEME, (match, scheme: string, space: string, value: string) => (/[\d_.+/=-]/.test(value) || value.length >= 20 ? `${scheme}${space}[key]` : match))
    .replace(HEADER, "$1[key]")
    .replace(NAMED, hideNamed)
    .replace(PREFIXED, "[key]")
    .replace(WORDS, hideWord);
}
