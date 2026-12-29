import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Loader2, Check } from "lucide-react";
import { api, type RootClaude } from "../lib/api";
import { ROOT_ID } from "../lib/root";
import { toast, useStore, actions } from "../lib/store";
import { claudeProblem, CONNECTION_STATE } from "../lib/web/rootClaude";
import { webButton, webPrimary } from "./WebBilling";

type Kind = RootClaude["kind"];
const KINDS: Record<Kind, { name: string; field: string; help: ReactNode }> = {
  plan_token: {
    name: "Claude plan token",
    field: "Token",
    help: (
      <>
        Run <code className="rounded bg-hover px-1 py-0.5">claude setup-token</code> in your Terminal and paste the token here. Use a separate Claude account: Anthropic may block accounts whose tokens are used in other apps.
      </>
    ),
  },
  api_key: { name: "Anthropic API key", field: "Key", help: "A key costs money at Anthropic. Set a spending limit there first." },
};
/** Nothing where the cloud sent no date. */
const added = (iso: string) => (Number.isNaN(Date.parse(iso)) ? "" : `Added ${new Date(iso).toLocaleDateString(undefined, { dateStyle: "medium" })}`);

/** Web, Settings → Cloud: the user's own Claude for Root. Only for an account that the cloud lets connect one, or that has one stored: also without Root. */
export function AiPlans() {
  const root = useStore((s) => !!s.sessions[ROOT_ID]);
  const subject = useStore((s) => s.cloudAccount?.subject);
  return subject ? <Connection key={`${subject} ${root}`} root={root} /> : null;
}

/**
 * The token or key is only ever in the field, which React doesn't control: a controlled one would repeat it in the page's `value` attribute.
 * It leaves the field when it is sent, whatever the answer is.
 */
