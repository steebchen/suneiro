import { api } from "./api";
import { platform } from "./platform";

/** OS notification, at most once per id (claims are durable on desktop). */
export async function notifyOnce(id: string, title: string, body: string) {
  await platform.notify(title, body, () => api.claimNotification(id));
}
