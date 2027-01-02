import type { Workspace, Catalog, CoreEvent } from "./api";
import { payersOf } from "./cloudModel";

export function isCloudWorkspace(
  workspace: Pick<Workspace, "path"> | null | undefined,
): boolean {
  return workspace?.path.startsWith("phantom://") ?? false;
}

/** Until 0.12.1 the app made up a branch, `phantom/<8 hex digits>`, for a Cloud task from elsewhere (`has_made_up_branch` in crates/core/src/store.rs). */
export const withRealBranch = (workspace: Workspace): Workspace =>
  isCloudWorkspace(workspace) && /^phantom\/[0-9a-f]{8}$/.test(workspace.branch) ? { ...workspace, branch: workspace.baseBranch } : workspace;

/** Why nothing can be written in a Cloud chat whose repository the account lost (web). */
export const NO_REPOSITORY =
  "Your account no longer has access to this task's repository. You can still read the task, but not change it.";

/** Why a Cloud chat can only be read (web). */
export type ReadOnly = "repository" | "archived";
export const ARCHIVED_NOTE = "This task is archived. You can read it here, but not continue it.";
export const NOT_RESTORABLE = "This task is archived and can't be restored any more. You can still read it.";
export const ARCHIVED_HINT = "This task is archived";

export const NO_REPOSITORY_HINT = "No access to this task's repository";

/** Suneiro Cloud's order: latest activity first, then by id. A cloud that doesn't say, and a chat not sent yet, count from their creation. */
export function byActivity(
  a: Pick<Workspace, "id" | "createdAt" | "lastActivityAt">,
  b: Pick<Workspace, "id" | "createdAt" | "lastActivityAt">,
): number {
  return (
    (b.lastActivityAt ?? b.createdAt) - (a.lastActivityAt ?? a.createdAt) ||
    (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
  );
}

export function cloudCatalogs(value: unknown): Record<string, Catalog> {
  if (
    !value ||
    typeof value !== "object" ||
    !("agents" in value) ||
    !Array.isArray(value.agents)
  )
    return {};
  const catalogs: Record<string, Catalog> = {};
  for (const agent of value.agents) {
    if (
      !agent ||
      typeof agent !== "object" ||
      agent.available !== true ||
      !["claude", "codex", "opencode"].includes(agent.family) ||
      !Array.isArray(agent.models)
    )
      continue;
    // `models` alone says what may be chosen; `modelDetails` (newer servers) only how it is called.
    const names = new Map<unknown, string>();
    for (const detail of Array.isArray(agent.modelDetails) ? agent.modelDetails : [])
      if (typeof detail?.name === "string" && detail.name.trim()) names.set(detail.id, detail.name.trim());
    const models = agent.models.filter(
      (model: unknown): model is string =>
        typeof model === "string" && !!model.trim(),
    );
    catalogs[agent.family] = {
      models: [...new Set<string>(models)].map((model) => ({ value: model, name: names.get(model) ?? model })),
      efforts: [],
      hasFast: false,
      updatedAt: Date.now(),
      ...(payersOf(agent).length ? { payers: payersOf(agent) } : {}),
    };
  }
  return catalogs;
}

export function mergeCloudHistory(
  history: CoreEvent[],
  live: CoreEvent[],
): CoreEvent[] {
  if (![...history, ...live].some((event) => event.cloudSeq !== undefined)) {
    let overlap = Math.min(history.length, live.length);
    for (; overlap > 0; overlap--) {
      if (
        history
          .slice(-overlap)
          .every(
            (event, index) =>
              JSON.stringify(event) === JSON.stringify(live[index]),
          )
      )
        break;
    }
    return [...history, ...live.slice(overlap)];
  }
  const seen = new Set(
    history.flatMap((event) =>
      event.cloudSeq === undefined ? [] : [event.cloudSeq],
    ),
  );
  const highwater = history.reduce(
    (max, event) => Math.max(max, event.cloudSeq ?? -1),
    -1,
  );
  const tail = live.filter((event) => {
    const seq = event.cloudSeq;
    if (seq === undefined) return false;
    if (seq <= highwater || seen.has(seq)) return false;
    seen.add(seq);
    return true;
  });
  return [...history, ...tail];
}

export const TASKS_CLOSED =
  "Cloud tasks aren't available right now. You can still connect repositories.";

/** The cloud offers no agent, so nobody can start a task. */
export function tasksClosed(value: unknown): boolean {
  const agents = (value as { agents?: unknown } | null | undefined)?.agents;
  return !(
    Array.isArray(agents) && agents.some((agent) => agent?.available === true)
  );
}

export function cloudFeatures(value: unknown): Record<string, boolean> {
  if (
    !value ||
    typeof value !== "object" ||
    !("features" in value) ||
    !value.features ||
    typeof value.features !== "object"
  )
    return {};
  return Object.fromEntries(
    Object.entries(value.features).filter(
      (entry): entry is [string, boolean] => typeof entry[1] === "boolean",
    ),
  );
}
export const CLOUD_IMAGE_REASON =
  "Images are not supported by this cloud task.";

export function isSafeCloudBrowserUrl(value: string): boolean {
  try {
    if (/[\u0000-\u001f]/.test(value)) return false;
    const url = new URL(value);
    return (
      !url.username &&
      !url.password &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" &&
          ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
    );
  } catch {
    return false;
  }
}

export function cloudScopes(value: unknown): string[] {
  if (
    !value ||
    typeof value !== "object" ||
    !("auth" in value) ||
    !value.auth ||
    typeof value.auth !== "object" ||
    !("capabilities" in value.auth) ||
    !Array.isArray(value.auth.capabilities)
  )
    return [];
  return value.auth.capabilities.filter(
    (scope): scope is string => typeof scope === "string",
  );
}

export async function readCloudResource<T>(read: () => Promise<T>): Promise<{ available: true; data: T } | { available: false }> {
  try { return { available: true, data: await read() }; }
  catch { return { available: false }; }
}
