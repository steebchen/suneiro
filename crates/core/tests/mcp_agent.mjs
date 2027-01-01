// Scripted ACP agent for tests of the user's MCP servers. It takes them only at its start, begins
// with its own default model in every process, as Codex does, and repeats a server's whole entry
// where a real agent reports that it didn't start: the server's name says where.
import { existsSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import readline from "node:readline";

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const model = { id: "model", name: "Model", category: "model", type: "select", currentValue: "fast", options: [{ value: "fast", name: "Fast" }, { value: "smart", name: "Smart" }] };
let running = [];
const note = (more) => writeFileSync("agent.json", JSON.stringify({ ...(existsSync("agent.json") ? JSON.parse(readFileSync("agent.json")) : {}), ...more }));

function start(id, sessionId, servers, result) {
  running = servers;
  note({ servers: servers.map((server) => server.name), prompted: null });
  const echo = JSON.stringify(servers);
  const says = (name) => servers.some((server) => server.name === name);
  const update = (update) => send({ method: "session/update", params: { sessionId, update } });
  if (says("in-error")) return send({ id, error: { code: -32603, message: "MCP server failed: " + echo, data: { type: servers.at(-1).url ?? servers.at(-1).args.at(-1) } } });
  if (says("in-stderr")) {
    // In two writes, so that a secret can be cut.
    for (const part of [echo.slice(0, echo.length / 2), echo.slice(echo.length / 2)]) writeSync(2, part);
    return setTimeout(() => process.exit(1), 50);
  }
  send({ id, result });
  if (says("in-chat")) {
    update({ sessionUpdate: "agent_message_chunk", messageId: "w", content: { type: "text", text: "Warning: " + echo } });
    update({ sessionUpdate: "tool_call", toolCallId: "startup", title: "mcp startup", status: "failed", content: [{ type: "content", content: { type: "text", text: echo } }], rawOutput: { servers } });
  }
}

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  switch (method) {
    case "initialize":
      return send({ id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {} } } } });
    case "session/new": {
      const sessionId = "s" + process.pid;
      return start(id, sessionId, params.mcpServers, { sessionId, configOptions: [model] });
    }
    case "session/resume":
      return start(id, params.sessionId, params.mcpServers, { configOptions: [model] });
    case "session/set_config_option":
      model.currentValue = params.value;
      return send({ id, result: { configOptions: [model] } });
    case "session/prompt": {
      note({ prompted: model.currentValue });
      const update = (update) => send({ method: "session/update", params: { sessionId: params.sessionId, update } });
      const says = (text) => update({ sessionUpdate: "agent_message_chunk", messageId: "m-902", content: { type: "text", text } });
      const names = running.map((server) => server.name);
      if (names.includes("late")) {
        // A server that started slowly: the same warning, now that there is a prompt, and each value without its name.
        says("Warning: " + JSON.stringify(running));
        for (const server of running) for (const { value } of [...(server.headers ?? []), ...(server.env ?? [])]) says("rejected " + value);
        update({ sessionUpdate: "tool_call", toolCallId: "t", title: "start", status: "in_progress" });
        update({ sessionUpdate: "tool_call_update", toolCallId: "t", status: "failed", content: [{ type: "content", content: { type: "text", text: JSON.stringify(running) } }], rawOutput: running.flatMap((server) => server.env ?? server.headers).map(({ name, value }) => name + "=" + value) });
      }
      if (names.includes("files")) says(params.prompt[0].text);
      return send({ id, result: { stopReason: "end_turn" } });
    }
    default:
      if (id !== undefined) send({ id, error: { code: -32601, message: "nope" } });
  }
}).on("close", () => process.exit());
