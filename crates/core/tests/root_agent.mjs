// Scripted agent for Root tests. As Root (it got the suneiro-root server) it runs
// the tool calls it is told to, however unwise: the host has to hold the line.
//   user turn:  the calls in on-user.json
//   note turn:  the calls in on-note.json ("$chat" = the chat that sent the note)
// As a chat: "note <kind> <text>", "spam", "ask", "slow", "asroot <tool> <json>"
// (calls a Root tool itself), else it echoes.
import readline from "node:readline";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const models = (currentValue) => [{ id: "model", name: "Model", category: "model", type: "select", currentValue, options: [{ value: "big", name: "Big" }, { value: "small", name: "Small" }] }];
let server;
let next = 1000;
let endTurn = null;
const waiting = new Map();
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const request = (method, params) => new Promise((r) => { const id = next++; waiting.set(id, r); send({ id, method, params }); });

async function mcp(method, params, env = {}) {
  const child = spawn(server.command, server.args, { env: { ...process.env, ...Object.fromEntries(server.env.map(({ name, value }) => [name, value])), ...env } });
  const line = new Promise((r) => readline.createInterface({ input: child.stdout }).on("line", (l) => r(JSON.parse(l))));
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) + "\n");
  const value = await line;
  child.stdin.end();
  return value.result;
}
const call = async (name, args, env) => {
  const result = await mcp("tools/call", { name, arguments: args }, env);
  const text = result.content[0].text;
  // What Claude's adapter reports: the call with its result, stored in Root's transcript.
  if (server.name === "suneiro-root") send({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "tool_call", toolCallId: `call-${next++}`, title: `mcp__suneiro-root__${name}`, status: result.isError ? "failed" : "completed", rawInput: args, content: [{ type: "content", content: { type: "text", text } }] } } });
  return { tool: name, error: result.isError, text };
};

readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  const { id, method, params, result } = JSON.parse(line);
  if (!method) return waiting.get(id)?.(result);
  const say = (text, messageId = `m${id}`) => send({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } } } });
  if (method === "initialize") return send({ id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } }, _meta: { steering: { supported: true } } } });
  if (method === "session/new" || method === "session/resume") {
    server = params.mcpServers.find((s) => s.name.startsWith("suneiro-"));
    writeFileSync("session.json", JSON.stringify({ servers: params.mcpServers.map((s) => s.name), meta: params._meta ?? null }));
    return send({ id, result: { sessionId: "s", configOptions: server.name === "suneiro-root" ? models("big") : [] } });
  }
  if (method === "session/cancel") return endTurn?.("cancelled");
  if (method === "_session/steering") { say(`steered: ${params.prompt[0].text}`, "steer"); return send({ id, result: { outcome: "injected" } }); }
  if (method === "session/set_config_option") {
    appendFileSync("config.jsonl", JSON.stringify({ configId: params.configId, value: params.value }) + "\n");
    return send({ id, result: { configOptions: models(params.value) } });
  }
  if (method !== "session/prompt") return id !== undefined && send({ id, result: {} });

  const text = params.prompt[0].text;
  if (server.name === "suneiro-root") {
    appendFileSync("turns.jsonl", JSON.stringify(params.prompt.map((p) => p.text)) + "\n");
    const results = [];
    const note = text.startsWith("[Notes from chats]");
    const file = note ? "on-note.json" : "on-user.json";
    const chat = note ? JSON.parse(text.split("\n")[1])[0].chatId : "";
    const calls = existsSync(file) ? JSON.parse(readFileSync(file, "utf8").replaceAll("$chat", chat)) : [];
    for (const [name, args] of calls) {
      if (name === "PERMISSION") results.push(await request("session/request_permission", { sessionId: "s", toolCall: { toolCallId: "x", title: "Bash" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] }));
      else if (name === "SLEEP") results.push(await new Promise((r) => setTimeout(r, args.ms, null)));
      else if (name === "TOOLS") results.push((await mcp("tools/list", {})).tools.map((t) => t.name));
      else results.push(await call(name, args));
    }
    appendFileSync(note ? "note-results.jsonl" : "results.jsonl", JSON.stringify(results) + "\n");
    say("Root done.");
    return send({ id, result: { stopReason: "end_turn" } });
  }
  const said = text.replace(/^\[From Root\][^\n]*\n\n/, "");
  const note = said.match(/^note (\w+) (.*)$/s);
  if (note) say(JSON.stringify(await call("suneiro_note_root", { kind: note[1], text: note[2] })));
  else if (said.startsWith("asroot ")) {
    const [, name, args] = said.match(/^asroot (\w+) (.*)$/s);
    say(JSON.stringify(await call(name, JSON.parse(args), { SUNEIRO_MCP_ROLE: "root" })));
  } else if (said === "spam") {
    for (let i = 0; i < 12; i++) {
      await call("suneiro_note_root", { kind: "question", text: `spam ${i}` });
      await new Promise((r) => setTimeout(r, 2500));
    }
  } else if (said.startsWith("ask")) {
    const answer = await request("elicitation/create", { mode: "form", sessionId: "s", message: "Which database?", requestedSchema: { type: "object", properties: { db: { type: "string", oneOf: [{ const: "Postgres", title: "Postgres" }, { const: "SQLite", title: "SQLite" }] } } } });
    say(`answer: ${JSON.stringify(answer)}`);
  } else if (said.startsWith("slow")) {
    say("Working on it");
    const reason = await new Promise((r) => { endTurn = r; setTimeout(() => r("end_turn"), 120000).unref(); });
    return send({ id, result: { stopReason: reason } });
  } else say(`Did: ${said}`);
  send({ id, result: { stopReason: "end_turn" } });
});
