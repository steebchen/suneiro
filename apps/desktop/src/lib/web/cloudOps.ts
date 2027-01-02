/**
 * Pure checks for the web app's cloud workspace commands, ported from the core
 * (`cloud/workspace.rs`, `cloud.rs` `file_patch`). The browser never holds a
 * repository credential: push/PR are server commands on the task's own branch.
 */
import type { ChangedFile } from "../api";
import { MAX_BODY } from "../cloudPublish";
import { MAX_TICKET_WINDOW_MS } from "../repositoryConsent";

export const WORKSPACE_OPERATIONS = ["checkpoint", "restore_checkpoint", "revert_file", "commit", "file_diff", "list", "read", "review", "source_snapshot", "push", "pr"] as const;
export type WorkspaceOperation = (typeof WORKSPACE_OPERATIONS)[number];
const FIELDS = new Set(["operation", "repositoryId", "checkpoint", "path", "message", "expectedRevision", "expectedContentHash", "confirm", "maxBytes", "branch", "base", "title", "body"]);
const READS: WorkspaceOperation[] = ["file_diff", "list", "read", "review"];
const BOUND: WorkspaceOperation[] = ["restore_checkpoint", "revert_file", "commit", "source_snapshot", "push", "pr"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const validSha = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
export const validManifestSha = (value: unknown): value is string => typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
export const validContentHash = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
export const validUuid = (value: unknown): value is string => typeof value === "string" && UUID.test(value);

export function safeRelativePath(path: unknown): path is string {
  return typeof path === "string" && !!path && path.length < 4096 && !path.startsWith("/") && !/[\u0000\\]/.test(path) && path.split("/").every((p) => p !== "" && p !== "." && p !== "..");
}

export function validBranch(value: unknown): value is string {
  return (
    typeof value === "string" &&
    !!value &&
    value.length <= 250 &&
    !value.startsWith("-") &&
    !value.startsWith("/") &&
    !value.endsWith("/") &&
    !value.endsWith(".") &&
    !value.endsWith(".lock") &&
    !value.includes("..") &&
    !value.includes("@{") &&
    !value.includes("//") &&
    !/[\u0000-\u0020\u007f~^:?*[\\]/.test(value)
  );
}

/** Repository consent permissions: exactly read, or read plus publish. */
export function consentPermissions(input: unknown): ("read" | "publish")[] {
  const list = Array.isArray(input) ? input : [];
  if (list.length === 1 && list[0] === "read") return ["read"];
  if (list.length === 2 && list.includes("read") && list.includes("publish")) return ["read", "publish"];
  throw new Error("Repository permissions must be explicit read or read plus publish");
}

/** The repository broker origin advertised by capabilities: an https origin, nothing more. */
export function trustedBrokerOrigin(value: unknown): string {
  let url: URL;
  try {
    url = new URL(String(value));
  } catch {
    throw new Error("Cloud service omitted the trusted repository broker origin");
  }
  const local = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !local) || url.username || url.password || url.pathname !== "/" || url.search || url.hash)
    throw new Error("Repository broker metadata must supply an origin, not an arbitrary URL prefix");
  return url.origin;
}

/** A consent URL is the broker's `/repository-broker/consent/<id>?ticket=<32 bytes base64url>` with a short expiry. */
export function checkConsentUrl(value: unknown, id: string, origin: string, expires: unknown, now: number) {
  let url: URL;
  try {
    url = new URL(String(value));
  } catch {
    throw new Error("Invalid repository consent URL");
  }
  const entries = [...url.searchParams.entries()];
  const ticket = entries[0]?.[1] ?? "";
  let bytes = -1;
  try {
    bytes = atob(ticket.replaceAll("-", "+").replaceAll("_", "/") + "=").length;
  } catch {}
  if (url.origin !== origin || url.username || url.password || url.hash || url.pathname !== `/repository-broker/consent/${id}`)
    throw new Error("Repository consent URL does not match the trusted broker origin and path");
  if (entries.length !== 1 || entries[0][0] !== "ticket" || !/^[A-Za-z0-9_-]{43}$/.test(ticket) || bytes !== 32) throw new Error("Repository consent URL has an invalid one-time browser ticket");
  if (typeof expires !== "number" || !Number.isSafeInteger(expires) || expires <= now || expires > now + MAX_TICKET_WINDOW_MS) throw new Error("Repository browser ticket is expired or exceeds the short consent window");
}

