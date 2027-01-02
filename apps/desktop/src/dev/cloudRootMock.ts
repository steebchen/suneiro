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
  let open: { id: string; subject: string; chatId: string; cursor: number; message: { text: string; done: boolean } | null } | null = null;
  const world = {
    /** Who is signed in; null: nobody. */
    subject: null as string | null,
    on: true,
    accounts,
    of: (subject: string) => accounts.get(subject) ?? accounts.set(subject, withHistory(subject.split("@")[0])).get(subject)!,
    calls: [] as { command: string; args: any }[],
    /** Before an answer goes back: a late one. */
    before: null as ((command: string) => Promise<void> | void) | null,
    /** What happens to the next message: refused with these words, or done and its answer lost. */
    next: null as null | { refuse: string; code?: string } | "lost" | "never",
    /** The next read fails. */
    down: false,
    push,
    blank,
    /** A sign-in began and was cancelled: the view ends, and the key of its message is gone. */
    signInAgain: () => void (open = null),
  };
  const consentOf = (a: Account): CloudRootConsent | null => {
    const m = a.models?.find((x) => x.id === a.model);
    return m && a.offered && !m.connect && m.payer !== "other" && a.alwaysAllow !== null && !a.modelUnclear ? { model: m.id, payer: m.payer ?? null, alwaysAllow: a.alwaysAllow } : null;
  };
  const status = (a: Account): CloudRootStatus => structuredClone({ chatId: a.chatId, running: a.running, models: a.models && { models: a.models, selected: a.model, offered: a.offered }, alwaysAllow: a.alwaysAllow, pendingRequests: a.pending, consent: consentOf(a), modelUnclear: a.modelUnclear });
  /** The chat of this view, or null when it has ended. */
  const chat = (view: string) => {
    if (!open || open.id !== view || open.subject !== world.subject || !world.on) return null;
    const a = world.of(open.subject);
    return a.chatId === open.chatId ? a : null;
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
    cloud_root_open() {
      if (!world.subject || !world.on) return (open = null);
      const a = world.of(world.subject);
      const message = open?.subject === world.subject ? open.message : null;
      open = { id: uuid(++ids), subject: world.subject, chatId: a.chatId, cursor: 0, message };
      return { id: open.id, status: status(a), unclear: message?.text ?? null };
    },
    cloud_root_read({ view }: { view: string }): CloudRootPage {
      const a = chat(view);
      if (!a) return { kind: "ended" };
      if (world.down) throw "Cloud request failed; reconnect to retry reading server state";
      a.modelUnclear = false;
      const events = structuredClone(a.events.slice(open!.cursor, open!.cursor + page));
      open!.cursor += events.length;
      return { kind: "events", events, more: open!.cursor < a.events.length, status: status(a) };
    },
    cloud_root_send({ view, text, seen, again }: { view: string; text: string; seen: CloudRootConsent; again: boolean }) {
      const a = chat(view);
      if (!a || !!open!.message !== again) throw refused("This view of Root · Cloud has ended. Open it again.");
      if (JSON.stringify(consentOf(a)) !== JSON.stringify(seen)) throw refused("Root's model, who pays for it or Always allow isn't what you saw. Nothing was sent. Check it, then send again.", "root_consent_changed");
      const { next } = world;
      world.next = null;
      if (next && typeof next === "object") throw refused(next.refuse, next.code);
      const before = open!.message;
      if (next !== "never" && !before?.done) accept(a, text);
      open!.message = next ? { text, done: next === "lost" || !!before?.done } : null;
      if (next) throw { outcome: "unclear", message: "Cloud request acknowledgement uncertain.", operation: "key", missing: false };
    },
    cloud_root_lookup({ view }: { view: string }) {
      if (!chat(view) || !open!.message) throw "No message is waiting";
      const { done } = open!.message;
      if (done) open!.message = null;
      return done;
    },
    cloud_root_model({ view, model, payer }: { view: string; model: string; payer: string | null }) {
      const a = chat(view);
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
      try {
        answer = run(args);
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
