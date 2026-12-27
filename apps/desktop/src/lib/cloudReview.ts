import type {
  ChangedFile,
  CloudWorkspaceOperation,
  CloudWorkspaceRequest,
} from "./api";

export type CloudReview = {
  revision: string;
  contentHash: string;
  files: ChangedFile[];
  diff: string;
  /** Whether a commit doesn't have everything of it; missing when the cloud doesn't say. */
  uncommitted?: boolean;
};
export type CloudCheckpoint = { sha: string; createdAt?: string | number };
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const hash = /^[a-f0-9]{64}$/;
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const pathSafe = (value: string) =>
  !!value &&
  !value.startsWith("/") &&
  !value.includes(String.fromCharCode(92)) &&
  !/[\u0000-\u001f]/.test(value) &&
  !value.split("/").some((part) => !part || part === "." || part === "..");
/** A branch that a pull request can go into, never the own one of a cloud task. */
export const cloudBranch = (value: string) =>
  value.length <= 250 &&
  /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value) &&
  !value.includes("..") &&
  !value.includes("//") &&
  !value.endsWith("/") &&
  !value.endsWith(".") &&
  !value.endsWith(".lock") &&
  // No cloud task's own branch, by its old or its new name.
  !/^(?:phantom|suneiro)\/task-/.test(value);
const count = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;

export function parseCloudReview(value: unknown): CloudReview {
  if (
    !record(value) ||
    value.operation !== "review" ||
    typeof value.revision !== "string" ||
    !sha.test(value.revision) ||
    typeof value.contentHash !== "string" ||
    !hash.test(value.contentHash) ||
    !Array.isArray(value.files) ||
    value.files.length > 10000 ||
    typeof value.diff !== "string" ||
    new TextEncoder().encode(value.diff).length > 1024 * 1024
  )
    throw new Error(
      "Cloud did not return a complete, revision-bound review snapshot.",
    );
  const paths = new Set<string>();
  const files = value.files.map((file): ChangedFile => {
    if (
      !record(file) ||
      typeof file.path !== "string" ||
      !pathSafe(file.path) ||
      paths.has(file.path) ||
      typeof file.status !== "string"
    )
      throw new Error("Cloud review returned invalid file metadata.");
    paths.add(file.path);
    return {
      path: file.path,
      status: file.status,
      additions: count(file.additions),
      deletions: count(file.deletions),
    };
  });
  return {
    revision: value.revision,
    contentHash: value.contentHash,
    files,
    diff: value.diff,
    ...(typeof value.uncommitted === "boolean"
      ? { uncommitted: value.uncommitted }
      : {}),
  };
}

/** The files of a `git diff`, with their changed lines counted. */
export function filesInDiff(diff: string): ChangedFile[] {
  const files: { path: string; status: string; additions: number; deletions: number }[] = [];
  let hunk = false;
  for (const line of diff.split("\n")) {
    // Inside a hunk every line starts with a space, +, - or a backslash.
    if (line.startsWith("diff --git ")) {
      hunk = false;
      files.push({ path: line.replace(/^diff --git .* "?b\//, "").replace(/"$/, ""), status: "M", additions: 0, deletions: 0 });
      continue;
    }
    const file = files.at(-1);
    if (!file) continue;
    if (line.startsWith("@@")) hunk = true;
    else if (hunk) {
      if (line.startsWith("+")) file.additions++;
      else if (line.startsWith("-")) file.deletions++;
    } else if (line.startsWith("new file mode ")) file.status = "A";
    else if (line.startsWith("deleted file mode ")) file.status = "D";
    else if (line.startsWith("rename from ")) file.status = "R";
  }
  return files;
}

export function parseCloudCheckpoints(value: unknown): CloudCheckpoint[] {
  if (!record(value) || !Array.isArray(value.checkpoints)) return [];
  return value.checkpoints.flatMap((entry) =>
    record(entry) &&
    entry.version === 1 &&
    typeof entry.sha === "string" &&
    sha.test(entry.sha)
      ? [
          {
            sha: entry.sha,
            ...(typeof entry.createdAt === "string" ||
            typeof entry.createdAt === "number"
              ? { createdAt: entry.createdAt }
              : {}),
          },
        ]
      : [],
  );
}

export function reviewedCloudRequest(
  review: CloudReview,
  operation: CloudWorkspaceOperation,
  input: {
    path?: string;
    message?: string;
    checkpoint?: string;
    base?: string;
    body?: string;
  },
  confirmed: boolean,
): CloudWorkspaceRequest {
  if (
    ![
      "checkpoint",
      "restore_checkpoint",
      "revert_file",
      "commit",
      "push",
      "pr",
    ].includes(operation)
  )
    throw new Error("Unsupported cloud operation.");
  if (
    !confirmed ||
    !sha.test(review.revision) ||
    !hash.test(review.contentHash)
  )
    throw new Error(
      "Review and confirm this exact cloud snapshot before applying an action.",
    );
  const request: CloudWorkspaceRequest = {
    operation,
    expectedRevision: review.revision,
    expectedContentHash: review.contentHash,
    confirm: true,
  };
  if (operation === "revert_file") {
    if (
      !input.path ||
      !pathSafe(input.path) ||
      !review.files.some((file) => file.path === input.path)
    )
      throw new Error("Choose a file from the reviewed snapshot.");
    request.path = input.path;
  }
  if (operation === "commit") {
    const message = input.message?.trim();
    if (!message || new TextEncoder().encode(message).length > 10000)
      throw new Error("A message of at most 10,000 bytes is required.");
    request.message = message;
  }
  // Push/PR never choose the destination branch: the cloud task publishes only its
  // own generated branch, which the server fills in and enforces.
  if (operation === "pr") {
    const title = input.message?.trim();
    if (!title || title.length > 200 || /[\u0000-\u001f\u007f]/.test(title))
      throw new Error(
        "A pull request title of at most 200 characters is required.",
      );
    const base = input.base?.trim();
    if (!base || !cloudBranch(base))
      throw new Error("Choose a valid base branch for the pull request.");
    if (input.body !== undefined && (input.body.length > 65_536 || input.body.includes("\0")))
      throw new Error("A description of at most 65,536 characters is required.");
    request.title = title;
    request.base = base;
    if (input.body) request.body = input.body;
  }
  if (operation === "restore_checkpoint") {
    if (!input.checkpoint || !sha.test(input.checkpoint))
      throw new Error("Choose a verified checkpoint manifest.");
    request.checkpoint = input.checkpoint;
  }
  return request;
}
