// Two fake agents for switching models mid-chat. Each keeps its conversations as files in the folder it runs in and
// answers with what it runs on: "<agent>:<model>:<effort>:<messages it knows>".
import fs from "node:fs";
import readline from "node:readline";
const [name] = process.argv.slice(2);
const MODELS = { one: { small: ["low", "medium"], big: ["low", "medium", "high"] }, two: { other: ["low", "high"], plain: [] } }[name];
const now = { model: Object.keys(MODELS)[0], effort: "low", mode: "build" };
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const select = (id, category, values) => ({ id, category, type: "select", currentValue: now[id], options: values.map((value) => ({ value, name: value.toUpperCase() })) });
const config = () => ({ configOptions: [select("model", "model", Object.keys(MODELS)), select("mode", "mode", ["build", "plan"]), ...(MODELS[now.model].length ? [select("effort", "thought_level", MODELS[now.model])] : [])] });
const file = (id) => name + "-" + id + ".json";
let stop;
readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  const { id, method, params } = JSON.parse(line);
  const reply = (result) => send({ id, result });
  const fail = (message) => send({ id, error: { code: -32000, message } });
  const say = (text) => send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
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
    const ran = [name, now.model, now.effort, now.mode, known.length + 1].join(":");
    if (texts.at(-1) === "slow") {
      say("working ");
      const reason = await new Promise((done) => { stop = done; setTimeout(() => done("end_turn"), 700); });
      say([name, now.model, now.effort, now.mode, known.length + 1].join(":"));
      return reply({ stopReason: reason });
    }
    send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "usage_update", used: 1, size: 10, cost: { amount: known.length + 1, currency: "USD" } } } });
    say(ran);
    return reply({ stopReason: "end_turn" });
  }
  if (id !== undefined) reply({});
});
