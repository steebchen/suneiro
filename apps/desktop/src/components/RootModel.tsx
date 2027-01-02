import { createPortal } from "react-dom";
import clsx from "clsx";
import { Check, ChevronDown, Loader2 } from "lucide-react";
import { actions, rootNeedsModel, useStore } from "../lib/store";
import type { RootModelChoice, RootModels } from "../lib/api";
import type { Item } from "../lib/transcript";
import { payerText } from "../lib/web/rootClaude";
import { useMenu } from "./useMenu";

// Web: the model of Suneiro Cloud's Root. The list and the names are the service's; the models of tasks and of the Mac have their own picker.

const focusComposer = () => document.querySelector<HTMLTextAreaElement>("textarea[data-composer]")?.focus();
const choose = ({ id, connect }: RootModelChoice) => {
  if (connect) return actions.openAiPlans();
  focusComposer();
  void actions.chooseRootModel(id);
};
/** Who pays, after the name of the model. */
const Payer = ({ model, className }: { model: RootModelChoice; className?: string }) => <span className={className}> · {payerText(model)}</span>;

/** Takes the room that is left in the row, and the text wraps in it: on a phone Send stays beside it. */
const PLACE = "min-w-0 grow-999 basis-40";

/** `source`: the Mac's view of Root in Suneiro Cloud, which isn't in the app's store. */
export function RootModelPicker({ source }: { source?: { state: (RootModels & { choosing?: string | null }) | null; choose: (model: RootModelChoice) => void; disabled: boolean } } = {}) {
  const stored = useStore((s) => s.rootModels);
  const state = source ? source.state : stored;
  const { open, close, triggerProps, menuProps } = useMenu("above");
  if (!state) return null;
  const { models, model, offered, choosing } = state;
  const current = choosing ?? model.id;
  const listed = models.find((m) => m.id === current);
  const known = listed?.name ?? model.name;
  // Nobody pays for a model that can't answer.
  const paid = listed && !listed.connect && (choosing || offered) ? listed : null;
  // Nor is one chosen that somebody else would pay by now.
  const isChosen = (m: RootModelChoice) => m.id === current && !!paid;
  const name = known ?? "Choose a model";
  // Nothing else to choose: a name, not a menu.
  if (models.length < (offered ? 2 : 1))
    return !known ? null : (
      <span title="Root's model" className={`${PLACE} flex flex-wrap px-1.5 py-1 text-xs whitespace-pre text-muted`}>
        <span data-root-model className="truncate">
          {name}
        </span>
        {paid && <Payer model={paid} />}
      </span>
    );
  return (
    <div className={PLACE}>
      <button
        type="button"
        {...triggerProps}
        aria-label={`Model: ${name}${paid ? ` · ${payerText(paid)}` : ""}`}
        aria-busy={!!choosing}
        disabled={source?.disabled}
        title="Choose Root's model"
        className="flex w-fit max-w-full min-w-0 items-center gap-1 rounded px-1.5 py-2 text-xs font-medium text-muted hover:bg-hover hover:text-fg md:py-1"
      >
        <span className="flex min-w-0 flex-wrap whitespace-pre">
          <span data-root-model className="truncate">
            {name}
          </span>
          {paid && <Payer model={paid} className="font-normal" />}
        </span>
        {choosing ? <Loader2 size={11} className="shrink-0 animate-spin" /> : <ChevronDown size={11} className="shrink-0 text-faint" />}
      </button>
      {open &&
        createPortal(
          <div
            {...menuProps}
            aria-label="Choose Root's model"
            className="fixed z-50 max-h-[min(60vh,420px)] w-84 max-w-[calc(100vw-16px)] overflow-y-auto rounded-md border border-border bg-elevated p-1 text-fg shadow-xl"
          >
            {models.map((m) => (
              <button
                key={m.id}
                type="button"
                {...(m.connect ? { role: "menuitem" } : { role: "menuitemradio", "aria-checked": isChosen(m) })}
                tabIndex={-1}
                onClick={() => {
                  close();
                  (source?.choose ?? choose)(m);
                }}
                className="flex w-full items-start gap-2 rounded px-2 py-2.5 text-left text-[13px] outline-none hover:bg-hover focus:bg-hover md:py-1.5"
              >
                <Check size={13} className={clsx("mt-0.5 shrink-0 text-accent", !isChosen(m) && "invisible")} />
                <span className="min-w-0 break-words">
                  {m.name}
                  <Payer model={m} className={m.connect ? "text-accent" : "text-muted"} />
                </span>
              </button>
            ))}
          </div>,
          document.body,
        )}
    </div>
  );
}

