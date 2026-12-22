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
if (args === "auth logout") {
  if (fs.existsSync(path.join(home, "logout-fails"))) process.exit(1);
  fs.rmSync(login, { force: true });
  process.exit(0);
}
console.error("unexpected arguments: " + args);
process.exit(2);