/**
 * The names that the one branch a cloud task may push can have, by Phantom's version. Only to check what is asked for
 * and what comes back: never send one of them unasked. Mirrored in crates/core/src/cloud/workspace.rs.
 */
export const taskPublishBranches = (taskId: string) => [`phantom/task-${taskId}`, `suneiro/task-${taskId}`];

export type WorkspaceRequest = Record<string, unknown> & { operation: WorkspaceOperation };

/** Validates a workspace request the way the core does; returns the request to submit. */
export function checkWorkspaceRequest(input: unknown, taskId: string): { request: WorkspaceRequest; mutation: boolean; publish: boolean } {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid cloud task operation");
  const request = { ...(input as Record<string, unknown>) };
  if (Object.keys(request).some((key) => !FIELDS.has(key)) || !WORKSPACE_OPERATIONS.includes(request.operation as WorkspaceOperation)) throw new Error("Invalid cloud task operation");
  const operation = request.operation as WorkspaceOperation;
  const publish = operation === "push" || operation === "pr";
  const mutation = !READS.includes(operation);
  if (request.repositoryId !== undefined && (typeof request.repositoryId !== "string" || !request.repositoryId)) throw new Error("Invalid cloud task repository");
  if (request.path !== undefined && !safeRelativePath(request.path)) throw new Error("Cloud task path must be repository-relative");
  if (request.checkpoint !== undefined && !validManifestSha(request.checkpoint)) throw new Error("Cloud checkpoint must be its immutable manifest SHA");
  if (request.message !== undefined && (typeof request.message !== "string" || !request.message.trim() || new TextEncoder().encode(request.message).length > 10000))
    throw new Error("Cloud operation message must contain 1–10000 bytes");
  if (request.maxBytes !== undefined && !(Number.isSafeInteger(request.maxBytes) && (request.maxBytes as number) > 0 && (request.maxBytes as number) <= 1024 * 1024)) throw new Error("Cloud read size exceeds safe limit");
  if (BOUND.includes(operation)) {
    if (!validSha(request.expectedRevision)) throw new Error("Cloud mutation requires an authoritative expected revision");
    if (!validContentHash(request.expectedContentHash)) throw new Error("Cloud mutation requires an authoritative expected content hash");
    if (request.confirm !== true) throw new Error("Cloud mutation requires explicit confirmation");
  }
  if (publish) {
    // Installation tokens are repository-scoped, not branch-scoped: only the task's own branch is ever pushed. Without one
    // in the request Phantom fills it in; each version takes only the name it makes itself.
    const own: unknown[] = taskPublishBranches(taskId);
    if (request.branch !== undefined && !own.includes(request.branch)) throw new Error("Cloud publishing only pushes this task's own branch, never a default or chosen branch");
    if (operation === "pr") {
      // Nor another task's.
      if (typeof request.base === "string" && /^(?:phantom|suneiro)\/task-/.test(request.base)) throw new Error("Cloud PR base must differ from the task branch");
      if (!validBranch(request.base) || typeof request.title !== "string" || !request.title.trim() || request.title.length > 200) throw new Error("Cloud PR requires an explicit base branch and title");
    }
    if (request.body !== undefined && (typeof request.body !== "string" || request.body.length > MAX_BODY)) throw new Error("Cloud PR body exceeds safe limit");
  } else if (request.branch !== undefined || request.base !== undefined || request.title !== undefined || request.body !== undefined) {
    throw new Error("Publish parameters are not valid for this cloud operation");
  }
  return { request: request as WorkspaceRequest, mutation, publish };
}

/** A PR URL must be `https://github.com/<this repo>/pull/<n>` and nothing else. */
export function validPrUrl(value: unknown, repositoryUrl: string, number?: unknown): boolean {
  if (typeof value !== "string") return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.hostname !== "github.com" || url.port || url.username || url.password || url.search || url.hash) return false;
  const expected = repositoryUrl.replace(/^https:\/\/github\.com\//i, "").replace(/\.git$/i, "").toLowerCase();
  const parts = url.pathname.replace(/^\/+/, "").split("/");
  const n = Number(parts[3]);
  return parts.length === 4 && `${parts[0]}/${parts[1]}`.toLowerCase() === expected && parts[2] === "pull" && /^\d+$/.test(parts[3]) && n > 0 && (number === undefined || number === null || number === n);
}

