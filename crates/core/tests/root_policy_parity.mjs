// Decides generated cases with the cloud's copy of Root's policy (see root_policy_parity.rs).
import { readFileSync } from "node:fs";
import { decide, scope } from "../../../apps/desktop/src/dev/rootPolicy.ts";

const out = readFileSync(process.argv[2], "utf8").trimEnd().split("\n").map((line) => {
  const c = JSON.parse(line);
  const names = c.names.map(([name, id]) => ({ name, id }));
  if (!c.tool) return [...new Set(scope(c.user, names))].sort().join(",");
  const origin = c.note ? { projects: [] } : { user: c.user, at: 10, spent: c.spent };
  const got = decide(origin, { ...c, target: c.target }, names, [c.user]);
  return got.kind === "allow" ? "allow" : `${got.kind} ${got.reason}`;
});
process.stdout.write(JSON.stringify(out));
