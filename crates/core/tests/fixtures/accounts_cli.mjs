#!/usr/bin/env node
// Fake provider CLI for account tests: a login is a file in the configuration
// directory, like the real CLI's one login per CLAUDE_CONFIG_DIR.
import fs from "node:fs";
import path from "node:path";
const home = process.env.CLAUDE_CONFIG_DIR ?? path.join(path.dirname(process.argv[1]), "own");
const login = path.join(home, "fake-login.json");
const args = process.argv.slice(2).join(" ");
const read = () => { try { return JSON.parse(fs.readFileSync(login, "utf8")); } catch { return null; } };
if (args === "auth status --json") {
  const now = read();
  console.log(JSON.stringify(now ? { loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", orgId: "org", ...now } : { loggedIn: false, authMethod: "none" }));
  process.exit(now ? 0 : 1);
}
if (args.startsWith("-p --input-format stream-json")) {
  // The real CLI's control protocol: one JSON answer per request.
  const readline = await import("node:readline");
  for await (const line of readline.createInterface({ input: process.stdin })) {
    const { request_id, request } = JSON.parse(line);
    let response = {};
    if (request.subtype === "get_usage") {
      fs.appendFileSync(path.join(home, "usage-reads"), "x");
      try { response = JSON.parse(fs.readFileSync(path.join(home, "fake-usage.json"), "utf8")); } catch { response = { rate_limits_available: true, rate_limits: null }; }
    }
    console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id, response } }));
  }
  process.exit(0);
}
if (args === "auth logout") {
  if (fs.existsSync(path.join(home, "logout-fails"))) process.exit(1);
  fs.rmSync(login, { force: true });
  process.exit(0);
}
console.error("unexpected arguments: " + args);
process.exit(2);
