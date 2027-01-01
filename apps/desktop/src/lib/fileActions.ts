import { create } from "zustand";
import { onForgetChat } from "./forgetChat";

/** An action on a cloud task's files (commit, discard, checkpoints): on its way, or how it ended if that wasn't clear. */
export type FileAction = { pending: boolean; problem?: "unconfirmed" | "notCompared" };

/**
 * Cloud: kept outside the panel, by task and repository, because the panel goes when another task or repository is chosen. What becomes of an
 * action then still belongs to the files it was about. Nothing of it is stored.
 */
export const useFileActions = create<{ actions: Record<string, FileAction> }>(() => ({ actions: {} }));

/** `repositoryId`: one of the task's added repositories; without it, its first one. */
export const fileActionKey = (workspaceId: string, repositoryId = "") => `${workspaceId} ${repositoryId}`;
const put = (key: string, action: FileAction | undefined) =>
  useFileActions.setState(({ actions: { [key]: _, ...rest } }) => ({ actions: action ? { ...rest, [key]: action } : rest }));

/** Returns how to end it: null when it worked. False when nobody is here for it any more: signed out, or the chat is gone. */
export function beginFileAction(key: string) {
  const action: FileAction = { pending: true };
  put(key, action);
  return (problem: FileAction["problem"] | null): boolean => {
    if (useFileActions.getState().actions[key] !== action) return false;
    put(key, problem ? { pending: false, problem } : undefined);
    return true;
  };
}
/** The user looked at the files again. */
export const clearFileAction = (key: string) => {
  if (useFileActions.getState().actions[key]?.pending === false) put(key, undefined);
};
/** Something is on its way in this task: until it has ended the cloud takes nothing else there. */
export const actsIn = (actions: Record<string, FileAction>, workspaceId: string) => Object.entries(actions).some(([key, { pending }]) => pending && key.startsWith(`${workspaceId} `));

export const forgetFileActions = () => useFileActions.setState({ actions: {} });
onForgetChat(({ workspaceId }) => useFileActions.setState(({ actions }) => ({ actions: Object.fromEntries(Object.entries(actions).filter(([key]) => !key.startsWith(`${workspaceId} `))) })));
