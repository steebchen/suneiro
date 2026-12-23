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
// Like the real adapter, a new process starts from its own model and effort.
const picked = { model: "default", effort: "medium" };
const option = (id, category, values) => ({ id, category, type: "select", currentValue: picked[id], options: values.map((value) => ({ value, name: value })) });
// "default" is another model on another plan; the adapter names it in the description.
const plan = { models: ["default", "sonnet", "opus"], behind: "Sonnet", slow: 0, ...(() => { try { return JSON.parse(fs.readFileSync(path.join(home, "fake-plan.json"), "utf8")); } catch { return {}; } })() };
const models = () => ({ ...option("model", "model", plan.models), options: plan.models.map((value) => ({ value, name: value === "default" ? "Default (recommended)" : value[0].toUpperCase() + value.slice(1), description: value === "default" ? plan.behind : undefined })) });
const config = () => ({ configOptions: [models(), option("effort", "thought_level", ["medium", "max"])] });
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  const reply = (result) => send({ id, result });
  if (method === "initialize") return reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } });
  if (method === "session/new") {
    fs.writeFileSync(file("conversation"), "[]");
    return reply({ sessionId: "conversation", ...config() });
  }
  if (method === "session/resume") {
    fs.writeFileSync(path.join(home, "resumed-with.json"), JSON.stringify(params));
    return fs.existsSync(file(params.sessionId)) ? reply(config()) : send({ id, error: { code: -32002, message: "Resource not found" } });
  }
  if (method === "session/set_config_option") {
    picked[params.configId] = params.value;
    return void setTimeout(() => reply(config()), plan.slow);
  }
  if (method === "session/prompt") {
    fs.writeFileSync(path.join(home, "prompted-with.json"), JSON.stringify(picked));
    const said = [...JSON.parse(fs.readFileSync(file(params.sessionId), "utf8")), params.prompt[0].text];
    fs.writeFileSync(file(params.sessionId), JSON.stringify(said));
    // Like the real adapter: the message is kept, then the turn fails.
    const limit = path.join(home, "fake-limit.json");
    if (fs.existsSync(limit)) {
      const { info, message, kind } = JSON.parse(fs.readFileSync(limit, "utf8"));
      if (info) send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "usage_update", used: 1, size: 10, _meta: { "_claude/rateLimit": info } } } });
      return send({ id, error: { code: -32603, message: message ?? "Internal error: You've hit your limit · resets 1am", data: { errorKind: kind ?? "rate_limit" } } });
    }
    if (fs.existsSync(path.join(home, "fake-paid.json"))) {
      const info = { status: "allowed", isUsingOverage: true, rateLimitType: "five_hour", resetsAt: Math.floor(Date.now() / 1000) + 3600 };
      send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "usage_update", used: 1, size: 10, _meta: { "_claude/rateLimit": info } } } });
    }
    send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: email + " heard " + said.join(",") } } } });
    return reply({ stopReason: "end_turn" });
  }
  if (id !== undefined) reply({});
});
