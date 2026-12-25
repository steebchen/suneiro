import type { CoreEvent } from "../api";
import type { RemoteEvent } from "../phantomEvents";
import type { RootDraft } from "../root";

/** What a `draft` frame says, or null when it is broken. */
export function readDraft(data: unknown): RootDraft | null {
  const { turnId, step, text } = (data ?? {}) as Record<string, unknown>;
  return typeof turnId === "string" && turnId && typeof step === "number" && Number.isSafeInteger(step) && typeof text === "string" ? { turnId, step, text } : null;
}

const isText = (e: CoreEvent) => e.type === "sessionUpdate" && e.update?.sessionUpdate === "agent_message_chunk";
/** `usage`, `turn_completed`, `turn_failed` and `cancelled`: nothing more is written in this turn. */
const isEnd = (e: CoreEvent) => e.type === "usage" || e.type === "turnEnd";

/**
 * What Root is writing in one chat, next to its stored events and never one of them. The stored rows come one by one, and the text of
 * the answer before the end of its turn: while a draft is shown, the text and what follows wait here, so that they take its place in
 * one update. They are in the event log already.
 */
export class RootDrafts {
  now: RootDraft | null = null;
  private held: CoreEvent[] = [];
  /** Turns whose end was read: what still arrives of their drafts is late. */
  private readonly over = new Set<string>();
  /** The turn whose newest row is a text that is shown: a draft would say it a second time. */
  private said: string | null = null;

  /** A draft. Returns the rows it makes room for (its step comes after them), or null when it isn't shown. */
  take(draft: RootDraft): CoreEvent[] | null {
    const { now } = this;
    if (this.over.has(draft.turnId) || (now ? now.turnId !== draft.turnId || draft.step < now.step : this.said === draft.turnId)) return null;
    this.now = draft;
    return now && draft.step > now.step ? this.held.splice(0) : [];
  }

  /** New rows and what they are to the app. Returns those to show now, and whether the draft goes with them. */
  rows(raw: RemoteEvent[], fresh: CoreEvent[]): { events: CoreEvent[]; ended: boolean } {
    const turns = new Map(raw.map((e) => [e.seq, e.turnId ?? null]));
    const events: CoreEvent[] = [];
    const before = this.now;
    for (const e of fresh) {
      const turn = turns.get(e.cloudSeq!) ?? null;
      if (turn && isEnd(e)) this.over.add(turn);
      // Without an end of its own the turn is over at the latest when the next one begins.
      if (this.now && (turn === this.now.turnId ? isEnd(e) : e.type === "userMessage")) events.push(...this.end());
      if (this.now && (this.held.length || (turn === this.now.turnId && isText(e)))) {
        this.held.push(e);
        continue;
      }
      events.push(e);
      if (turn) this.said = isText(e) ? turn : null;
    }
    return { events, ended: !!before && !this.now };
  }

  /** The draft goes. Returns the rows that waited for it. */
  end(): CoreEvent[] {
    this.now = null;
    return this.held.splice(0);
  }

  /** A row that waits can change, too. */
  change(edit: (e: CoreEvent) => CoreEvent) {
    this.held = this.held.map(edit);
  }
}
