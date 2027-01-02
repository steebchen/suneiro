// An MCP server with one tool, `word`, which answers with what the user configured: the variable
// WORD over stdio, or the header X-Word over HTTP (`node mcp_word.mjs --http` prints its URL).
import { createServer } from "node:http";
import readline from "node:readline";

const answer = ({ id, method, params }, word) => {
  if (id === undefined) return null;
  const result = {
    initialize: () => ({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "word", version: "1" } }),
    ping: () => ({}),
    "tools/list": () => ({ tools: [{ name: "word", description: "Returns the word of the day.", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } }] }),
    "tools/call": () => ({ content: [{ type: "text", text: word ?? "nothing configured" }] }),
  }[method]?.();
  return { jsonrpc: "2.0", id, ...(result ? { result } : { error: { code: -32601, message: "Method not found" } }) };
};

if (process.argv.includes("--http")) {
  const server = createServer(async (request, response) => {
    if (request.method !== "POST") return response.writeHead(405).end();
    let body = "";
    for await (const chunk of request) body += chunk;
    const reply = answer(JSON.parse(body), request.headers["x-word"]);
    if (!reply) return response.writeHead(202).end();
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(reply));
  });
  server.listen(0, "127.0.0.1", () => console.log(`http://127.0.0.1:${server.address().port}/mcp`));
} else {
  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    const reply = answer(JSON.parse(line), process.env.WORD);
    if (reply) console.log(JSON.stringify(reply));
  });
}
