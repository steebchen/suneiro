/**
 * Cloud chats: the line below the last message that says what is happening between Send and the answer.
 * Only what the cloud reported counts; nothing changes with time alone.
 */
import type { Outgoing } from "./sentDraft";
import type { Transcript } from "./transcript";

/** The task's status, and while its workspace starts the step it is at. `late`: the cloud couldn't confirm the start yet and looks again by itself (`launch_uncertain`). */
export type Phase = { status: string; step?: string; late?: true };

export const phaseOf = ({ status, step }: { status?: unknown; step?: unknown }): Phase => ({
  status: typeof status === "string" ? status : "interrupted",
  ...(status === "provisioning" && typeof step === "string" ? { step } : {}),
});

const STARTING = "Starting the cloud workspace…";
/** Phantom's `step` while it starts a workspace. Others may come; they are not guessed. */
const STEPS: Record<string, string> = { sandbox: "Starting the sandbox…", repository: "Getting the repository…", agent: "Starting the agent…" };

/** Something of the agent, as opposed to the messages and notes around it. */
const OUTPUT = new Set(["assistant", "thought", "tool", "plan"]);

/** The turn at the end of the chat: when its message was sent, by the cloud's clock, and whether the agent has shown anything yet. */
export function lastTurn({ items }: Transcript): { since: number | null; output: boolean; first: boolean } {
  let since: number | null = null;
  let output = false;
  let i = items.length - 1;
  for (; i >= 0 && items[i].kind !== "turnEnd"; i--) {
    const it = items[i];
    // Steering comes later than the message that began the turn.
    if (it.kind === "user") since = it.ts;
    output ||= OUTPUT.has(it.kind);
  }
  return { since, output, first: i < 0 };
}

type Chat = { state: string; /** its history was read */ loaded: boolean; phase: Phase | null; transcript: Transcript; permissions: unknown[]; questions: unknown[]; cloudConnection: { connected: boolean } | null; /** web: what Root is writing */ draft: { text: string } | null };

/** What the chat is doing, or null when it waits for the user. `outgoing`: the message on its way, while the chat shows it. */
export function chatStatus(view: Chat, outgoing: Pick<Outgoing, "state"> | null): string | null {
  if (outgoing?.state === "sending") return "Sending…";
  if (outgoing?.state === "checking") return "No clear answer. Checking whether Suneiro Cloud has your message…";
  if (outgoing && outgoing.state !== "accepted") return null;
  if (view.cloudConnection?.connected === false || view.permissions.length || view.questions.length) return null;
  const { since, first, ...turn } = lastTurn(view.transcript);
  const output = turn.output || !!view.draft?.text.trim();
  // The last turn is over, and no other began: there is nothing to wait for, whatever the task or its workspace does.
  if (!outgoing && !first && since === null && !output) return null;
  // Its workspace runs already: being queued is only the way there.
  const queued = first ? "Waiting to start…" : "Sending…";
  if (view.state === "running") return output || !view.loaded || view.phase?.status === "cancelling" || view.phase?.status === "waiting_for_input" ? "Working…" : "Waiting for the model…";
  if (view.state !== "connecting") return outgoing ? queued : null;
  if (view.phase?.late) return "The start is taking longer than usual. Suneiro Cloud is checking it…";
  switch (view.phase?.status) {
    case "queued":
      return queued;
    case "ready":
      return "The agent is ready…";
    default:
      // Nothing is known of the way (a chat saved by an older app): a follow-up's workspace runs already.
      if (!view.phase && !first) return queued;
      return STEPS[view.phase?.step ?? ""] ?? `${STARTING} This usually takes about a minute.`;
  }
}

/** The same for the task list, where there is no room for the rest. */
export const shortStatus = (status: string) => (status.startsWith(STARTING) ? STARTING : status);

/** "12s", "1m 5s" */
export function elapsed(since: number, now: number): string {
  const s = Math.max(0, Math.floor((now - since) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}
