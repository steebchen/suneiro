// Fake agent for account tests. Like Claude Code it keeps conversations in the
// configuration directory's `projects`, so resuming on another account only
// works when that directory is shared.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
const home = process.env.CLAUDE_CONFIG_DIR ?? process.argv[2];
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const file = (id) => path.join(home, "projects", id + ".json");
const email = JSON.parse(fs.readFileSync(path.join(home, "fake-login.json"), "utf8")).email;
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  const reply = (result) => send({ id, result });
  if (method === "initialize") return reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } });
  if (method === "session/new") {
    fs.writeFileSync(file("conversation"), "[]");
    return reply({ sessionId: "conversation" });
  }
  if (method === "session/resume") {
    return fs.existsSync(file(params.sessionId)) ? reply({}) : send({ id, error: { code: -32002, message: "Resource not found" } });
  }
  if (method === "session/prompt") {
    const said = [...JSON.parse(fs.readFileSync(file(params.sessionId), "utf8")), params.prompt[0].text];
    fs.writeFileSync(file(params.sessionId), JSON.stringify(said));
    send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: email + " heard " + said.join(",") } } } });
    return reply({ stopReason: "end_turn" });
  }
  if (id !== undefined) reply({});
});