function Connection({ root }: { root: boolean }) {
  /** Undefined until the cloud has said it; false: this account can't connect one. */
  const [claude, setClaude] = useState<RootClaude | null | false>();
  const [kind, setKind] = useState<Kind | null>(null);
  const [filled, setFilled] = useState(false);
  const [busy, setBusy] = useState<"read" | "save" | "remove" | null>("read");
  const [problem, setProblem] = useState<string | null>(null);
  /** It couldn't be read, and the account may connect Claude; the page stays while it is tried again. */
  const [unread, setUnread] = useState(false);
  const models = useStore((s) => s.rootModels);
  const wanted = useStore((s) => s.toAiPlans);
  const field = useRef<HTMLInputElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const working = useRef(false);
  const alive = useRef(true);
  const id = useId();

  const show = (now: RootClaude | null) => {
    // Nothing to remove, and nothing to connect it to.
    setClaude(now ?? (root ? null : false));
    // One that needs another try has its kind chosen already.
    setKind(now && now.state !== "connected" ? now.kind : null);
  };
  /** One request at a time. */
  const run = async <T,>(what: "read" | "save" | "remove", call: () => Promise<T>, then: (answer: T) => void) => {
    if (working.current) return;
    working.current = true;
    setBusy(what);
    setProblem(null);
    try {
      const answer = await call();
      if (alive.current) then(answer);
    } catch (e) {
      if (!alive.current) return;
      const { status, code } = (e ?? {}) as { status?: unknown; code?: unknown };
      if (what !== "read" && status === 404 && code === "not_found") {
        // Out of use, and removed already, by another tab.
        if (what === "remove" && idle) return setClaude(false);
        // One stored before can still be removed. If nobody can say what is stored now, the page keeps what it knows.
        const now = what === "save" && claude ? await api.rootClaude().catch(() => ({ claude })) : null;
        if (!alive.current) return;
        if (now?.claude) show(now.claude);
        else setClaude(false);
        toast("Connecting Claude isn't available for your account.");
      } else setProblem(claudeProblem(e, what));
      // Only such an account gets this code, or models with a payer or to connect.
      if (what === "read") setUnread(root && (code === "root_claude_unavailable" || !!useStore.getState().rootModels?.models.some((m) => m.connect || m.payer)));
    } finally {
      working.current = false;
      if (alive.current) setBusy(null);
    }
  };
  const read = () => run("read", api.rootClaude, ({ allowed, claude }) => (allowed ? show(claude) : setClaude(false)));
  useEffect(() => {
    alive.current = true;
    void read();
    return () => void (alive.current = false);
  }, []);

  /** Stored, and nobody uses it. */
  const idle = !!claude && claude.inUse === false;
  const shown = claude !== false && (claude !== undefined || unread);
  useEffect(() => {
    if (!shown || !wanted) return;
    heading.current?.scrollIntoView({ block: "start" });
    heading.current?.focus({ preventScroll: true });
    useStore.setState({ toAiPlans: false });
  }, [shown, wanted]);
  if (!shown && !root) return null;
  const changing = busy === "save" || busy === "remove";

  const toHeading = () => setTimeout(() => heading.current?.focus({ preventScroll: true }));
  const save = (e: FormEvent) => {
    e.preventDefault();
    const input = field.current;
    const secret = input?.value.trim();
    if (!input || !kind || !secret || working.current) return;
    input.value = "";
    setFilled(false);
    void run("save", () => api.connectRootClaude(kind, secret), (now) => (show(now), toHeading()));
  };
  const disconnect = () => run("remove", api.disconnectRootClaude, () => (idle ? setClaude(false) : (show(null), toHeading())));
  const state = claude && !idle && claude.state !== "connected" ? CONNECTION_STATE[claude.state] : null;

  return (
    <section data-ai-plans aria-labelledby={`${id}h`} className="space-y-3 border-t border-border pt-3">
      <h3 ref={heading} id={`${id}h`} tabIndex={-1} className="scroll-mt-4 text-[13px] font-medium outline-none">
        Your AI plans
      </h3>
      {root && (
        <>
          <p className="leading-relaxed text-muted">Choose a model for Root’s next message. Cloud tasks and sandbox time still count toward your Suneiro plan.</p>
          {models && !models.offered && (
            <p role="status" className="rounded-md bg-warn/10 px-3 py-2">Your selected model is unavailable. Reconnect or choose another model. Root won’t switch automatically.</p>
          )}
          <div data-gateway className="space-y-2 rounded-lg border border-border px-4 py-3">
            <div className="flex flex-wrap items-center gap-2">
              <h4 className="text-[13px] font-medium">Suneiro AI Gateway</h4>
              <span className="rounded bg-hover px-1.5 py-0.5 text-muted">Default</span>
            </div>
            <p className="leading-relaxed text-muted">Included in your Suneiro Cloud plan, subject to its usage limits.</p>
            <Models busy={changing} />
          </div>
        </>
      )}
      {shown && (
        <div data-claude-panel className="space-y-3 rounded-lg border border-border px-4 py-3">
          {!idle && (
            <>
              <h4 className="text-[13px] font-medium">Claude <span className="ml-1 text-xs font-normal text-muted">Optional</span></h4>
              <p className="leading-relaxed text-muted">Claude plan usage counts toward your subscription limits. Anthropic bills API key usage separately. {!claude && "Connecting doesn’t switch models."}</p>
            </>
          )}
          {claude && (
            <div className="space-y-2">
              <div data-claude className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="font-medium">{KINDS[claude.kind].name}</span>{" "}
                <span className="text-muted">{[added(claude.addedAt), state || idle ? "" : "Connected"].filter(Boolean).join(" · ")}</span>
              </div>
              {state && (
                <p role="status" className="text-warn">
                  {state}
                </p>
              )}
              {root && !idle && !state && <Models payer={claude.kind === "plan_token" ? "claude_plan" : "anthropic_key"} busy={changing} />}
              {idle && <p>This connection is stored but not used, and you can remove it.</p>}
              <button type="button" disabled={!!busy || !!models?.choosing} onClick={() => void disconnect()} className={webButton}>
                {busy === "remove" && <Loader2 size={12} className="animate-spin" />}
                Disconnect
              </button>
            </div>
          )}
          {(claude === null || state) && (
            <form aria-label="Connect Claude" onSubmit={save} className="space-y-3">
              <fieldset disabled={!!busy} className="flex flex-wrap gap-x-5 gap-y-2">
                <legend className="sr-only">What to connect</legend>
                {(Object.keys(KINDS) as Kind[]).map((k) => (
                  <label key={k} className="flex items-center gap-2 max-md:min-h-10">
                    <input type="radio" name={`${id}k`} checked={kind === k} onChange={() => setKind(k)} className="size-4 shrink-0 accent-accent" />
                    {KINDS[k].name}
                  </label>
                ))}
              </fieldset>
              {kind && (
                <>
                  <p id={`${id}t`} className="leading-relaxed text-muted">
                    {KINDS[kind].help}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <input
                      ref={field}
                      type="password"
                      aria-label={KINDS[kind].field}
                      aria-describedby={`${id}t`}
                      placeholder={KINDS[kind].field}
                      autoComplete="off"
                      spellCheck={false}
                      readOnly={!!busy}
                      onInput={(e) => (setFilled(!!e.currentTarget.value.trim()), setProblem(null))}
                      className="min-w-0 flex-1 basis-56 rounded-md border border-border bg-bg px-3 py-1.5 text-[13px] outline-none focus:border-accent max-md:text-base"
                    />
                    <button type="submit" disabled={!!busy || !filled} className={webPrimary}>
                      {busy === "save" && <Loader2 size={12} className="animate-spin" />}
                      Save
                    </button>
                  </div>
                </>
              )}
            </form>
          )}
          {problem && (
            <p role="alert" className="rounded-md bg-del-bg px-3 py-2 text-del-fg">
              {problem}
            </p>
          )}
          {claude === undefined && (
            <button type="button" disabled={!!busy} onClick={() => void read()} className={webButton}>
              {busy && <Loader2 size={12} className="animate-spin" />}
              Try again
            </button>
          )}
        </div>
      )}
    </section>
  );
}

/** Only an explicit click changes the server's model and payer. Never select on mount or disconnect. */
function Models({ payer, busy }: { payer?: "claude_plan" | "anthropic_key"; busy: boolean }) {
  const state = useStore((s) => s.rootModels);
  const options = state?.models.filter((m) => !m.connect && m.payer === payer) ?? [];
  if (!options.length) return <p className="text-muted">{state ? "No models available." : "Checking available models…"}</p>;
  return (
    <div className="flex flex-wrap gap-2">
      {options.map(({ id, name }) => {
        const selected = !!state?.offered && state.model.id === id;
        return (
          <button
            key={id}
            type="button"
            aria-pressed={selected}
            disabled={busy || !!state?.choosing}
            className={selected ? webPrimary : webButton}
            onClick={() => void actions.chooseRootModel(id)}
          >
            {state?.choosing === id ? <Loader2 size={13} className="animate-spin" /> : selected && <Check size={13} />}
            {name}
          </button>
        );
      })}
    </div>
  );
}
