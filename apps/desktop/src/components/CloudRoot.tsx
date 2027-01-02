import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { ArrowUp, Cloud, ExternalLink, Loader2, Network, RotateCw, ShieldQuestion, TriangleAlert } from "lucide-react";
import { checkCloudRoot, chooseCloudRootModel, closeCloudRoot, cloudRootAccount, cloudRootBlocked, cloudRootCanReview, cloudRootCanSend, cloudRootModels, cloudRootTooLong, dismissCloudRoot, hasCloudRoot, openCloudRoot, readCloudRoot, seenCloudRoot, sendCloudRoot, useCloudRoot } from "../lib/cloudRoot";
import type { RootModels } from "../lib/api";
import { platform } from "../lib/platform";
import { REMOVED, REMOVED_STEP, type RootNote, rootStep, wakeNotes } from "../lib/root";
import { actions, useStore } from "../lib/store";
import type { Item } from "../lib/transcript";
import { Markdown } from "./Markdown";
import { NoTaskLinks, NoteCards, NoteRow, RootStepRow, SchedulePausedRow } from "./RootChat";
import { ROOT_SUMMARY, rootMemoryText } from "./RootMemory";
import { alwaysAllowText, RootFailure, RootLine, RootModelPicker, rootModelText } from "./RootModel";

// Mac: Root in Suneiro Cloud. Another chat than Root of this Mac (RootChat.tsx), with a store of its own (lib/cloudRoot.ts).

/** Root's tile with a cloud: never taken for the filled one of Root on this Mac. */
function CloudRootMark({ size = 20 }: { size?: number }) {
  return (
    <span aria-hidden className="relative inline-flex shrink-0 items-center justify-center rounded-md border border-accent/60 text-accent" style={{ width: size, height: size }}>
      <Network size={Math.round(size * 0.55)} />
      <Cloud size={Math.round(size * 0.5)} fill="currentColor" className="absolute -right-1 -bottom-1 rounded-full bg-panel" />
    </span>
  );
}

/** Below Root of this Mac, for an account that has Root in the cloud. */
export function CloudRootButton() {
  const there = useStore(hasCloudRoot);
  const active = useStore((s) => s.page === "cloudRoot");
  if (!there) return null;
  return (
    <button
      data-navigates
      onClick={actions.openCloudRoot}
      aria-current={active ? "page" : undefined}
      title="Root · Cloud: the chat of your Suneiro Cloud account"
      className={clsx("mb-1.5 flex w-full items-center gap-2.5 rounded-lg border px-2 py-2 text-left", active ? "border-accent/50 bg-accent/15" : "border-border hover:bg-hover")}
    >
      <CloudRootMark size={26} />
      <span className="min-w-0 flex-1">
        <span className="block font-medium text-fg">Root · Cloud</span>
        <span className="block truncate text-[11px] text-muted">Your Cloud tasks, the same on the web</span>
      </span>
    </button>
  );
}

const button = "flex shrink-0 items-center gap-1 rounded-md border border-border px-2.5 py-1.5 text-xs font-medium hover:bg-hover disabled:opacity-50";

export function CloudRootView() {
  const account = useStore(cloudRootAccount);
  const s = useCloudRoot();
  useEffect(() => {
    void openCloudRoot();
    const focus = () => !useCloudRoot.getState().stale && void readCloudRoot();
    window.addEventListener("focus", focus);
    return () => {
      window.removeEventListener("focus", focus);
      closeCloudRoot();
    };
  }, [account]);
  // The app has another account already, and its own chat isn't here yet.
  if (!account || s.account !== account) return null;
  return (
    <NoTaskLinks.Provider value>
      <section aria-label="Root · Cloud" data-cloud-root className="flex min-h-0 flex-1 flex-col">
        <header className="flex h-13 shrink-0 items-center gap-2.5 border-b border-border px-3" data-tauri-drag-region>
          <CloudRootMark />
          <h1 className="shrink-0 font-medium" data-tauri-drag-region>Root · Cloud</h1>
          <span className="min-w-0 flex-1 truncate text-xs text-muted" data-tauri-drag-region>Stored in Suneiro Cloud. Apart from Root on this Mac, and can't see its chats.</span>
          <button type="button" onClick={() => void openCloudRoot()} disabled={s.phase === "opening"} aria-label="Read the chat again" title="Read the chat again" className="rounded-md p-1.5 text-muted hover:bg-hover hover:text-fg disabled:opacity-50">
            <RotateCw size={14} className={clsx(s.phase === "opening" && "animate-spin")} />
          </button>
        </header>
        {s.phase === "ready" ? <Conversation /> : <Empty />}
      </section>
    </NoTaskLinks.Provider>
  );
}

