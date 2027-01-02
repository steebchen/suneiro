import type { CloudRootConsent, CloudRootPage, CloudRootStatus, RootModelChoice } from "../lib/api";
import type { RemoteEvent } from "../lib/phantomEvents";
import { REMOVED } from "../lib/root";

/**
 * Root in Suneiro Cloud as the Mac's core answers for it (cloud/root_view.rs), with made-up accounts: for the browser preview (`?cloud-root`) and
 * desktop-cloud-root.test.mjs. Nothing is asked of any server. The real core's rules have their tests in cloud/root_tests.rs.
 */
type Account = { chatId: string; events: RemoteEvent[]; model: string; offered: boolean; models: RootModelChoice[] | null; alwaysAllow: boolean | null; pending: Record<string, any>[]; running: boolean; modelUnclear: boolean };
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const TASK = uuid(900);

export function cloudRootMock({ page = 1000, answers = true }: { page?: number; answers?: boolean } = {}) {
  let ids = 0;
  const accounts = new Map<string, Account>();
  const push = (a: Account, type: string, payload: Record<string, unknown>, turnId: string | null = null) =>
    void a.events.push({ schemaVersion: 1, id: `e${a.events.length + 1}`, taskId: a.chatId, seq: a.events.length + 1, turnId, ts: new Date(Date.UTC(2027, 0, 1, 9, a.events.length)).toISOString(), type, payload });
  const say = (a: Account, text: string, turnId: string) => push(a, "acp", { update: { sessionUpdate: "agent_message_chunk", messageId: uuid(++ids), content: { type: "text", text } } }, turnId);
  const blank = (): Account => ({ chatId: uuid(++ids), events: [], model: "flash", offered: true, models: [{ id: "flash", name: "DeepSeek V4.1 Flash" }, { id: "luna", name: "GPT-6 Luna" }, { id: "opus", name: "Claude Opus", payer: "claude_plan" }, { id: "claude", name: "Claude", connect: true }], alwaysAllow: false, pending: [], running: false, modelUnclear: false });
  /** A chat from before: a question, an answer, a task's note, one whose task was deleted, and a card that waits. */
  const withHistory = (who: string) => {
    const a = blank();
    push(a, "user_message", { text: `What needs me, ${who}?` }, "t1");
    push(a, "acp", { update: { sessionUpdate: "tool_call", toolCallId: uuid(++ids), title: "mcp__suneiro-root__list_chats", status: "completed", rawInput: {}, content: [{ type: "content", content: { type: "text", text: '{"total":3,"chats":[]}' } }] } }, "t1");
    say(a, `**Nothing is blocked**, ${who}. Two tasks are done.`, "t1");
    push(a, "turn_completed", { stopReason: "end_turn" }, "t1");
    push(a, "note", { noteId: "n1", chatId: TASK, project: "runner", title: "Fix the flaky test", kind: "finished", text: "The test waited for a port. It is fixed." });
    push(a, "note", { noteId: "n2", chatId: uuid(901), project: "runner", title: REMOVED, kind: "finished", text: REMOVED });
    const request = { id: uuid(++ids), kind: "question", version: 1, message: "Root wants to start a task", schema: { "x-suneiro-root": { verb: "start a task", reason: "Your last message isn't a clear command for exactly this.", project: "runner", chat: "", question: "", text: "Add a dark theme.", chatId: null, workspaceId: null, model: "DeepSeek V4.1 Flash", branch: "main" } } };
    push(a, "question", { request });
    a.pending.push(request);
    return a;
  };
  // As `Window` in root_view.rs: the view, the message without a clear answer, and how the last one ended.
  let view: { id: string; subject: string; chatId: string; cursor: number } | null = null;
  let message: { operation: string; text: string; done: boolean } | null = null;
  let settled: { operation: string; refused: string | null } | null = null;
  let opens = 0;
  let subject: string | null = null;
  const detach = () => {
    opens++;
    view = message = settled = null;
  };
  const world = {
    /** Who is signed in; null: nobody. Another one ends everything, as `detach` in the core does. */
    get subject() {
      return subject;
    },
    set subject(who: string | null) {
      subject = who;
      detach();
    },
    on: true,
    accounts,
    of: (subject: string) => accounts.get(subject) ?? accounts.set(subject, withHistory(subject.split("@")[0])).get(subject)!,
    calls: [] as { command: string; args: any }[],
    /** Before the core begins with a command: one that waits for its turn. */
    enter: null as ((command: string) => Promise<void> | void) | null,
    /** While the cloud's answer to an open is on its way: it is installed after this, in whatever order. */
    network: null as (() => Promise<void> | void) | null,
    /** Before an answer goes back: a late one. */
    before: null as ((command: string) => Promise<void> | void) | null,
    /** What happens to the next message: refused with these words, or done and its answer lost. */
    next: null as null | { refuse: string; code?: string } | "lost" | "never",
    /** The next send stops at the check right before it, with these words. */
    preflight: null as string | null,
    /** The next read fails. */
    down: false,
    push,
    blank,
    /** A sign-in began and was cancelled: the view ends, and the key of its message is gone. */
    signInAgain: detach,
  };
  const consentOf = (a: Account): CloudRootConsent | null => {
    const m = a.models?.find((x) => x.id === a.model);
    return m && a.offered && !m.connect && m.payer !== "other" && a.alwaysAllow !== null && !a.modelUnclear ? { model: m.id, payer: m.payer ?? null, alwaysAllow: a.alwaysAllow } : null;
  };
  const status = (a: Account): CloudRootStatus => structuredClone({ chatId: a.chatId, running: a.running, models: a.models && { models: a.models, selected: a.model, offered: a.offered }, alwaysAllow: a.alwaysAllow, pendingRequests: a.pending, consent: consentOf(a), modelUnclear: a.modelUnclear });
  /** The chat of this view, or null when it has ended. */
  const chat = (id: string) => {
    if (!view || view.id !== id || view.subject !== world.subject || !world.on) return null;
    const a = world.of(view.subject);
    return a.chatId === view.chatId ? a : null;
  };
  const refused = (message: string, code?: string) => ({ outcome: "refused", message, ...(code ? { code } : {}) });
  const accept = (a: Account, text: string) => {
    const turn = uuid(++ids);
    push(a, "user_message", { text }, turn);
    if (!answers) return;
    a.running = true;
    setTimeout(() => {
      say(a, "This is the preview, so Root only shows sample answers.", turn);
      push(a, "turn_completed", { stopReason: "end_turn" }, turn);
      a.running = false;
    }, 1200);
  };
  const commands = {
    async cloud_root_open() {
      const mine = ++opens;
      const who = world.subject;
      const a = who && world.on ? world.of(who) : null;
      const found = a && status(a);
      await world.network?.();
      if (mine !== opens) throw "Root · Cloud was opened again meanwhile";
      if (!who || !a || !found) return (view = null);
      view = { id: uuid(++ids), subject: who, chatId: a.chatId, cursor: 0 };
      return { id: view.id, status: found, unclear: message && { operation: message.operation, text: message.text }, settled };
    },
    cloud_root_read({ view: id }: { view: string }): CloudRootPage {
      const a = chat(id);
      if (!a) return { kind: "ended" };
      if (world.down) throw "Cloud request failed; reconnect to retry reading server state";
      a.modelUnclear = false;
      const events = structuredClone(a.events.slice(view!.cursor, view!.cursor + page));
      view!.cursor += events.length;
      return { kind: "events", events, more: view!.cursor < a.events.length, status: status(a) };
    },
    cloud_root_send({ view: id, text, seen, operation, again }: { view: string; text: string; seen: CloudRootConsent; operation: string; again: boolean }) {
      if (settled?.operation === operation) {
        if (settled.refused === null) return;
        throw refused(settled.refused);
      }
      const unclear = (why: string) => ({ outcome: "unclear", message: why, operation, missing: false });
      // Only a message that the view took on leaves a word: a command that comes too late changes nothing.
      let taken = false;
      const no = (why: string, code?: string) => {
        if (message?.operation === operation) return unclear(why);
        if (taken) settled = { operation, refused: why };
        return refused(why, code);
      };
      if (again && message?.operation !== operation) throw unclear("This message can't be checked any more.");
      const a = chat(id);
      if (!a) throw no("This view of Root · Cloud has ended. Open it again.");
      if (!!message !== again) throw no("Suneiro Cloud didn't confirm your last message. Check it or send that one again first.");
      taken = true;
      const { next, preflight } = world;
      world.preflight = null;
      if (preflight) throw no(preflight);
      if (JSON.stringify(consentOf(a)) !== JSON.stringify(seen)) throw no("Root's model, who pays for it or Always allow isn't what you saw. Nothing was sent. Check it, then send again.", "root_consent_changed");
      world.next = null;
      // The cloud's own no ends the message, also one that is sent again.
      const before = message;
      message = null;
      if (next && typeof next === "object") throw no(next.refuse, next.code);
      if (next !== "never" && !before?.done) accept(a, text);
      if (!next) return void (settled = { operation, refused: null });
      message = { operation, text, done: next === "lost" || !!before?.done };
      throw unclear("Cloud request acknowledgement uncertain.");
    },
    cloud_root_lookup({ view: id, operation }: { view: string; operation: string }) {
      if (settled?.operation === operation) return settled.refused === null ? { state: "sent" } : { state: "refused", message: settled.refused };
      if (!chat(id)) throw "This view of Root · Cloud has ended. Open it again.";
      if (message?.operation !== operation) return { state: "lost" };
      if (!message.done) return { state: "missing" };
      message = null;
      settled = { operation, refused: null };
      return { state: "sent" };
    },
    cloud_root_model({ view: id, model, payer }: { view: string; model: string; payer: string | null }) {
      const a = chat(id);
      const known = a?.models?.find((m) => m.id === model);
      if (!a || !known || (known.payer ?? null) !== payer) throw "Who pays for this model has changed. Check it before you choose it or send a message.";
      const name = (id: string) => a.models!.find((m) => m.id === id)?.name;
      push(a, "model_changed", { from: { id: a.model, name: name(a.model) }, to: { id: model, name: name(model) } });
      a.model = model;
      a.offered = true;
    },
  };
  /** As the transport calls it: what the core would answer, and not before `before` lets it. */
  const handlers = Object.fromEntries(
    Object.entries(commands).map(([command, run]) => [command, async (args: any) => {
      world.calls.push({ command, args: structuredClone(args ?? {}) });
      let answer: unknown;
      let failed = false;
      await world.enter?.(command);
      try {
        answer = await run(args);
      } catch (e) {
        failed = true;
        answer = e;
      }
      await world.before?.(command);
      if (failed) throw answer;
      return answer;
    }]),
  ) as Record<keyof typeof commands, (args: any) => Promise<any>>;
  return { world, handlers };
}
