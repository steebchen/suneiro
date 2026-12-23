/** A chat deleted in Suneiro Cloud (web). `images`: attachment paths it had not sent yet. */
export type ForgottenChat = { workspaceId: string; sessionIds: string[]; images: string[] };

const caches = new Set<(chat: ForgottenChat) => void>();

/** Everything that keeps something of a chat outside the store registers here how to drop it. */
export const onForgetChat = (drop: (chat: ForgottenChat) => void) => void caches.add(drop);

export function forgetCaches(chat: ForgottenChat) {
  for (const drop of caches) {
    try {
      drop(chat);
    } catch (e) {
      // Blocked storage must not keep the other copies.
      console.error(e);
    }
  }
}
