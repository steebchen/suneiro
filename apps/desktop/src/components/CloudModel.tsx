import { useEffect, useLayoutEffect } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { Check, ChevronDown, Loader2 } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import type { ConfigOption } from "../lib/api";
import { CHOOSE_MODEL, KEEPS_MODEL, modelGoneText, modelUnchangedText, noPlanText, offeredModels, PAYER_TEXT, payerAfter, PROGRAMS_STOP, switchNotice } from "../lib/cloudModel";
import { AGENT_NAMES, AgentIcon, effortOption, flatOptions, modelOption } from "../lib/models";
import { IS_WEB } from "../lib/platform";
import { actions, cloudModel, taskStarted, useStore } from "../lib/store";
import { canPlan } from "../lib/web/agentMode";
import { useMenu } from "./useMenu";

// Cloud: the model of a task, if there is more than one. Another one answers from the next message on.

type Chat = { sessionId: string; workspaceId: string };
const useModel = ({ sessionId, workspaceId }: Chat) => useStore(useShallow((s) => cloudModel(s, workspaceId, sessionId)));

export function CloudModelPicker({ sessionId, workspaceId, agentId, config }: Chat & { agentId: string; config: ConfigOption[] }) {
  const catalogs = useStore((s) => s.cloudCatalogs);
  const { family, name, model, kept, fixed, gone } = useModel({ sessionId, workspaceId });
  const live = String(modelOption(config)?.currentValue ?? "");
  // The task's own controls are those of the model that it has now, not of one that waits for the next message.
  const effort = model === live && catalogs[agentId]?.models.some((choice) => choice.value === live) ? effortOption(config) : null;
  const models = offeredModels(catalogs);
  const label = name ?? AGENT_NAMES[family] ?? family;
  const choice = !fixed && models.length > 0 && (models.length > 1 || gone || !name);

  useEffect(() => {
    void actions.loadCloudCatalogs();
    void actions.reconnectCloud(sessionId);
  }, [sessionId, agentId]);

  return (
    <div className="flex max-w-full min-w-0 items-center gap-1.5 text-xs">
      <AgentIcon agent={family} size={12} />
      {choice ? (
        <ModelMenu key={sessionId} sessionId={sessionId} workspaceId={workspaceId} label={label} />
      ) : (
        <span data-cloud-model title={kept ? KEEPS_MODEL : undefined} className="min-w-0 truncate py-1 text-muted">
          {fixed || models.length ? label : "Cloud models unavailable"}
        </span>
      )}
      {effort && (
        <select
          aria-label="Cloud reasoning effort"
          value={String(effort.currentValue)}
          onChange={(event) => void actions.setConfig(sessionId, effort.id, event.target.value)}
          className="rounded bg-transparent py-1 text-muted"
        >
          {flatOptions(effort).map((choice) => <option key={choice.value} value={choice.value}>{choice.name}</option>)}
        </select>
      )}
    </div>
  );
}

