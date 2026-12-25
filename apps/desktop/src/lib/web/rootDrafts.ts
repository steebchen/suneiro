import type { RemoteEvent } from "../phantomEvents";
import type { RootDraft } from "../root";

/** What a `draft` frame says, or null when it is broken. */
export function readDraft(data: unknown): RootDraft | null {
  const { turnId, step, text } = (data ?? {}) as Record<string, unknown>;
  return typeof turnId === "string" && turnId && typeof step === "number" && Number.isSafeInteger(step) && typeof text === "string" ? { turnId, step, text } : null;
}

const ENDS = ["turn_completed", "turn_failed", "cancelled"];

/**
 * What Root is writing in one chat, next to its stored events and never one of them. A step is one call of the model. Its rows come
 * one by one: `usage`, its text if there is any, then one for each tool. So the draft stays at `usage` and goes with the row after it.
 */
export class RootDrafts {
  now: RootDraft | null = null;
  /** The highest stored step of a turn, all of them once it is over: what still arrives of their drafts is late. */
  private readonly stored = new Map<string, number>();

  private isStored = ({ turnId, step }: RootDraft) => step <= (this.stored.get(turnId) ?? 0);

  /** Returns whether the draft is shown from now on. */
  take(draft: RootDraft): boolean {
    const { now } = this;
    if (this.isStored(draft) || (now && (now.turnId !== draft.turnId || draft.step < now.step))) return false;
    this.now = draft;
    return true;
  }

  /** Its turn is about a chat that was deleted: the cloud has ended it. Returns whether a draft goes with it. */
  end(turnId: string): boolean {
    this.stored.set(turnId, Infinity);
    if (this.now?.turnId !== turnId) return false;
    this.now = null;
    return true;
  }

  /** New rows, each of them once and in order. Returns whether the draft goes with them. */
  rows(events: RemoteEvent[]): boolean {
    const before = this.now;
    for (const { type, turnId } of events) {
      const own = !!this.now && turnId === this.now.turnId;
      if (turnId && ENDS.includes(type)) this.stored.set(turnId, Infinity);
      // Without an end of its own the turn is over at the latest when the next one begins.
      if (own ? type !== "usage" && this.isStored(this.now!) : type === "user_message") this.now = null;
      // No row names its step, and a refused call has none. But a draft comes after all rows of the steps before it, so this is its step or a later one.
      if (turnId && type === "usage") this.stored.set(turnId, Math.max((this.stored.get(turnId) ?? 0) + 1, own ? this.now!.step : 0));
    }
    return !!before && !this.now;
  }
}
