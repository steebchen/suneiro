import { create } from "zustand";
import type { Note, Opened, Step } from "./cloudPublish";
import type { CloudReview } from "./cloudReview";

/**
 * One step on its way. `commandId`: only watched here, because another page or device asked for it, or this one before a reload.
 * `unfinished`: for longer than `UNFINISHED_MS`. It is still watched and nothing else is sent, but the chat doesn't wait for it any more.
 */
export type Run = { step: Step; update: boolean; since: number; commandId?: string; unfinished?: true };
export type PublishChat = {
  /** The form is open. Its texts stay until the pull request is open, only here and never in storage. */
  open: boolean;
  title: string | null;
  body: string;
  base: string | null;
  /** What is known of the target: `locked` once the cloud had a request for a pull request, whatever became of it. */
  target: "reading" | "free" | "locked" | "unreadable";
  run: Run | null;
  note: Note | null;
  /** A command that ended without an event: its runner is gone. */
  over: string | null;
  /** The files as the run read or left them; the panel shows these instead of asking again. */
  review: CloudReview | null;
  /** Opened, before its event is here. */
  opened: Opened | null;
};
export const newPublish: PublishChat = { open: false, title: null, body: "", base: null, target: "reading", run: null, note: null, over: null, review: null, opened: null };

/** Cloud: the pull requests that are being written or made, per chat. Nothing of it is stored. */
export const usePublishStore = create<{ chats: Record<string, PublishChat> }>(() => ({ chats: {} }));

export const publishChat = (sessionId: string) => usePublishStore.getState().chats[sessionId] ?? newPublish;
export function setPublish(sessionId: string, change: Partial<PublishChat>) {
  const { chats } = usePublishStore.getState();
  usePublishStore.setState({ chats: { ...chats, [sessionId]: { ...(chats[sessionId] ?? newPublish), ...change } } });
}
/** While it is made, this chat sends nothing; null as well once a step has taken too long. */
export const waitsFor = ({ run }: Pick<PublishChat, "run">) => (run && !run.unfinished ? run : null);
export const publishing = (sessionId: string) => !!waitsFor(publishChat(sessionId));
const forgotten = new Map<string, number>();
/** Another number once the chat was forgotten: what still ran for it then says nothing to the one that is here now. */
export const lifeOf = (sessionId: string) => forgotten.get(sessionId) ?? 0;
/** Signed out, another account, or the chat is gone. */
export function forgetPublish(sessionIds?: Iterable<string>) {
  const chats = { ...usePublishStore.getState().chats };
  for (const id of sessionIds ?? Object.keys(chats)) {
    if (chats[id]) forgotten.set(id, lifeOf(id) + 1);
    delete chats[id];
  }
  usePublishStore.setState({ chats });
}
