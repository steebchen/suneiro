/** A chat deleted in Suneiro Cloud (web). `images`: attachment paths it had not sent yet. */
export type ForgottenChat = { workspaceId: string; sessionIds: string[]; images: string[] };

const caches = new Set<(chat: ForgottenChat) => void>();

/** Everything that keeps something of a chat outside the store registers here how to drop it. */
export const onForgetChat = (drop: (chat: ForgottenChat) => void) => void caches.add(drop);

export const forgetCaches = (chat: ForgottenChat) => tell(caches, chat);

const unsent = new Set<(sessionId: string) => void>();

/** Everything that keeps a chat's unsent text outside the store registers here how to drop it once it was sent (web). */
export const onSent = (drop: (sessionId: string) => void) => void unsent.add(drop);
export const forgetSent = (sessionId: string) => tell(unsent, sessionId);

function tell<T>(all: Set<(value: T) => void>, value: T) {
  for (const drop of all) {
    try {
      drop(value);
    } catch (e) {
      // Blocked storage must not keep the other copies.
      console.error(e);
    }
  }
}