/** The user's click. Where the app has read that there is no Root, it reads that again first. */
async function openAgain() {
  if (!hasCloudRoot(useStore.getState())) await actions.loadCloudCatalogs();
  await openCloudRoot();
}

/** No chat to show: why, and how to go on. */
function Empty() {
  const { phase, problem } = useCloudRoot();
  if (phase === "opening" || phase === "closed")
    return (
      <p role="status" className="flex flex-1 items-center justify-center gap-2 text-sm text-muted">
        <Loader2 size={14} aria-hidden className="animate-spin" /> Opening Root · Cloud…
      </p>
    );
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center text-sm">
      <p role="alert" className="selectable max-w-md text-muted">
        {phase === "missing"
          ? "Suneiro Cloud has no Root for this account right now. Root on this Mac works as before."
          : phase === "ended"
            ? "This chat was replaced, or your sign-in changed. Open it again to see what is there now."
            : problem}
      </p>
      <button type="button" autoFocus onClick={() => void openAgain()} className={button}>Open again</button>
    </div>
  );
}

const PAGE = 200;

function Conversation() {
  const s = useCloudRoot();
  const { items } = s.transcript;
  const models = useMemo(() => cloudRootModels(s), [s.status, s.choosing, s.choice]);
  const noted = useMemo(() => wakeNotes(items), [items]);
  const pending = s.status?.pendingRequests ?? [];
  const [shown, setShown] = useState(PAGE);
  const scroll = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  useLayoutEffect(() => {
    const el = scroll.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [items, s.outgoing, s.status?.running, pending.length]);
  const rows = items.slice(-shown);
  return (
    <>
      <div
        ref={scroll}
        tabIndex={0}
        role="log"
        aria-label="Messages with Root · Cloud"
        aria-busy={!s.complete}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
        className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto"
      >
        <div className="mx-auto w-full max-w-3xl px-5 pb-4">
          {items.length > shown && (
            <button type="button" onClick={() => setShown(shown + PAGE)} className={clsx(button, "mx-auto mt-3")}>Show earlier messages</button>
          )}
          {s.complete && !items.length && !s.outgoing && (
            <p className="mx-auto mt-20 max-w-md text-center leading-relaxed text-muted">Ask what is going on in your Cloud tasks, or say what to start. This chat is the same on the web and keeps going when you close the app.</p>
          )}
          {rows.map((item) => (
            <Row key={item.key} item={item} models={models} noted={noted.get(item.key)} waits={item.kind === "rootCard" && pending.some((r) => r.id === item.requestId)} />
          ))}
          {s.outgoing && <Outgoing />}
          {s.status?.running && !s.outgoing && (
            <p role="status" className="flex items-center gap-2 py-2 text-xs text-muted">
              <span aria-hidden className="pulse h-1.5 w-1.5 rounded-full bg-accent" /> Working…
            </p>
          )}
        </div>
      </div>
      <div className="mx-auto w-full max-w-3xl px-5 pb-4">
        {pending.map((request) => <WaitingCard key={String(request.id)} request={request} />)}
        {s.problem && <p role="alert" className="selectable mb-2 rounded-md bg-del-bg px-3 py-2 text-[13px] wrap-anywhere text-del-fg">{s.problem}</p>}
        <Composer models={models} />
      </div>
    </>
  );
}

const Said = ({ text }: { text: string }) => <div className="selectable max-w-[85%] rounded-xl bg-hover px-3.5 py-2 text-[13.5px] leading-relaxed whitespace-pre-wrap wrap-anywhere">{text}</div>;

const Row = memo(function Row({ item, models, noted, waits }: { item: Item; models: RootModels | null; noted?: RootNote[]; /** Its card is still open, and stands at the text box. */ waits: boolean }) {
  switch (item.kind) {
    case "user":
      if (noted) return noted.length ? <NoteCards notes={noted} /> : null;
      return <div data-human-message className="flex justify-end pt-5 pb-1"><Said text={item.text} /></div>;
    case "assistant":
      return <div className="py-2">{item.text === REMOVED ? <RootStepRow step={REMOVED_STEP} running={false} /> : <Markdown text={item.text} />}</div>;
    case "tool": {
      const step = rootStep(item.call, "task");
      // The row of the entry says it, and also when it is gone again.
      if (step?.tool === "remember" && step.tone === "done") return null;
      return <div className="py-1"><RootStepRow step={step ?? { tool: "", label: item.call.title || "Used a tool", chat: null, detail: null, tone: "read" }} running={item.call.status === "in_progress" || item.call.status === "pending"} /></div>;
    }
    case "turnEnd":
      return item.stopReason === "cancelled" ? <RootLine>Stopped.</RootLine> : null;
    case "rootModel":
      return <RootLine>{rootModelText(item, models)}</RootLine>;
    case "rootAlwaysAllow":
      return <RootLine>{alwaysAllowText(item)}</RootLine>;
    case "rootMemory":
      return <p className="selectable my-1.5 text-xs leading-5 whitespace-pre-wrap wrap-anywhere text-muted">{rootMemoryText(item)}</p>;
    case "rootSummary":
      return <RootLine>{ROOT_SUMMARY[item.change]}</RootLine>;
    case "rootCard":
      return waits ? null : (
        <div data-root-history-card className="my-2 rounded-lg border border-border px-3 py-2 text-xs text-muted">
          <div className="mb-1 font-medium">Past request</div>
          <div className="selectable whitespace-pre-wrap wrap-anywhere">{item.text}</div>
        </div>
      );
    case "rootNote":
      return <NoteRow note={item.note} />;
    case "rootSchedulePaused":
      return <SchedulePausedRow schedule={item.schedule} />;
    case "error":
      return <RootFailure text={item.text} />;
    default:
      return null;
  }
});

/** The message of the last click, until the chat has it. Nothing sends it again but the button. */
function Outgoing() {
  const s = useCloudRoot();
  const { text, state, note } = s.outgoing!;
  const blocked = cloudRootBlocked(s);
  return (
    <div data-outgoing={state} className="flex flex-col items-end gap-2 pt-5 pb-1">
      <Said text={text} />
      {state === "sending" ? (
        <p role="status" className="text-xs text-muted">Sending…</p>
      ) : state === "lost" ? (
        <div role="alert" className="max-w-[85%] rounded-lg border border-warn/50 bg-elevated px-3 py-2 text-xs">
          <p><b className="font-medium">Not confirmed.</b> Your sign-in changed, so this message can't be checked any more. Look for it in the chat above: it may be there.</p>
          <div className="mt-2">
            <button type="button" onClick={dismissCloudRoot} className={button}>I've looked, remove it here</button>
          </div>
        </div>
      ) : (
        <div role="alert" className="max-w-[85%] rounded-lg border border-warn/50 bg-elevated px-3 py-2 text-xs">
          <p><b className="font-medium">Not confirmed.</b> Suneiro Cloud may have this message. It wasn't sent again.</p>
          {note && <p className="selectable mt-1 text-muted">{note}</p>}
          <div className="mt-2 flex flex-wrap gap-2">
            <button type="button" disabled={state === "checking"} onClick={() => void checkCloudRoot()} className={button}>
              {state === "checking" && <Loader2 size={11} aria-hidden className="animate-spin" />} Check
            </button>
            <button type="button" disabled={state === "checking" || !!blocked} title={blocked ?? "The same message: Suneiro Cloud takes it only once"} onClick={() => void sendCloudRoot(true)} className={button}>Send it again</button>
          </div>
        </div>
      )}
    </div>
  );
}

const WEB = "https://app.suneiro.com";
/** The web app of this account's cloud; none is known for another deployment. */
const useWebApp = () => useStore((s) => (s.cloudAccount?.endpoint === "https://api.cloud.suneiro.com" ? WEB : null));

function OnTheWeb({ children }: { children: string }) {
  const web = useWebApp();
  return web ? (
    <button type="button" onClick={() => void platform.openUrl(web).catch(() => {})} className="inline-flex items-center gap-1 font-medium text-accent underline-offset-2 hover:underline">
      {children} <ExternalLink size={11} aria-hidden />
    </button>
  ) : null;
}

/** Root asks before it does something. This app shows the card whole and has no buttons for it. */
function WaitingCard({ request }: { request: Record<string, any> }) {
  const card = request.schema?.["x-suneiro-root"] ?? {};
  const words = (value: unknown) => (typeof value === "string" && value.trim() ? value : null);
  const rows = ([["Task", card.chat], ["Model", card.model], ["Branch", card.branch], ["Commit", card.revision], ["The task asks", card.question], ["Text", card.text]] as const).flatMap(([label, value]) => (words(value) ? [[label, value as string] as const] : []));
  return (
    <div role="group" aria-label="Root · Cloud needs your OK" data-waiting-card className="mb-2 max-h-72 overflow-y-auto rounded-xl border border-warn/50 bg-elevated p-3.5 text-xs">
      <p className="flex items-start gap-1.5 text-[13.5px] font-medium">
        <ShieldQuestion size={15} aria-hidden className="mt-0.5 shrink-0 text-warn" />
        <span className="min-w-0 wrap-anywhere">{words(card.verb) ? `Root wants to ${card.verb}${words(card.project) ? ` in ${card.project}` : ""}` : (words(request.message) ?? "Root asks for your OK")}</span>
      </p>
      {words(card.reason) && <p className="mt-1 wrap-anywhere text-muted">{card.reason}</p>}
      {rows.length > 0 && (
        <dl className="selectable mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
          {rows.map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="text-muted">{label}</dt>
              <dd className="whitespace-pre-wrap wrap-anywhere">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      <p className="mt-2">You can't answer this in the Mac app yet. Answer it in Root on the web. <OnTheWeb>Open Suneiro on the web</OnTheWeb></p>
    </div>
  );
}

function Composer({ models }: { models: ReturnType<typeof cloudRootModels> }) {
  const s = useCloudRoot();
  const box = useRef<HTMLTextAreaElement>(null);
  const blocked = cloudRootBlocked(s);
  const tooLong = cloudRootTooLong(s.text);
  const always = s.status?.alwaysAllow ?? null;
  useEffect(() => box.current?.focus(), []);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = "auto";
    // One line while it is empty: a placeholder that wraps in a narrow window isn't measured.
    if (s.text) el.style.height = `${Math.min(el.scrollHeight, 280)}px`;
  }, [s.text]);
  const send = () => void sendCloudRoot();
  return (
    <div className="rounded-xl border border-border bg-elevated shadow-sm focus-within:border-accent/50">
      <textarea
        ref={box}
        data-cloud-root-composer
        aria-label="Message to Root · Cloud"
        aria-describedby="cloud-root-terms cloud-root-blocked"
        value={s.text}
        rows={1}
        onChange={(e) => useCloudRoot.setState({ text: e.target.value })}
        onKeyDown={(e) => {
          if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
          e.preventDefault();
          if (cloudRootCanSend(s)) send();
        }}
        placeholder="Ask about your Cloud tasks, or say what to start"
        className="selectable block max-h-72 w-full resize-none bg-transparent px-3.5 pt-3 pb-1 text-[13.5px] leading-relaxed outline-none placeholder:text-faint"
      />
      <div id="cloud-root-terms" className="px-3.5 pt-1 text-xs text-muted">
        <p data-always-allow={always === null ? "unknown" : always ? "on" : "off"} className={clsx(always !== false && "text-warn")}>
          {always === null
            ? "Always allow: not known."
            : always
              ? "Always allow is on: Root sends messages to your tasks without asking."
              : "Always allow is off: Root asks before it sends a message to a task."}{" "}
          <OnTheWeb>Change it on the web</OnTheWeb>
        </p>
      </div>
      {(blocked || tooLong) && s.complete && (
        <p id="cloud-root-blocked" role="status" className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3.5 pt-1 text-xs text-warn">
          <TriangleAlert size={12} aria-hidden className="shrink-0" />
          <span className="min-w-0 flex-1">{blocked ?? "This message is too long. Shorten it, then send it."}</span>
          {cloudRootCanReview(s) && <button type="button" onClick={() => seenCloudRoot(s.status!.consent!)} className={button}>OK, go on</button>}
          {(s.stale || s.status?.modelUnclear) && <button type="button" onClick={() => void readCloudRoot()} className={button}>Read again</button>}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-1 px-2 pt-1 pb-2">
        <RootModelPicker source={{ state: models, choose: (m) => void chooseCloudRootModel(m), disabled: !!s.choosing || !!s.outgoing }} />
        <span className="flex-1" />
        <button type="button" onClick={send} disabled={!cloudRootCanSend(s)} aria-label="Send" title={blocked ?? "Send (↩)"} className="flex size-7 shrink-0 items-center justify-center rounded-full bg-accent text-accent-fg disabled:opacity-40">
          <ArrowUp size={15} />
        </button>
      </div>
    </div>
  );
}
