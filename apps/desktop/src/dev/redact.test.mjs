import assert from "node:assert/strict";
import test from "node:test";
import { redact } from "../lib/redact.ts";
import { eventCause } from "../lib/taskFailure.ts";
import { LEAKY_ERROR } from "./fakePhantom.ts";

// Every key below is made up.
const shown = (message) => eventCause({ type: "turn_failed", taskId: "task", ts: "2026-12-01T10:00:00Z", payload: { message } }).failure.message.replace("The agent stopped with an error: ", "");

test("a failed turn shows no path, local address or key", () => {
  assert.equal(shown(LEAKY_ERROR), "Internal error: can't read [path], connect ECONNREFUSED [address] ([address]), key [key]");
  // The key is hidden before the text is cut to length, not cut in half.
  const long = shown(`${"word ".repeat(98)}sk-ant-api03-FAKEfake0123456789abcdef`);
  assert.doesNotMatch(long, /sk-|FAKE/);
});

test("paths, local addresses, hosts with ports, keys and tokens are hidden", () => {
  for (const [text, expected] of [
    ["ENOENT: no such file, open '/workspace/repo/My App/.env'", "ENOENT: no such file, open '[path]'"],
    ["at run (/home/agent/node_modules/x/index.js:12:3)", "at run ([path]:12:3)"],
    ["ENOENT:/etc/passwd.", "ENOENT:[path]."],
    ["cwd=/tmp, home ~/.claude/settings.json", "cwd=[path], home [path]"],
    ["see file:///Users/ada/x.log", "see [path]"],
    ["C:\\Users\\Ada\\key.pem is missing", "[path] is missing"],
    ["/Users/ada/Library/Application\\ Support/x failed", "[path] failed"],
    ["fetch http://localhost:3000/a?b=c.", "fetch [address]."],
    ["proxy http://169.254.169.254/latest and http://runner/health", "proxy [address] and [address]"],
    ["dial tcp 10.1.2.3: refused; 192.168.0.4, 172.20.0.1", "dial tcp [address]: refused; [address], [address]"],
    ["connect 203.0.113.9:443", "connect [address]"],
    ["connect ::1 or [::1]:8787 or [fd00::1]", "connect [address] or [address] or [address]"],
    ["getaddrinfo ENOTFOUND redis:6379, gateway.internal, api.example.com:8443", "getaddrinfo ENOTFOUND [address], [address], [address]"],
    ["postgres://admin:hunter2@db.example.com/app down", "[address] down"],
    ["Authorization: Bearer abc.def-123", "Authorization: [key]"],
    ["sent Bearer abcdef123456 twice", "sent Bearer [key] twice"],
    ["api_key=abc, ANTHROPIC_API_KEY=abcdefgh", "api_key=[key], ANTHROPIC_API_KEY=[key]"],
    ['{"token":"a1b2c3d4e5","password": "correct horse"}', '{"token":"[key]","password": "[key] horse"}'],
    ["https://api.example.com/v1?access_token=abc123&x=1", "https://api.example.com/v1?access_token=[key]&x=1"],
    ["ghs_0123456789abcdefABCD and AKIAABCDEFGHIJKLMNOP", "[key] and [key]"],
    ["jwt eyJhbGciOiJI.eyJzdWIiOiIx.c2lnbmF0dXJl", "jwt [key]"],
    ["value 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b", "value [key]"],
    ["value Zk3q_9Xb-7LmPz2-RtYw8-uVnQ4-sHgJ6", "value [key]"],
    ["-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY----- end", "[key] end"],
  ])
    assert.equal(redact(text), expected, text);
});

test("ordinary errors stay readable", () => {
  for (const text of [
    "Internal error: model gpt-cheap is overloaded, try again later",
    "model claude-sonnet-4-5-20250929 is not available",
    "anthropic.claude-3-5-sonnet-20241022-v2:0 was throttled; use llama3.1:70b",
    "src/app.ts:42:7 - error TS2304: Cannot find name 'x'",
    "apps/desktop/src/components/CloudTaskFailure.tsx:1042 and ./lib/a.ts",
    "HTTP 529: overloaded_error (request req_011CSHoEeqs5C35K2UUqR7Fy)",
    "POST /v1/messages failed with status:1006 at 12:30:45 on 2026-12-01T10:00:00Z",
    "See https://docs.example.com/errors/rate-limits#http-429.",
    "max_tokens: 4096, input tokens=200000, limit 1/2 and/or 5",
    "Unexpected token: unexpected end of JSON input",
    "Invalid API key: not configured",
    "Bearer authentication is required",
    "task 3f2504e0-4f89-41d3-9a0c-0305e82c3301 stopped",
    "reference is not a tree: 0123456789abcdef0123456789abcdef01234567",
    "version 10.28.1 of node:20 // use /compact",
    "<div>text</div> // comment",
  ])
    assert.equal(redact(text), text);
});

test("a huge error is handled quickly", () => {
  for (const text of ["a".repeat(1e6), "a-".repeat(5e5), "/a".repeat(5e5), "a:".repeat(5e5), "token".repeat(2e5), "a.".repeat(5e5)]) {
    const start = performance.now();
    redact(text);
    assert.ok(performance.now() - start < 1_000, text.slice(0, 6));
  }
});
