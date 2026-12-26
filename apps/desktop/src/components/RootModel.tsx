import { createPortal } from "react-dom";
import clsx from "clsx";
import { Check, ChevronDown, Loader2 } from "lucide-react";
import { actions, rootNeedsModel, useStore } from "../lib/store";
import type { Item } from "../lib/transcript";
import { useMenu } from "./useMenu";

// Web: the model of Suneiro Cloud's Root. The list and the names are the service's; the models of tasks and of the Mac have their own picker.

const focusComposer = () => document.querySelector<HTMLTextAreaElement>("textarea[data-composer]")?.focus();
const choose = (id: string) => {
  focusComposer();
  void actions.chooseRootModel(id);
};

export function RootModelPicker() {
  const state = useStore((s) => s.rootModels);
  const { open, close, triggerProps, menuProps } = useMenu("above");
  if (!state) return null;
  const { models, model, offered, choosing } = state;
  const current = choosing ?? model.id;
  const known = models.find((m) => m.id === current)?.name ?? model.name;
  const name = known ?? "Choose a model";
  // Nothing else to choose: a name, not a menu.
  if (models.length < (offered ? 2 : 1))
    return !known ? null : (
      <span data-root-model title="Root's model" className="min-w-0 truncate px-1.5 py-1 text-xs text-muted">
        {name}
      </span>
    );
  return (
    <div className="min-w-0">
      <button
        type="button"
        {...triggerProps}
        aria-label={`Model: ${name}`}
        aria-busy={!!choosing}
        title="Choose Root's model"
        className="flex max-w-full min-w-0 items-center gap-1 rounded px-1.5 py-2 text-xs font-medium text-muted hover:bg-hover hover:text-fg md:py-1"
      >
        <span data-root-model className="truncate">
          {name}
        </span>
        {choosing ? <Loader2 size={11} className="shrink-0 animate-spin" /> : <ChevronDown size={11} className="shrink-0 text-faint" />}
      </button>
      {open &&
        createPortal(
          <div
            {...menuProps}
            aria-label="Choose Root's model"
            className="fixed z-50 max-h-[min(60vh,420px)] w-64 max-w-[calc(100vw-16px)] overflow-y-auto rounded-md border border-border bg-elevated p-1 text-fg shadow-xl"
          >
            {models.map((m) => (
              <button
                key={m.id}
                type="button"
                role="menuitemradio"
                aria-checked={m.id === current}
                tabIndex={-1}
                onClick={() => {
                  close();
                  choose(m.id);
                }}
                className="flex w-full items-start gap-2 rounded px-2 py-2.5 text-left text-[13px] outline-none hover:bg-hover focus:bg-hover md:py-1.5"
              >
                <Check size={13} className={clsx("mt-0.5 shrink-0 text-accent", m.id !== current && "invisible")} />
                <span className="min-w-0 break-words">{m.name}</span>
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
  return (
    <div role="status" data-model-gone className="mb-2 rounded-xl border border-warn/50 bg-elevated px-3.5 py-2.5 text-[13px]">
      <p>
        {gone(model.name)} Choose another model to go on.
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        {models.map((m) => (
          <button
            key={m.id}
            type="button"
            disabled={!!choosing}
            onClick={() => choose(m.id)}
            className="flex items-center gap-1.5 rounded-md border border-border px-3 py-2 text-xs font-medium hover:border-accent/50 hover:bg-hover disabled:opacity-50 md:py-1.5"
          >
            {choosing === m.id && <Loader2 size={11} className="animate-spin" />}
            {m.name}
          </button>
        ))}
      </div>
    </div>
  );
}

const gone = (name: string | null) => `${name ?? "This model"} is no longer offered in Suneiro Cloud.`;

/** What a line in the chat says about Root's model. */
export function rootModelText({ change, name, later }: Extract<Item, { kind: "rootModel" }>) {
  if (change === "gone") return gone(name);
  return `${name ? `Model changed to ${name}.` : "Model changed."}${later ? " It applies from your next message." : ""}`;
}

export function RootModelLine({ item }: { item: Extract<Item, { kind: "rootModel" }> }) {
  return (
    <RootLine>{rootModelText(item)}</RootLine>
  );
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
