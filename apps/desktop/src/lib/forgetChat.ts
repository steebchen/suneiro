/** A chat deleted in Suneiro Cloud (web). `images`: attachment paths it had not sent yet. */
export type ForgottenChat = { workspaceId: string; sessionIds: string[]; images: string[] };

const caches = new Set<(chat: ForgottenChat) => void>();

/** Everything that keeps something of a chat outside the store registers here how to drop it. */
export const onForgetChat = (drop: (chat: ForgottenChat) => void) => void caches.add(drop);

export const forgetCaches = (chat: ForgottenChat) => tell(caches, chat);

/** A message whose send had no clear answer, and which the cloud turned out to have: its Idempotency-Key and its place. */
export type ConfirmedSend = { operation: string; taskId: string; seq: number; /** It waits in the cloud's list, and has no place in the chat yet. */ queued?: boolean };

const unsent = new Set<(sessionId: string, confirmed?: ConfirmedSend) => void>();

/** Everything that keeps a chat's unsent text registers here how to drop it once it was sent (web). */
export const onSent = (drop: (sessionId: string, confirmed?: ConfirmedSend) => void) => void unsent.add(drop);
export const forgetSent = (sessionId: string, confirmed?: ConfirmedSend) => tell(unsent, sessionId, confirmed);

const queued = new Set<(operation: string) => void>();
/** Web: a new message for the cloud's list is there now, or the user deleted it: nothing of it is kept any more. */
export const onAdded = (drop: (operation: string) => void) => void queued.add(drop);
export const forgetAdded = (operation: string) => tell(queued, operation);

const moved = new Set<(from: { workspaceId: string; sessionId: string }, taskId: string) => void>();

/** Web: a chat whose first message had no clear answer turned out to be a task the list has already. What was unsent in it goes to that task's chat (both its IDs are the task's). */
export const onMoved = (move: (from: { workspaceId: string; sessionId: string }, taskId: string) => void) => void moved.add(move);
export const moveUnsent = (from: { workspaceId: string; sessionId: string }, taskId: string) => tell(moved, from, taskId);

function tell<T extends unknown[]>(all: Set<(...value: T) => void>, ...value: T) {
  for (const drop of all) {
    try {
      drop(...value);
    } catch (e) {
      // Blocked storage must not keep the other copies.
      console.error(e);
    }
  }
}
