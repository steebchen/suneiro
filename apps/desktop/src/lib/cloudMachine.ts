/** Cloud: the machine a task runs on. Which ones there are, and what they have, is only the cloud's to say. */
export type MachineSize = { id: string; cpus: number; memoryGb: number; goodFor?: string };
/** `selected`: what a new task gets without a choice of its own; null when the cloud names none of these. */
export type MachineSizes = { selected: string | null; options: MachineSize[] };

const whole = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

function readOption(entry: any): MachineSize | null {
  const { id, cpus, memoryGb, goodFor } = entry ?? {};
  if (typeof id !== "string" || !id.trim() || !whole(cpus) || !whole(memoryGb)) return null;
  return { id, cpus, memoryGb, ...(typeof goodFor === "string" && goodFor.trim() ? { goodFor: goodFor.trim() } : {}) };
}

/** `machineSizes` of the capabilities, or of the answer to a new default. Null: there is nothing to choose, so the app shows, asks and sends nothing. */
export function machineSizes(answer: unknown): MachineSizes | null {
  const { selected, options } = (answer as { machineSizes?: any } | null | undefined)?.machineSizes ?? {};
  if (!Array.isArray(options)) return null;
  const known = new Map<string, MachineSize>();
  for (const entry of options) {
    const option = readOption(entry);
    if (option && !known.has(option.id)) known.set(option.id, option);
  }
  if (known.size < 2) return null;
  return { selected: known.has(selected) ? selected : null, options: [...known.values()] };
}

export const machineById = (sizes: Pick<MachineSizes, "options"> | null, id: string | null | undefined) => sizes?.options.find((o) => o.id === id) ?? null;

const cpus = (n: number) => `${n} ${n === 1 ? "CPU" : "CPUs"}`;
export const machineShort = (m: MachineSize) => `${cpus(m.cpus)} · ${m.memoryGb} GB`;
export const machineLong = (m: MachineSize) => `${machineShort(m)} memory`;
export const machineSpoken = (m: MachineSize) => `Machine: ${cpus(m.cpus)}, ${m.memoryGb} GB memory`;

export const MACHINE_SIZE = "Machine size";
export const FOR_NEW_TASKS = "For new cloud tasks. A task keeps the machine it started with.";
export const CHOOSE_MACHINE = "Choose the machine for this task";
export const YOUR_DEFAULT = "Your default";
export const KEEPS_MACHINE = "A task keeps its machine. Start a new task to use another one.";
/** The same where there is no other one to start on. */
export const KEEPS_ONLY_MACHINE = "A task keeps its machine.";
export const NOT_SAVED = "Couldn't save the machine size. Your old one still applies.";
export const NOT_AVAILABLE = "This machine isn't available right now. Your default hasn't changed.";
export const MACHINE_GONE = "This machine is no longer offered. Your default is used.";
/** The first message of a task was refused for its machine, which is still on the list. */
export const MACHINE_REFUSED = "This machine isn't available right now. Choose another one, or try again later.";

/** The cloud's code, and the app's own for a message that didn't go out: by the web transport, or the desktop core (`cloud/machine.rs`), which passes the cloud's on in its text (`cloud/http.rs`). */
export const MACHINE_UNAVAILABLE = "machine_size_unavailable";
/** Every code that starts with `machine_size_`: the cloud can have more than one reason, and none of them is shown. */
export function isMachineRefusal(error: unknown): boolean {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return (typeof code === "string" && code.startsWith("machine_size_")) || /\(machine_size_[a-z0-9_]+[,)]/.test(String(message ?? error));
}