/** At the text box while Root's model is gone: which one, and the others to choose from. The user's text stays below it. */
export function RootModelGone() {
  const state = useStore((s) => s.rootModels);
  if (!state || !rootNeedsModel({ rootModels: state })) return null;
  const { models, model, choosing } = state;
  const listed = models.find((m) => m.id === model.id);
  // The model is there, but the user's connection to it isn't.
  const own = listed?.connect ? listed : null;
  return (
    <div role="status" data-model-gone className="mb-2 rounded-xl border border-warn/50 bg-elevated px-3.5 py-2.5 text-[13px]">
      <p>
        {own
          ? `${needsClaude(own.name)} Connect Claude again, or choose another model to go on.`
          : listed
            ? // Never offered to this chat again by itself: only the user says who pays.
              `Who pays for ${listed.name} has changed. Choose it again, or another model, to go on.`
            : `${gone(model.name)} Choose another model to go on.`}
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        {own && (
          <button type="button" onClick={actions.openAiPlans} className="rounded-md bg-accent px-3 py-2 text-xs font-medium text-accent-fg md:py-1.5">
            Connect Claude
          </button>
        )}
        {models.filter((m) => !own || !m.connect).map((m) => (
          <button
            key={m.id}
            type="button"
            disabled={!!choosing}
            onClick={() => choose(m)}
            className="flex flex-wrap items-center gap-x-1.5 rounded-md border border-border px-3 py-2 text-xs font-medium hover:border-accent/50 hover:bg-hover disabled:opacity-50 md:py-1.5"
          >
            {choosing === m.id && <Loader2 size={11} className="animate-spin" />}
            <span>
              {m.name}
              <Payer model={m} className="font-normal text-muted" />
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}

const gone = (name: string | null) => `${name ?? "This model"} is no longer offered in Suneiro Cloud.`;
const needsClaude = (name: string | null) => `${name ?? "This model"} needs your Claude connection.`;
/** For an event that doesn't say why (a service from before steebchen/phantom#129). A model that the list has only with the user's Claude was missing the connection, also when that is back. */
const isOwnClaude = (id: string, models: RootModels | null) => !!models?.models.some((m) => m.id === id && (m.connect || m.payer === "claude_plan" || m.payer === "anthropic_key"));

/** What a line in the chat says about Root's model. */
export function rootModelText({ change, id, name, later, needsClaude: said }: Extract<Item, { kind: "rootModel" }>, models: RootModels | null) {
  if (change === "gone") return (said ?? isOwnClaude(id, models)) ? needsClaude(name) : gone(name);
  return `${name ? `Model changed to ${name}.` : "Model changed."}${later ? " It applies from your next message." : ""}`;
}

export function RootModelLine({ item }: { item: Extract<Item, { kind: "rootModel" }> }) {
  return <RootLine>{useStore((s) => rootModelText(item, s.rootModels))}</RootLine>;
}

/** The line for a change of "Always allow" for Root's messages to tasks. */
export function alwaysAllowText({ on, by }: { on: boolean; by: "user" | "root" }) {
  if (on) return "Always allow is on: Root sends messages to your tasks without asking. Starting, stopping and deleting still ask.";
  return by === "root" ? "Always allow is off, as you asked: Root asks again before sending a message." : "Always allow is off: Root asks again before sending a message.";
}

/** What happened to Root's chat, between its messages. */
export function RootLine({ children }: { children: string }) {
  return (
    <p data-root-line className="py-2 text-center text-xs text-muted">
      {children}
    </p>
  );
}

/** An answer of Root that failed: the service's own sentence. The next message is a new try. */
export function RootFailure({ text }: { text: string }) {
  return (
    <div role="alert" className="selectable my-2 rounded-md bg-del-bg px-3 py-2 text-[13px] whitespace-pre-wrap text-del-fg">
      {text}
    </div>
  );
}
