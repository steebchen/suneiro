// Two fake agents for switching models mid-chat. Each keeps its conversations as files in the folder it runs in and
// answers with what it runs on: "<agent>:<model>:<effort>:<messages it knows>".
import fs from "node:fs";
import { spawn } from "node:child_process";
import readline from "node:readline";
const [name] = process.argv.slice(2);
const MODELS = { one: { small: ["low", "medium"], big: ["low", "medium", "high"] }, two: { other: ["low", "high"], plain: [] } }[name];
const now = { model: Object.keys(MODELS)[0], effort: "low", mode: "build" };
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const select = (id, category, values) => ({ id, category, type: "select", currentValue: now[id], options: values.map((value) => ({ value, name: value.toUpperCase() })) });
const config = () => ({ configOptions: [select("model", "model", Object.keys(MODELS)), select("mode", "mode", ["build", "plan"]), ...(MODELS[now.model].length ? [select("effort", "thought_level", MODELS[now.model])] : [])] });
const file = (id) => name + "-" + id + ".json";
let stop;
const waiting = new Map();
const ask = (method, params) => new Promise((done) => {
  const id = 1000 + waiting.size;
  waiting.set(id, done);
  send({ id, method, params });
});
// Says whether another one still runs in this folder, and takes a moment to end.
const mine = name + ".running";
for (const other of ["one.running", "two.running"]) if (other !== mine && fs.existsSync(other)) fs.writeFileSync("overlap", other);
fs.writeFileSync(mine, "");
process.on("SIGTERM", () => setTimeout(() => (fs.rmSync(mine, { force: true }), process.exit(0)), 200));
readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  const { id, method, params, result } = JSON.parse(line);
  if (!method) return waiting.get(id)?.(result);
  const reply = (result) => send({ id, result });
  const fail = (message) => send({ id, error: { code: -32000, message } });
  const say = (text) => send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
  if (method === "initialize" && fs.existsSync("slow-" + name)) await new Promise((done) => setTimeout(done, 600));
  if (method === "initialize") return fs.existsSync(name + "-broken") ? process.exit(1) : reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } });
  if (method === "session/new") return reply({ sessionId: name + Date.now(), ...config() });
  if (method === "session/resume") return fs.existsSync(file(params.sessionId)) ? reply(config()) : fail("no such conversation");
  if (method === "session/cancel") return stop?.("cancelled");
  if (method === "session/set_config_option") {
    if (params.configId === "model" && !MODELS[params.value]) return fail("no such model");
    now[params.configId] = params.value;
    if (!MODELS[now.model].includes(now.effort)) now.effort = MODELS[now.model][0];
    return reply(config());
  }
  if (method === "session/prompt") {
    const texts = params.prompt.map((b) => b.text);
    const known = fs.existsSync(file(params.sessionId)) ? JSON.parse(fs.readFileSync(file(params.sessionId), "utf8")) : [];
    if (texts.at(-1) === "fail") return fail("out of service");
    fs.writeFileSync(file(params.sessionId), JSON.stringify([...known, texts]));
    if (texts.at(-1) === "half, and its error first") {
      // The test takes its time with this one, so that the error is there before the rest is taken in.
      send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "usage_update", used: 7, size: 10 } } });
      say("half of it ");
      return fail("out of service");
    }
    if (texts.at(-1) === "half") {
      say("half of it ");
      return fail("out of service");
    }
    if (texts.at(-1) === "ask") {
      const codex = (more) => ({ _meta: { codex: more } });
      await ask("elicitation/create", { sessionId: params.sessionId, mode: "form", message: "Codex needs input", requestedSchema: { type: "object", required: ["colour", "key"], properties: {
        colour: { type: "string", title: "Which colour?", description: "Colour", oneOf: [{ const: "r", title: "Red" }, { const: "b", title: "Blue" }], ...codex({}) },
        colour_note: { type: "string", ...codex({ role: "user_note", questionId: "colour" }) },
        key: { type: "string", title: "Which key?", ...codex({ isSecret: true }) },
      } } });
    }
    if (texts.at(-1) === "permit") await ask("session/request_permission", { sessionId: params.sessionId, toolCall: { toolCallId: "p", title: "Delete the cache" }, options: [{ optionId: "y", name: "Yes, delete it", kind: "allow_once" }, { optionId: "n", name: "No, keep it", kind: "reject_once" }] });
    // In a process group of its own, as agents start their commands.
    if (texts.at(-1) === "serve") spawn(process.execPath, ["-e", 'setInterval(() => require("fs").appendFileSync("served", "."), 20)'], { detached: true, stdio: "ignore" });
    const ran = [name, now.model, now.effort, now.mode, known.length + 1].join(":");
    if (texts.at(-1) === "slow") {
      say("working ");
      setTimeout(() => send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "config_option_update", ...config() } } }), 350);
      const reason = await new Promise((done) => { stop = done; setTimeout(() => done("end_turn"), 700); });
      say([name, now.model, now.effort, now.mode, known.length + 1].join(":"));
      return reply({ stopReason: reason, usage: { inputTokens: 5, outputTokens: 5 } });
    }
    send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "usage_update", used: 1, size: 10, cost: { amount: known.length + 1, currency: "USD" } } } });
    say(ran);
    return reply({ stopReason: "end_turn" });
  }
  if (id !== undefined) reply({});
});
