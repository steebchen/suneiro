import { onForgetChat } from "../forgetChat";
import type { Step } from "../cloudPublish";

/**
 * Web: the last step of a pull request this browser asked for, per task. Its events say everything once the cloud has a request; until
 * then only this browser knows that a pull request may be on its way, and into which branch. So it is stored before the request goes
 * out, and never with a title, a description or a file. It is no copy of a chat (docs/WEB.md).
 */
export type Asked = { step: Step; operation: string; /** when its request was open last */ at: number; /** only of a pull request */ base?: string };
type Saved = { subject: string | null; tasks: Record<string, Asked> };
type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const KEY = "suneiro.web.pullRequests";
const MAX = 50;
const stores = new Set<PublishMemory>();

export class PublishMemory {
  /** Also here, for a browser that stores nothing. */
  private memory: Saved = { subject: null, tasks: {} };
  constructor(private readonly storage: Store | undefined, private readonly subject: () => string | null) {
    stores.add(this);
  }

  private read(): Saved {
    let saved: Saved | null = null;
    try {
      saved = JSON.parse(this.storage?.getItem(KEY) ?? "null");
    } catch {}
    const found = saved && typeof saved.tasks === "object" && saved.tasks ? saved : this.memory;
    return found.subject === this.subject() ? found : { subject: this.subject(), tasks: {} };
  }

  private write(tasks: Record<string, Asked>) {
    const kept = Object.entries(tasks).sort(([, a], [, b]) => b.at - a.at).slice(0, MAX);
    this.memory = { subject: this.subject(), tasks: Object.fromEntries(kept) };
    try {
      if (kept.length) this.storage?.setItem(KEY, JSON.stringify(this.memory));
      else this.storage?.removeItem(KEY);
    } catch {}
  }

  get(taskId: string): Asked | null {
    const asked = this.read().tasks[taskId];
    return asked && ["commit", "push", "pr"].includes(asked.step) && typeof asked.operation === "string" && typeof asked.at === "number" ? asked : null;
  }

  /** `null`: nothing of this task any more. */
  set(taskId: string, asked: Asked | null) {
    const { [taskId]: _, ...tasks } = this.read().tasks;
    this.write(asked ? { ...tasks, [taskId]: asked } : tasks);
  }

  /** Signed out, or another account. */
  clear() {
    this.write({});
  }
  close = () => void stores.delete(this);
}

onForgetChat(({ workspaceId }) => {
  for (const store of stores) store.set(workspaceId, null);
});
