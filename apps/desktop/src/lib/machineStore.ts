import { create } from "zustand";
import { api, type CoreEvent } from "./api";
import { isMachineRefusal, machineById, type MachineSizes, machineSizes } from "./cloudMachine";
import { onForgetChat } from "./forgetChat";
import { usePlanStore } from "./plans";

type Machines = {
  /** What Suneiro Cloud offers; null where there is nothing to choose. */
  sizes: MachineSizes | null;
  /** A new default on its way, or why it was not saved: `refused` when the cloud doesn't give this machine right now. */
  save: { size: string; state: "saving" | "failed" | "refused" } | null;
  /** The machine picked for a chat that hasn't started, as the transport or the core has it. */
  picks: Record<string, string>;
  /** Chats whose pick was taken back, because the cloud doesn't offer that machine any more. */
  dropped: Record<string, true>;
};

export const useMachines = create<Machines>(() => ({ sizes: null, save: null, picks: {}, dropped: {} }));
const { getState: get, setState: set } = useMachines;

const without = <T>(record: Record<string, T>, key: string) => Object.fromEntries(Object.entries(record).filter(([k]) => k !== key));

// ---- What the cloud says ----

/** Goes up when a new default is asked for and when that is answered: capabilities asked for before that are older than the answer. */
let writes = 0;
export const machinesAsOf = () => writes;

function offer(sizes: MachineSizes | null) {
  if (JSON.stringify(sizes) !== JSON.stringify(get().sizes)) set({ sizes });
}

/** Wherever capabilities are read. `asOf`: `machinesAsOf` when they were asked for. */
export function takeMachines(capabilities: unknown, asOf: number) {
  if (asOf === writes) offer(machineSizes(capabilities));
}

/** Signed out, or another account. The picks stay, as the chats they belong to do. */
export function forgetMachines() {
  writes++;
  set({ sizes: null, save: null });
}

// ---- The default for new tasks ----

/** What is shown afterwards is the cloud's answer, never the choice itself. */
export async function saveMachineSize(size: string) {
  const { sizes, save } = get();
  if (!sizes || save?.state === "saving") return;
  if (size === sizes.selected) return set({ save: null });
  const { epoch } = usePlanStore.getState();
  // Signed out, or another account's by now.
  const over = () => usePlanStore.getState().epoch !== epoch;
  writes++;
  set({ save: { size, state: "saving" } });
  let error: unknown;
  const answer = await api.cloudSetMachineSize(size).catch((e) => void (error = e));
  if (over()) return;
  writes++;
  if (Array.isArray((answer as { machineSizes?: { options?: unknown } } | null | undefined)?.machineSizes?.options)) {
    set({ save: null });
    return offer(machineSizes(answer));
  }
  set({ save: { size, state: isMachineRefusal(error) ? "refused" : "failed" } });
  const asOf = writes;
  const capabilities = await api.cloudCapabilities(true).catch(() => null);
  if (!capabilities || over() || asOf !== writes) return;
  offer(machineSizes(capabilities));
  // Only the answer was lost: it is the default now.
  if (get().sizes?.selected === size) set({ save: null });
}

export const forgetSaveProblem = () => get().save?.state !== "saving" && set({ save: null });

// ---- The machine for one task ----

const storing = new Map<string, Promise<void>>();
/** A pick on its way: the message waits for it, and doesn't go out if it wasn't stored. */
export const machineStored = (sessionId: string) => storing.get(sessionId);

async function store(sessionId: string, size: string | null) {
  const stored = api.cloudPickMachine(sessionId, size);
  storing.set(sessionId, stored);
  try {
    await stored;
  } finally {
    if (storing.get(sessionId) === stored) storing.delete(sessionId);
  }
}

/** For this chat only. The account's default is no pick: then the cloud decides, by what the default is when the task starts. */
export async function pickMachine(sessionId: string, size: string) {
  set({ dropped: without(get().dropped, sessionId) });
  await store(sessionId, size === get().sizes?.selected ? null : size);
}

/** The picked machine is gone from the list: the chat has the default again, and says so. False: it is still offered. */
export async function dropGoneMachine(sessionId: string): Promise<boolean> {
  const { sizes, picks } = get();
  if (!sizes || !picks[sessionId] || machineById(sizes, picks[sessionId])) return false;
  await store(sessionId, null);
  set({ dropped: { ...get().dropped, [sessionId]: true } });
  return true;
}

export function handleMachineEvents(events: CoreEvent[]) {
  for (const e of events) if (e.type === "cloudMachine") set({ picks: e.size ? { ...get().picks, [e.sessionId]: e.size } : without(get().picks, e.sessionId) });
}

onForgetChat(({ sessionIds }) => {
  for (const id of sessionIds) set({ picks: without(get().picks, id), dropped: without(get().dropped, id) });
});
