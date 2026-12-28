import { create } from "zustand";
import { onForgetChat } from "../forgetChat";
import { ROOT_ID } from "../root";
import { inList, repositoryLost, useStore } from "../store";

/**
 * Web: deleting a Cloud chat (`DELETE /v1/tasks/{id}`). Phantom deletes its messages, images,
 * results and sandbox, and refuses while a turn runs. The chat leaves the app only once
 * Phantom confirmed (`workspaceDeleted`, phantomTransport.ts). Root's chat (`ROOT_ID`) is deleted the same
 * way (`DELETE /v1/root`), and an empty one takes its place (`rootReplaced`).
 */
export type DeleteTarget = { workspaceId: string; title: string };

/** The chat whose deletion is being confirmed. */
export const useDeleteChat = create<{ target: DeleteTarget | null }>(() => ({ target: null }));
export const askDeleteChat = (workspaceId: string, title: string) => useDeleteChat.setState({ target: { workspaceId, title } });

// Gone meanwhile, for example deleted on another device: nothing left to ask.
onForgetChat(({ workspaceId }) => {
  if (useDeleteChat.getState().target?.workspaceId === workspaceId) useDeleteChat.setState({ target: null });
});

export const TURN_RUNNING = "A turn is running. Stop it first, then delete the task.";
const ROOT_RUNNING = "Root is working. Stop it first, then delete the chat.";
/** Without the repository Phantom doesn't stop a turn. */
const TURN_RUNNING_UNSTOPPABLE = "A turn is still running. Wait until it has finished, then delete the task.";

/**
 * Why this chat can't be deleted right now, or null. An open question is part of a turn. A chat that was not opened since the page
 * loaded has no known state here; Phantom refuses that one itself (`turn_active`). A lost repository is no reason: the chat is still the user's.
 */
export function deleteBlocked(s: ReturnType<typeof useStore.getState>, workspaceId: string): string | null {
  if (workspaceId === ROOT_ID) return s.views[ROOT_ID]?.state === "running" ? ROOT_RUNNING : null;
  // Archived: Phantom archives nothing during a turn, so a state seen before is out of date.
  const workspace = s.workspaces.find((w) => w.id === workspaceId);
  if (!workspace || !inList(workspace)) return null;
  const busy = (s.sessions[workspaceId] ?? []).some(({ id }) => {
    const view = s.views[id];
    return !!view && (view.state === "running" || view.state === "connecting");
  });
  return !busy ? null : repositoryLost(s, workspace.repoId) ? TURN_RUNNING_UNSTOPPABLE : TURN_RUNNING;
}

const PROBLEMS: Record<string, string> = {
  turn_active: TURN_RUNNING,
  workspace_busy: "Suneiro Cloud is still finishing work in this task. Try again in a moment.",
  recovery_busy: "Suneiro Cloud is still restoring this task. Try again later.",
  message_sending: "Your message is still being sent. Try again in a moment.",
  start_unconfirmed: "It isn't known yet whether Suneiro Cloud started this task. Reload the page, then delete it.",
  // Only a Phantom that doesn't delete without the repository yet.
  repository_unavailable: "Suneiro Cloud didn't delete this task: your account no longer has access to this task's repository. The task is still in your list. Connect the repository again, then retry.",
  unauthorized: "Your sign-in has expired. Sign in again, then delete the task.",
  forbidden: "Your sign-in isn't allowed to delete tasks.",
};

const ROOT_PROBLEMS: Record<string, string> = {
  turn_active: ROOT_RUNNING,
  root_busy: "Root is still doing something you allowed. Wait until it is done, then delete the chat.",
  forbidden: "Your sign-in isn't allowed to delete chats.",
  unauthorized: "Your sign-in has expired. Sign in again, then delete the chat.",
  message_sending: "Root is still getting your message or your choice of the model. Try again in a moment.",
};

/** One sentence per refusal; the server's own text is never shown. */
export function deleteProblem(error: unknown, root = false): string {
  const { code, status, details } = (error ?? {}) as { code?: unknown; status?: unknown; details?: { repositoryLost?: unknown } };
  if (code === "turn_active" && details?.repositoryLost === true) return TURN_RUNNING_UNSTOPPABLE;
  const problems = root ? ROOT_PROBLEMS : PROBLEMS;
  if (typeof code === "string" && Object.hasOwn(problems, code)) return problems[code];
  if (status === 429) return "Too many requests. Wait a minute, then try again.";
  if (root) return "Suneiro Cloud didn't confirm the deletion, so the chat is still here. Check your connection and try again.";
  return "Suneiro Cloud didn't confirm the deletion, so the task is still in your list. Check your connection and try again.";
}
