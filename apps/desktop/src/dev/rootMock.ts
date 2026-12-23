import { FROM_CHATS, ROOT_ID } from "../lib/root";
import type { CoreEvent } from "../lib/api";

/** Scripted Root for the browser preview: canned replies about the sample chats, no agent. */
export function rootMock(emit: (...events: CoreEvent[]) => void) {
  const session = { id: ROOT_ID, workspaceId: ROOT_ID, agentId: "claude", acpSessionId: null, title: "Root", createdAt: 0, model: null, effort: null, parentSessionId: null };
  let n = 0;
  const tool = (name: string, rawInput: unknown, out: unknown): CoreEvent => ({
    type: "sessionUpdate", sessionId: ROOT_ID,
    update: { sessionUpdate: "tool_call", toolCallId: `root-${++n}`, title: `mcp__suneiro-root__${name}`, status: "completed", rawInput, content: [{ type: "content", content: { type: "text", text: JSON.stringify(out) } }] },
  });
  const say = (text: string): CoreEvent => ({ type: "sessionUpdate", sessionId: ROOT_ID, update: { sessionUpdate: "agent_message_chunk", messageId: `root-${++n}`, content: { type: "text", text } } });
  const end = (): CoreEvent[] => [{ type: "turnEnd", sessionId: ROOT_ID, stopReason: "end_turn", ts: Date.now() }, { type: "sessionState", sessionId: ROOT_ID, state: "idle", error: null }];
  return {
    session,
    send(text: string) {
      emit({ type: "userMessage", sessionId: ROOT_ID, text, ts: Date.now() }, { type: "sessionState", sessionId: ROOT_ID, state: "running", error: null });
      setTimeout(() => {
        if (/^start/i.test(text)) {
          emit({
            type: "question", sessionId: ROOT_ID, requestId: `card-${++n}`, message: "Root wants to start a chat in runner", toolCallId: null, autoResolveMs: null,
            schema: { type: "object", properties: { decision: { type: "string", oneOf: [{ const: "allow", title: "Allow" }, { const: "deny", title: "Don't allow" }] } }, "x-suneiro-root": { verb: "start a chat", reason: "Your last message isn't a clear command for exactly this.", project: "runner", chat: "", question: "", text: "Add a dark theme.", chatId: null, workspaceId: null } },
          }, tool("start_chat", { prompt: "Add a dark theme." }, { status: "waiting_for_user", held: true, executed: false, why: "Your last message isn't a clear command for exactly this." }), say("I need your OK for that; see the card below."), ...end());
          return;
        }
        emit(tool("list_chats", {}, { total: 3, chats: [] }), say("**Nothing is blocked.** This is the browser preview, so Root only shows sample answers."), ...end());
      }, 300);
    },
    decide(requestId: string, response: any) {
      const allowed = response?.content?.decision === "allow";
      emit({ type: "questionResolved", sessionId: ROOT_ID, requestId }, tool("start_chat", { prompt: "Add a dark theme." }, allowed ? { done: "started", chatId: "s1", workspaceId: "w1", project: "runner", title: "Dark theme" } : {}));
    },
    /** Dev console helper: a chat's note arrives. */
    note(chatId: string, workspaceId: string, title: string, text: string) {
      emit({ type: "userMessage", sessionId: ROOT_ID, ts: Date.now(), text: `${FROM_CHATS}\n${JSON.stringify([{ chatId, workspaceId, project: "runner", title, kind: "finished", text }])}` }, say(`${title} is done.`), ...end());
    },
  };
}
