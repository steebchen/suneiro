/** A repository that a cloud task works in besides its first one. Their order is the order they were chosen in. */
export type TaskRepository = { repositoryId: string; /** As the page last knew it: the account's list can have dropped it since. */ name?: string; /** Before the task starts: the branch it starts from. */ branch?: string; /** Where the task has it. */ path?: string; /** Before the task starts: its start commit is being looked up. */ adding?: true; /** ... or couldn't be, for this reason. Nothing starts until it is added or removed. */ problem?: string };
/** As the cloud stores it, and as a new task asks for it. */
export type TaskSource = { repositoryId: string; revision: string; branch?: string; path?: string };
/** One that was chosen for a new task. Without `adding` and `problem` it has its start commit. */
export type ChosenSource = TaskSource & Pick<TaskRepository, "adding" | "problem">;
export const isReady = (s: Pick<TaskRepository, "adding" | "problem">) => !s.adding && s.problem === undefined;

/** A repository and its whole start commit. The cloud never gives out an empty ID, so one names no repository. */
export const isSource = (s: any): s is TaskSource => typeof s?.repositoryId === "string" && !!s.repositoryId && typeof s.revision === "string" && /^[0-9a-f]{40}$/.test(s.revision);

/** The repositories after the first one, in the task's own order. One that can't be read makes the whole answer wrong: it is never left out in silence. */
export function additionalSources(task: any): TaskSource[] {
  const list = task?.additionalSources;
  // Only a task without the field has one repository. Anything else in its place is an answer that can't be read.
  if (list === undefined) return [];
  if (!Array.isArray(list) || !list.length || !list.every(isSource) || new Set([task.source?.repositoryId, ...list.map((s) => s.repositoryId)]).size !== list.length + 1) throw new Error("Cloud task has invalid repositories");
  return list.map(({ repositoryId, revision, path }) => ({ repositoryId, revision, ...(typeof path === "string" ? { path } : {}) }));
}

export const sameSources = (a: TaskSource[], b: TaskSource[]) => a.length === b.length && a.every((s, i) => s.repositoryId === b[i].repositoryId && s.revision === b[i].revision);

/** For the app, of a task that has started. `task_event` in `cloud/publish.rs` makes the same. */
export const taskRepositories = (task: any): TaskRepository[] =>
  (Array.isArray(task?.additionalSources) ? task.additionalSources : []).flatMap((s: any) =>
    typeof s?.repositoryId === "string" ? [{ repositoryId: s.repositoryId, ...(typeof s.path === "string" ? { path: s.path } : {}) }] : [],
  );

/** How many repositories one new task can have; 1 where the cloud doesn't offer more. */
export function maxRepositories(features: Record<string, unknown> | undefined, limits: { maxTaskRepositories?: unknown } | undefined): number {
  const max = limits?.maxTaskRepositories;
  return features?.multiRepositoryTasks === true && typeof max === "number" && Number.isSafeInteger(max) && max > 1 ? max : 1;
}

export const RELATED_UNSUPPORTED = "A task with several repositories can't have related tasks yet. Start a new task instead.";

/** An answer about the task doesn't have the repositories it was started with, or they can't be read. */
export const MISMATCH = "The repositories Suneiro Cloud reports for this task don't match the ones it should have. You can read the task, but not continue it here. Nothing was sent again.";
export const MISMATCH_HINT = "This task's repositories don't match";
export const NOT_ALL_ADDED = "Not every repository is added yet. Wait for it, try it again, or remove it. Nothing was sent.";

/** Why the cloud refused something in a task with several repositories, or null when it is about something else. */
export function repositoryRefusal(code: string, name: string | null, first = false): string | null {
  const it = name ?? "one of this task's repositories";
  const without = first ? "start a task in another one" : "remove it from the task";
  switch (code) {
    case "task_repository_unavailable":
      return `Suneiro Cloud can't reach ${it} any more, so this task takes no new messages. Connect it again and send your message again, or start a new task without it.`;
    case "repository_forbidden":
    case "repository_scope_mismatch":
      return `Suneiro Cloud has no access to ${it}. Connect it on GitHub, or ${without}. Nothing was started.`;
    // Neither says that the account has lost it.
    case "private_repository_unavailable":
      return `Suneiro Cloud can't use ${it} right now. Try again later, or ${without}. Nothing was started.`;
    case "source_unavailable":
      return `Suneiro Cloud can't read the start commit of ${it}. Add it again from another branch, or ${without}. Nothing was started.`;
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
