// Scripted ACP agent that uses MCP servers like the real ones: it starts them once with the
// session, and a prompt that is a JSON tool call is made and its result sent back as the reply.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import readline from "node:readline";

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const lines = (stream, handle) => readline.createInterface({ input: stream }).on("line", (line) => handle(JSON.parse(line)));
let call = null;
let cancelled = null;

function start(servers) {
  const chrome = servers.find((server) => server.name === "suneiro-computer");
  const leaked = Object.keys(process.env).filter((key) => key.startsWith("SUNEIRO_COMPUTER_"));
  writeFileSync("agent.json", JSON.stringify({ servers: servers.map((server) => server.name), leaked, env: chrome?.env.map(({ name, value }) => [name, value]) ?? [] }));
  if (!chrome) return;
  const child = spawn(chrome.command, chrome.args, { env: { ...process.env, ...Object.fromEntries(chrome.env.map(({ name, value }) => [name, value])) }, stdio: ["pipe", "pipe", "inherit"] });
  process.on("exit", () => child.kill());
  let next = 0;
  const waiting = new Map();
  lines(child.stdout, (msg) => { waiting.get(msg.id)?.(msg); waiting.delete(msg.id); });
  const rpc = (method, params) => new Promise((done) => { const id = ++next; waiting.set(id, done); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
  call = async (params) => {
    const { result } = await rpc("tools/call", params);
    return (result.isError ? "error:" : "") + result.content[0].text;
  };
  return rpc("initialize", { protocolVersion: "2025-06-18" });
}

lines(process.stdin, async ({ id, method, params }) => {
  const used = "used-" + params?.sessionId;
  switch (method) {
    case "initialize":
      return send({ id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
    case "session/new":
      await start(params.mcpServers);
      return send({ id, result: { sessionId: "s" + process.pid, configOptions: [] } });
    case "session/resume":
      // Real agents save nothing before the first message.
      if (!existsSync(used)) return send({ id, error: { code: -32002, message: "No conversation found" } });
      await start(params.mcpServers);
      return send({ id, result: { configOptions: [] } });
    case "session/cancel":
      return cancelled?.("cancelled");
    case "session/prompt": {
      appendFileSync(used, "x");
      const text = params.prompt[0].text;
      const reply = text.startsWith("{") ? (call ? call(JSON.parse(text)) : "no tools") : text;
      const answer = await Promise.race([reply, new Promise((done) => { cancelled = done; })]);
      send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "m" + id, content: { type: "text", text: answer } } } });
      return send({ id, result: { stopReason: answer === "cancelled" ? "cancelled" : "end_turn" } });
    }
    default:
      if (id !== undefined) send({ id, error: { code: -32601, message: "nope" } });
  }
}).on("close", () => process.exit()); // the app is gone; a running child would keep this process alive