/** Changed files of a review result (`files` metadata, status letters from the patch when missing). */
export function reviewFiles(review: { files?: unknown; diff?: unknown }): ChangedFile[] {
  const diff = typeof review.diff === "string" ? review.diff : "";
  const files = Array.isArray(review.files) ? review.files : [];
  return files.flatMap((f: any): ChangedFile[] => {
    const path = typeof f === "string" ? f : f?.path;
    if (!safeRelativePath(path)) return [];
    const patch = filePatch(diff, path);
    const status = patch.includes("\nnew file mode ") ? "A" : patch.includes("\ndeleted file mode ") ? "D" : patch.includes("\nrename from ") ? "R" : "M";
    const count = (n: unknown) => (typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null);
    return [{ path, status: typeof f?.status === "string" ? f.status : status, additions: count(f?.additions), deletions: count(f?.deletions) }];
  });
}

/** The section of a unified git diff for one path. */
export function filePatch(diff: string, path: string): string {
  const sections: string[] = [];
  let section = "";
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ") && section) {
      sections.push(section);
      section = "";
    }
    section += `${line}\n`;
  }
  if (section.trim()) sections.push(section);
  const found = sections.find((text) => {
    const lines = text.split("\n");
    const header = (prefix: string) => lines.map((l) => (l.startsWith(prefix) ? decodeGitPath(l.slice(prefix.length)) : null)).find((v) => v != null) ?? null;
    const added = header("+++ ");
    const name = (added !== "/dev/null" ? added : null) ?? header("--- ") ?? header("rename to ");
    if (name) return (name.startsWith("b/") || name.startsWith("a/") ? name.slice(2) : name) === path;
    return lines[0] === `diff --git a/${path} b/${path}` || lines[0] === `diff --git ${encodeGitPath(`a/${path}`)} ${encodeGitPath(`b/${path}`)}`;
  });
  return found ?? "";
}

function decodeGitPath(value: string): string | null {
  if (!value.startsWith('"')) return value.split("\t")[0];
  const out: number[] = [];
  const bytes = new TextEncoder().encode(value);
  const escapes: Record<string, number> = { n: 10, t: 9, r: 13, b: 8, f: 12, v: 11, a: 7, "\\": 92, '"': 34 };
  for (let i = 1; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 34) return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(out));
    if (b !== 92) {
      out.push(b);
      continue;
    }
    const c = String.fromCharCode(bytes[++i] ?? 0);
    if (c in escapes) out.push(escapes[c]);
    else if (/[0-7]/.test(c)) {
      const digits = c + String.fromCharCode(bytes[i + 1] ?? 0) + String.fromCharCode(bytes[i + 2] ?? 0);
      if (!/^[0-7]{3}$/.test(digits) || parseInt(digits, 8) > 255) return null;
      out.push(parseInt(digits, 8));
      i += 2;
    } else return null;
  }
  return null;
}

function encodeGitPath(value: string): string {
  let out = '"';
  for (const b of new TextEncoder().encode(value)) {
    if (b === 34) out += '\\"';
    else if (b === 92) out += "\\\\";
    else if (b === 10) out += "\\n";
    else if (b === 9) out += "\\t";
    else if (b === 13) out += "\\r";
    else if (b >= 32 && b <= 126) out += String.fromCharCode(b);
    else out += `\\${b.toString(8).padStart(3, "0")}`;
  }
  return `${out}"`;
}

/**
 * Characters that reorder or hide text (bidi controls, zero-width and soft-hyphen
 * marks): in a branch name or PR title they can make one thing look like another.
 */
const INVISIBLE = /[\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;

/** Display-only text (PR titles): drop invisible and direction-changing characters. */
export function stripInvisible(text: string): string {
  return text.replace(INVISIBLE, "");
}

/** Names that must stay exact (branches): show each hidden character as a visible code. */
export function revealInvisible(text: string): string {
  return text.replace(INVISIBLE, (c) => `⟨U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}⟩`);
}

/** Shown for a fork's pull request: its code must not run with a private repository's access. */
export const FORK_PR_REFUSED = "Tasks can't start from a fork's pull request.";


