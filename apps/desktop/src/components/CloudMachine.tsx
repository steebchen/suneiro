import { useEffect, useId, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { Check, ChevronDown, Cpu, Loader2 } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { CHOOSE_MACHINE, FOR_NEW_TASKS, KEEPS_MACHINE, KEEPS_ONLY_MACHINE, MACHINE_GONE, MACHINE_SIZE, machineById, machineLong, machineShort, machineSpoken, NOT_AVAILABLE, NOT_SAVED, YOUR_DEFAULT } from "../lib/cloudMachine";
import { dropGoneMachine, forgetSaveProblem, pickMachine, saveMachineSize, useMachines } from "../lib/machineStore";
import { IS_WEB } from "../lib/platform";
import { actions, problemText, startFixed, taskStarted, toast, useStore } from "../lib/store";
import { useMenu } from "./useMenu";

// Cloud: the machine of a task. Without a choice of machines in the cloud's answer nothing of this is there.

const failed = (e: unknown) => toast(problemText(e));

/** The account can have got or lost the choice meanwhile. On the web every look at the page reads what the cloud offers (`chatSync`), and in the settings `ConnectRepository` does. */
function useFreshMachines(active: boolean) {
  useEffect(() => {
    if (!active || IS_WEB) return;
    const read = () => void actions.loadCloudCatalogs();
    window.addEventListener("focus", read);
    return () => window.removeEventListener("focus", read);
  }, [active]);
}

/** Settings: the machine that new cloud tasks get. */
export function MachineSizeSetting() {
  const { sizes, save } = useMachines();
  const id = useId();
  const group = useRef<HTMLDivElement>(null);
  useEffect(() => () => void forgetSaveProblem(), []);
  const saving = save?.state === "saving";
  // The choice can end with the refusal of a new default. The user still learns what came of it.
  if (!sizes && (!save || saving)) return null;
  const { options, selected } = sizes ?? { options: [], selected: null };
  const onKeyDown = (e: React.KeyboardEvent) => {
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
    if (!step || e.metaKey || e.ctrlKey || e.altKey) return;
    e.preventDefault();
    if (saving) return;
    const radios = [...group.current!.querySelectorAll<HTMLElement>("[role=radio]")];
    const next = (radios.indexOf(e.target as HTMLElement) + step + options.length) % options.length;
    radios[next].focus();
    void saveMachineSize(options[next].id);
  };
  return (
    <section aria-labelledby={`${id}h`} data-machine-size className="space-y-2 border-t border-border pt-3 text-xs">
      <h3 id={`${id}h`} className="text-[13px] font-medium">{MACHINE_SIZE}</h3>
      {sizes && <div ref={group} role="radiogroup" aria-labelledby={`${id}h`} aria-describedby={`${id}d`} aria-busy={saving} onKeyDown={onKeyDown} className="grid gap-2 md:grid-cols-[repeat(auto-fit,minmax(180px,1fr))]">
        {options.map((o, i) => {
          const chosen = o.id === selected;
          return (
            <button
              key={o.id}
              type="button"
              role="radio"
              aria-checked={chosen}
              // Not `disabled`: it would lose the keyboard's focus.
              aria-disabled={saving || undefined}
              aria-label={machineSpoken(o)}
              aria-describedby={o.goodFor ? `${id}g${i}` : undefined}
              tabIndex={chosen || (!selected && i === 0) ? 0 : -1}
              onClick={() => void (saving || saveMachineSize(o.id))}
              className={clsx(
                "flex min-h-10 min-w-0 items-start gap-2 rounded-lg border px-3 py-2 text-left aria-disabled:opacity-50",
                chosen ? "border-accent bg-hover" : "border-border hover:bg-hover/60",
              )}
            >
              {saving && save.size === o.id ? <Loader2 size={14} className="mt-0.5 shrink-0 animate-spin text-muted" /> : <Cpu size={14} className={clsx("mt-0.5 shrink-0", chosen ? "text-accent" : "text-muted")} />}
              <span className="min-w-0 wrap-anywhere">
                <span className="block font-medium text-fg">{machineLong(o)}</span>
                {o.goodFor && <span id={`${id}g${i}`} className="block text-muted">{o.goodFor}</span>}
              </span>
            </button>
          );
        })}
      </div>}
      {sizes && <p id={`${id}d`} className="text-muted">{FOR_NEW_TASKS}</p>}
      <div role="status">
        {save && !saving && (
          <p className="flex flex-wrap items-center gap-2 text-warn">
            <span className="min-w-0 wrap-anywhere">{save.state === "refused" ? NOT_AVAILABLE : NOT_SAVED}</span>
            {save.state === "failed" && machineById(sizes, save.size) && (
              <button type="button" onClick={() => void saveMachineSize(save.size)} className="rounded-md border border-border px-3 py-1.5 text-fg hover:bg-hover max-md:min-h-10">
                Try again
              </button>
            )}
          </p>
        )}
      </div>
    </section>
  );
}

function useMachine(sessionId: string) {
  const sizes = useMachines((m) => m.sizes);
  const read = useMachines((m) => m.read);
  const known = useMachines((m) => m.known);
  const pick = useMachines((m) => m.picks[sessionId]);
  const dropped = useMachines((m) => !!m.dropped[sessionId]);
  const { started, fixed, runsOn } = useStore(
    useShallow((s) => {
      const view = s.views[sessionId];
      return { started: !!view?.cloudTask || taskStarted(view), fixed: startFixed(view), runsOn: view?.loaded ? view.cloudTask?.machineSize : undefined };
    }),
  );
  const loaded = useStore((s) => !!s.views[sessionId]?.loaded);
  // A started task has the machine that the cloud says, whatever was picked. While its chat is read nobody knows whether it has started.
  const machine = started ? machineById({ options: known }, runsOn) : machineById(sizes, loaded ? (pick ?? sizes?.selected) : null);
  return { sizes, machine, started, fixed: fixed || started, gone: read && !!pick && !machineById(sizes, pick), dropped };
}

/** Beside the model: what the task starts on, or runs on. */
export function CloudMachinePicker({ sessionId }: { sessionId: string }) {
  const { sizes, machine, started, fixed, gone } = useMachine(sessionId);
  useEffect(() => {
    if (gone && !fixed) dropGoneMachine(sessionId).catch(failed);
  }, [sessionId, gone, fixed]);
  useFreshMachines(!fixed);
  if (!fixed) return sizes ? <MachineMenu key={sessionId} sessionId={sessionId} /> : null;
  if (!machine) return null;
  return (
    <span data-cloud-machine title={!started ? undefined : sizes ? KEEPS_MACHINE : KEEPS_ONLY_MACHINE} className="min-w-0 truncate px-1.5 py-1 text-xs text-muted">
      <span aria-hidden="true">{machineShort(machine)}</span>
      <span className="sr-only">{machineSpoken(machine)}</span>
    </span>
  );
}

function MachineMenu({ sessionId }: { sessionId: string }) {
  const { sizes, machine } = useMachine(sessionId);
  const { open, close, triggerProps, menuProps } = useMenu("above");
  const id = useId();
  // Once the message is on its way the button goes, and the text box gets its focus.
  useLayoutEffect(() => {
    const button = triggerProps.ref.current;
    return () => {
      if (button && document.activeElement === button) document.querySelector<HTMLTextAreaElement>("textarea[data-composer]")?.focus();
    };
  }, []);

  return (
    <div className="min-w-0 text-xs">
      <button
        type="button"
        {...triggerProps}
        aria-label={machine ? machineSpoken(machine) : CHOOSE_MACHINE}
        title={CHOOSE_MACHINE}
        className="flex min-h-10 max-w-full min-w-0 items-center gap-1 rounded px-1.5 py-2 font-medium text-muted hover:bg-hover hover:text-fg md:min-h-0 md:py-1"
      >
        <span data-cloud-machine className="truncate">{machine ? machineShort(machine) : "Machine"}</span>
        <ChevronDown size={11} className="shrink-0 text-faint" />
      </button>
      {open &&
        createPortal(
          <div {...menuProps} aria-label={CHOOSE_MACHINE} className="fixed z-50 max-h-[min(60vh,420px)] w-72 max-w-[calc(100vw-16px)] overflow-y-auto rounded-md border border-border bg-elevated p-1 text-fg shadow-xl">
            {sizes?.options.map((o, i) => {
              const chosen = o.id === machine?.id;
              return (
                <button
                  key={o.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={chosen}
                  aria-label={machineSpoken(o)}
                  aria-describedby={`${id}o${i}`}
                  tabIndex={-1}
                  onClick={() => {
                    close();
                    if (!chosen) pickMachine(sessionId, o.id).catch(failed);
                  }}
                  className="flex min-h-10 w-full items-start gap-2 rounded px-2 py-2 text-left text-[13px] outline-none hover:bg-hover focus:bg-hover"
                >
                  <Check size={13} className={clsx("mt-0.5 shrink-0 text-accent", !chosen && "invisible")} />
                  <span className="min-w-0 wrap-anywhere">
                    <span className="block">{machineLong(o)}</span>
                    <span id={`${id}o${i}`} className="block text-xs text-muted">
                      {o.id === sizes.selected && <span data-default className="block font-medium">{YOUR_DEFAULT}</span>}
                      {o.goodFor}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>,
          document.body,
        )}
    </div>
  );
}

/** At the text box, whose text stays: the picked machine is gone. */
export function CloudMachineNotice({ sessionId }: { sessionId: string }) {
  const { dropped, fixed } = useMachine(sessionId);
  if (!dropped || fixed) return null;
  return (
    <p role="status" data-machine-notice className="mb-2 rounded-xl border border-warn/50 bg-elevated px-3.5 py-2.5 text-[13px] wrap-anywhere">
      {MACHINE_GONE}
    </p>
  );
}
