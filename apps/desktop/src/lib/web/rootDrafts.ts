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
  /** How many steps of a turn are stored, all of them once it is over: what still arrives of their drafts is late. */
  private readonly stored = new Map<string, number>();
  /** The number of a turn's first step: 1, unless the cloud names a 0. */
  private first = 1;

  private isStored = ({ turnId, step }: RootDraft) => step < this.first + (this.stored.get(turnId) ?? 0);

  /** Returns whether the draft is shown from now on. */
  take(draft: RootDraft): boolean {
    this.first = Math.min(this.first, Math.max(0, draft.step));
    const { now } = this;
    if (this.isStored(draft) || (now && (now.turnId !== draft.turnId || draft.step < now.step))) return false;
    this.now = draft;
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
      if (turnId && type === "usage") this.stored.set(turnId, (this.stored.get(turnId) ?? 0) + 1);
    }
    return !!before && !this.now;
  }
}
