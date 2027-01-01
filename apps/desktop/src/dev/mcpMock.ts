import type { AgentMcpServers, McpServer, McpServerInput } from "../lib/api";

/** MCP servers in the browser preview. Like the core, it never gives back an address or a value. */
export function mockMcp() {
  let servers: McpServer[] = [
    { id: "m1", name: "docs", kind: "http", target: "https://mcp.example.com", values: ["Authorization"], enabled: true },
    { id: "m2", name: "database", kind: "command", target: "npx", values: ["DATABASE_URL"], enabled: false },
  ];
  const own: AgentMcpServers[] = [
    { agent: "claude", unreadable: [], servers: [
      { name: "context7", kind: "http", target: "https://mcp.context7.com", repo: null, enabled: true },
      { name: "playwright", kind: "command", target: "npx", repo: "suneiro", enabled: true },
    ] },
    { agent: "codex", unreadable: [], servers: [{ name: "node_repl", kind: "command", target: "node", repo: null, enabled: false }] },
    { agent: "opencode", unreadable: [], servers: [] },
  ];
  return {
    mcp_servers: () => servers,
    save_mcp_server: ({ server: s }: { server: McpServerInput }) => {
      const old = servers.find((x) => x.id === s.id);
      if (servers.some((x) => x !== old && x.name === s.name)) throw `there is already an MCP server named ${s.name}`;
      const target = s.address ? (s.kind === "http" ? new URL(s.address).origin : s.address.split(" ")[0]) : old!.target;
      const next = { id: old?.id ?? crypto.randomUUID(), name: s.name, kind: s.kind, target, values: Object.keys(s.values), enabled: old?.enabled ?? true };
      return (servers = old ? servers.map((x) => (x === old ? next : x)) : [...servers, next]);
    },
    enable_mcp_server: ({ id, enabled }: { id: string; enabled: boolean }) => (servers = servers.map((x) => (x.id === id ? { ...x, enabled } : x))),
    remove_mcp_server: ({ id }: { id: string }) => (servers = servers.filter((x) => x.id !== id)),
    agent_mcp_servers: () => own,
  };
}