function ModelMenu({ sessionId, workspaceId, label }: Chat & { label: string }) {
  const catalogs = useStore((s) => s.cloudCatalogs);
  const current = useModel({ sessionId, workspaceId });
  const { open, close, triggerProps, menuProps } = useMenu("above");
  const present = useStore((s) => s.views[sessionId]?.cloudTask?.payer);
  const running = useStore((s) => s.views[sessionId]?.cloudTask?.switching?.from) ?? current.family;
  const plan = useStore((s) => !!s.views[sessionId]?.plan || !!s.views[sessionId]?.cloudTask?.switching?.planOff);
  const groups = Object.entries(catalogs).filter(([, { models }]) => models.length > 0);

  const choose = (family: string, model: string) => {
    close();
    if (family === current.family && model === current.model) return;
    void actions.configureCloudSession(sessionId, family, model, null);
  };
  // With nothing left to choose the button goes, and the text box gets its focus.
  useLayoutEffect(() => {
    const button = triggerProps.ref.current;
    return () => {
      if (button && document.activeElement === button) document.querySelector<HTMLTextAreaElement>("textarea[data-composer]")?.focus();
    };
  }, []);

  return (
    <div className="min-w-0">
      <button
        type="button"
        {...triggerProps}
        // Not `disabled`: it would lose the focus that just came back to it.
        onClick={current.saving ? undefined : triggerProps.onClick}
        aria-disabled={current.saving || undefined}
        aria-busy={current.saving}
        aria-label={`Model: ${label}`}
        title={CHOOSE_MODEL}
        className="flex max-w-full min-w-0 items-center gap-1 rounded px-1.5 py-2 font-medium text-muted hover:bg-hover hover:text-fg md:py-1"
      >
        <span data-cloud-model className="truncate">
          {label}
        </span>
        {current.saving ? <Loader2 size={11} className="shrink-0 animate-spin" /> : <ChevronDown size={11} className="shrink-0 text-faint" />}
      </button>
      {open &&
        createPortal(
          <div
            {...menuProps}
            aria-label={CHOOSE_MODEL}
            className="fixed z-50 max-h-[min(60vh,420px)] w-64 max-w-[calc(100vw-16px)] overflow-y-auto rounded-md border border-border bg-elevated p-1 text-fg shadow-xl"
          >
            {groups.map(([family, { models, payers = [] }]) => {
              // Said before the choice, as a message can go out with it at once: that Plan goes off, and who pays if it would be somebody else.
              const planOff = plan && !canPlan(family);
              const payer = present && payerAfter(payers, present, family === running);
              const pays = payer && payer !== present ? PAYER_TEXT[payer] : null;
              const rows = models.map((m) => {
                const chosen = family === current.family && m.value === current.model;
                return (
                  <button
                    key={m.value}
                    type="button"
                    role="menuitemradio"
                    aria-checked={chosen}
                    tabIndex={-1}
                    onClick={() => choose(family, m.value)}
                    className="flex min-h-10 w-full items-start gap-2 rounded px-2 py-2.5 text-left text-[13px] outline-none hover:bg-hover focus:bg-hover md:min-h-0 md:py-1.5"
                  >
                    <Check size={13} className={clsx("mt-0.5 shrink-0 text-accent", !chosen && "invisible")} />
                    <span className="min-w-0 wrap-anywhere">
                      {m.name}
                      {planOff && <span className="text-muted"> · Plan goes off</span>}
                      {pays && <span className="text-muted"> · {pays}</span>}
                    </span>
                  </button>
                );
              });
              const agent = AGENT_NAMES[family] ?? family;
              return groups.length < 2 ? (
                rows
              ) : (
                <div key={family} role="group" aria-label={agent}>
                  <div data-heading aria-hidden="true" className="flex items-center gap-1.5 px-2 pt-2 pb-1 text-[11px] font-medium text-muted">
                    <AgentIcon agent={family} size={11} /> {agent}
                  </div>
                  {rows}
                </div>
              );
            })}
          </div>,
          document.body,
        )}
    </div>
  );
}

/** At the text box, from the choice of another model until the message that begins with it: what that changes. */
export function CloudSwitchNotice({ sessionId, workspaceId }: Chat) {
  const { family, name, kept } = useModel({ sessionId, workspaceId });
  const switching = useStore((s) => s.views[sessionId]?.cloudTask?.switching);
  // A new task, whose Plan goes with the choice of its agent.
  const unplanned = useStore((s) => !!s.views[sessionId]?.plan && !taskStarted(s.views[sessionId]) && !canPlan(family));
  const lines = switching && !kept ? switchNotice(name, family, switching) : unplanned ? [noPlanText(family)] : [];
  return <SwitchLines lines={lines} />;
}

/** In a chat on this Mac, from the choice of another agent until the next message. */
export function LocalSwitchNotice({ sessionId }: { sessionId: string }) {
  const switched = useStore((s) => {
    const last = s.views[sessionId]?.transcript.items.at(-1);
    return last?.kind === "model" && last.from.agent !== last.to.agent;
  });
  return <SwitchLines lines={switched ? [PROGRAMS_STOP] : []} />;
}

function SwitchLines({ lines }: { lines: string[] }) {
  if (!lines.length) return null;
  return (
    <div role="status" data-switch-notice className="mb-2 space-y-1 rounded-xl border border-border bg-elevated px-3.5 py-2.5 text-[13px] text-muted wrap-anywhere">
      {lines.map((line) => <p key={line}>{line}</p>)}
    </div>
  );
}

/** At the text box, whose text stays: the task's model is gone, or a message wasn't sent because its model couldn't be stored. */
export function CloudModelNotice({ sessionId, workspaceId }: Chat) {
  const { name, kept, gone } = useModel({ sessionId, workspaceId });
  const failed = useStore((s) => s.modelChoices[sessionId]?.state === "failed");
  // On the web every look at the page reads what the cloud offers (`chatSync`). Here it could stay gone for good.
  useEffect(() => {
    if (!gone || IS_WEB) return;
    const read = () => void actions.loadCloudCatalogs();
    window.addEventListener("focus", read);
    return () => window.removeEventListener("focus", read);
  }, [gone]);
  if (!gone && !failed) return null;
  return (
    <p role="status" data-model-notice className="mb-2 rounded-xl border border-warn/50 bg-elevated px-3.5 py-2.5 text-[13px] wrap-anywhere">
      {gone ? modelGoneText(name, kept) : modelUnchangedText(name)}
    </p>
  );
}
