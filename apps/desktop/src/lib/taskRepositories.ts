/** A repository that a cloud task works in besides its first one. Their order is the order they were chosen in. */
export type TaskRepository = { repositoryId: string; /** Before the task starts: the branch it starts from. */ branch?: string; /** Where the task has it. */ path?: string; /** Suneiro Cloud says it can't reach it any more. */ lost?: true };
/** As the cloud stores it, and as a new task asks for it. */
export type TaskSource = { repositoryId: string; revision: string; branch?: string; path?: string };

const isSource = (s: any): s is TaskSource => typeof s?.repositoryId === "string" && !!s.repositoryId && typeof s.revision === "string" && /^[0-9a-f]{40}$/.test(s.revision);

/** The repositories after the first one, in the task's own order. One that can't be read makes the whole answer wrong: it is never left out in silence. */
export function additionalSources(task: any): TaskSource[] {
  const list = task?.additionalSources;
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list) || !list.every(isSource) || new Set([task.source?.repositoryId, ...list.map((s) => s.repositoryId)]).size !== list.length + 1) throw new Error("Cloud task has invalid repositories");
  return list.map(({ repositoryId, revision, path }) => ({ repositoryId, revision, ...(typeof path === "string" ? { path } : {}) }));
}

export const sameSources = (a: TaskSource[], b: TaskSource[]) => a.length === b.length && a.every((s, i) => s.repositoryId === b[i].repositoryId && s.revision === b[i].revision);

/** For the app, of a task that has started. `task_event` in `cloud/publish.rs` makes the same. */
export const taskRepositories = (task: any): TaskRepository[] =>
  (Array.isArray(task?.additionalSources) ? task.additionalSources : []).flatMap((s: any) =>
    typeof s?.repositoryId === "string" ? [{ repositoryId: s.repositoryId, ...(typeof s.path === "string" ? { path: s.path } : {}), ...(s.publish?.reason === "access_ended" ? { lost: true as const } : {}) }] : [],
  );

/** How many repositories one new task can have; 1 where the cloud doesn't offer more. */
export function maxRepositories(features: Record<string, unknown> | undefined, limits: { maxTaskRepositories?: unknown } | undefined): number {
  const max = limits?.maxTaskRepositories;
  return features?.multiRepositoryTasks === true && typeof max === "number" && Number.isSafeInteger(max) && max > 1 ? max : 1;
}

export const RELATED_UNSUPPORTED = "A task with several repositories can't have related tasks yet. Start a new task instead.";

/** Why the cloud refused something in a task with several repositories, or null when it is about something else. */
export function repositoryRefusal(code: string, name: string | null): string | null {
  const it = name ?? "one of this task's repositories";
  switch (code) {
    case "task_repository_unavailable":
      return `Suneiro Cloud can't reach ${it} any more, so this task takes no new messages. Connect it again, or start a new task without it.`;
    case "repository_forbidden":
    case "repository_scope_mismatch":
    case "private_repository_unavailable":
      return `Suneiro Cloud has no access to ${it}. Connect it on GitHub, or remove it from the task. Nothing was started.`;
    case "multi_repository_unavailable":
      return "Tasks with several repositories aren't available right now. Remove the added ones to start with one.";
    case "multi_repository_unsupported":
      return RELATED_UNSUPPORTED;
    default:
      return null;
  }
}

/** The repositories of a chat besides its first one, whether its task has started or not. */
export const alsoIn = (view: { cloudTask?: { additional?: TaskRepository[] } | null; draftRepositories?: TaskRepository[] } | undefined): TaskRepository[] => (view?.cloudTask ? view.cloudTask.additional : view?.draftRepositories) ?? NONE;
const NONE: TaskRepository[] = [];
