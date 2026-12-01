# Computer use (developer MVP)

Status: developer-only, off by default, macOS only. Not a released feature and not offered in the app UI. Nothing in this branch talks to a cloud backend.

## Why Suneiro owns it

Claude Code, Codex and OpenCode each have (or lack) their own computer-use plugins. Suneiro instead publishes one small **stdio MCP server through ACP `mcpServers`**, next to the delegation server, so every built-in agent gets the same four tools, the same consent and the same Stop. This follows OpenAI's guidance for integrators: "If you already expose UI operations through function calling or remote MCP tools, you can keep that interface" and "You provide the environment and execute the model's requests" ([OpenAI computer use guide](https://developers.openai.com/api/docs/guides/tools-computer-use)). Empryo exports its tools the same way (`empryo mcp computer-use` "publishes the same computer-use tools as an MCP server", [Empryo docs](https://empryo.com/docs/tools/computer-use)). Whether a given adapter actually surfaces MCP tools to its model is a release gate, not a claim.

```mermaid
flowchart LR
  A[Claude / Codex / OpenCode via ACP] --> M[suneiro-computer stdio MCP]
  M --> N[Swift helper: one macOS app]
  M --> S[stable per-user Unix socket]
  S --> H[Chrome native-messaging host]
  H --> E[MV3 extension: one shared tab]
  U[Human: approve each action, Stop] --> N & E
```

Two drivers: the Chrome extension (DOM handles are cheaper and sturdier than screenshots, and a grant covers one tab, not the screen) and a macOS Accessibility helper for one native app. No Chrome debugging port, no vendor plugins, no copied Empryo/Codex code: everything is built on Apple's AX and Chrome's [native messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging) / [activeTab](https://developer.chrome.com/docs/extensions/develop/concepts/activeTab) APIs.

## What Empryo and Codex do that we don't (yet)

| Capability | Empryo / Codex (documented) | Suneiro MVP |
| --- | --- | --- |
| Screenshots | Empryo: "Screenshots only when needed, for visual checks or when an app exposes no accessibility tree." ChatGPT/Codex: "can view screen content, take screenshots" and needs Screen Recording | None; no Screen Recording |
| Coordinate input | Empryo "only falls back to clicking at screen coordinates when there's no better option" | None; semantic handles only |
| Background input | Empryo's Cua Driver "clicks and types in the background. Your cursor stays put"; Codex on macOS: "running a scoped task in the background" | Chrome DOM actions don't move the cursor; native approval alerts take focus |
| Batches / scripting | Empryo `computer_batch`, `computer_js` ("Write a short script against the screen") | One action per call, no scripts |
| Workflows | Empryo `/computer teach` "Record a workflow by doing it yourself" | None |
| Browser profiles | Empryo: "Load the extension in each Chrome profile … They all connect together" | One profile, one tab, one controller |
| Targets | Empryo: displays, app windows, browser tabs; Codex: "Any App" plus "Always-allowed apps" | One tab or one app per grant, no remembered approvals |
| Setup | Empryo "on by default", in-app setup; Codex: Settings → Computer use | Environment variables + manual install |

Both products steer away from the same targets we block: Codex "can't automate terminal apps or ChatGPT itself, since automating them could bypass ChatGPT security policies" ([ChatGPT docs](https://learn.chatgpt.com/docs/computer-use)).

## Implemented surface

Tools: `suneiro_computer_permissions` and `suneiro_computer_observe` (read-only), `suneiro_computer_act` (destructive: `click`, `fill` ≤ 8192 chars, `scroll` up/down), `suneiro_computer_stop`. Every act names a fresh `snapshot` and, except scroll, an `element` handle from it.

| | Chrome extension | macOS helper |
| --- | --- | --- |
| Target | One tab the user shared from the popup; its origin | One running bundle ID (exactly one instance, bound to its pid) |
| Observe | Visible DOM controls (≤ 400), no field values | AX tree (depth 25, ≤ 200 children per node, ≤ 400 controls), never `AXValue` |
| Click / fill | Same-origin links and buttons; text inputs/textarea | Advertised `AXPress`; editable text controls |
| Scroll | Page up/down | Not implemented |
| Approval | Popup preview (badge `WAIT`); Allow arms after 1 s, needs the exact nonce, expires after 45 s | Native alert for the first observe and every action; "Deny and stop" is the default (Return/Escape), Allow enables after 1 s, auto-denies after 45 s |
| Revoke | Popup Stop, Cmd/Ctrl+Shift+X, navigation, origin/document change, tab close/replace, service-worker restart, disconnect | Menu-bar "Suneiro CUA" → Stop, target quits/relaunches, EOF |

A same-origin SPA URL change keeps the Chrome grant but invalidates handles; a real navigation ends it. After a service-worker restart the popup reports sharing stopped and nothing resumes.

Driver errors are `{"error": string, "recoverable": bool}`. Recoverable ones (stale snapshot, changed/unknown element, unsupported control, a policy refusal) keep the grant: observe again. Anything else (denial, approval timeout, navigation, app gone, a second concurrent request, malformed reply, 55 s request deadline, disconnect, `stop`) closes the driver, which also withdraws a pending approval. Nothing is ever retried or replayed. After a close, Chrome mode reconnects only if the user shares a tab again; native mode needs a new agent session.

## Security model

Layers: an exact-session grant (below); `SUNEIRO_COMPUTER_*` is stripped from every process Suneiro spawns, so agents, terminals and scripts never inherit it; persisted restricted reviewers get no tools; one target per grant; a human approves every mutation in UI the model cannot draw (extension popup, native alert); observations are labelled untrusted data. The extension (Chrome 116+) asks only for `activeTab`, `scripting`, `nativeMessaging` and `storage` (session marker only; no host permissions, no debugger) and runs fixed functions in Chrome's isolated world. Clicks on cross-origin links, `target=_blank`, downloads, `file:` URLs and submit buttons whose form posts cross-origin or into a new window are refused. The helper refuses System Settings, terminals (Terminal, iTerm2, Warp), Script Editor, Automator, Shortcuts, Keychain Access, SecurityAgent, loginwindow, password managers (any bundle ID containing `password`, plus 1Password/Bitwarden), Suneiro and its own bundle.

Known limits — read these before granting anything:

- **Accessibility is attributed to the responsible (launching) app.** Launched from `pnpm dev`, the helper's AX trust belongs to your terminal; inside a packaged build it would belong to Suneiro. Any process under that app, including an agent's own shell, can then drive every app through AX without our approvals. Never grant Accessibility to Terminal, iTerm2 or Suneiro.app on a machine you care about; use a throwaway macOS user or VM and revoke the grant afterwards. A separately signed helper app (as Empryo does: "permissions belong to CuaDriver.app") is the fix, not built yet.
- **Same-user processes can reach the socket.** The 0700 directory stops other users, not your own processes. The first local process to connect after a share becomes the controller (later ones are refused); it still needs your per-action approval.
- **Previews contain page/app-provided text.** Visible text, `aria-label`, title, label, placeholder and AX names sit under "Text provided by the page" (or "text provided by the app"), but a page can label a Pay button "Cancel". Trust the extension-built lines above it: origin, "Opens link <URL>" and "Submits form to <METHOD> <URL>".
- **An approved click is not a sandbox.** Page scripts may navigate, submit or fetch in response; a submitted action cannot be undone by Stop. As ChatGPT's docs put it, "sites may treat approved clicks, form submissions, and signed-in actions as coming from your account".
- **Observations go to the model provider.** Secret-looking fields are skipped heuristically and values aren't read, but page/app text may still be private. This is not DLP; use fixture pages and apps only.

## Setup (developer)

Paths are relative to the repo root; use absolute paths where shown.

1. Build the MCP server / native host and the helper:

   ```sh
   cargo build -p suneiro-core --bin suneiro-computer
   swiftc -O native/computer-use/main.swift -o target/debug/suneiro-computer-helper
   target/debug/suneiro-computer-helper --check   # read-only AX state, requests nothing
   ```

2. **Chrome.** Open `chrome://extensions`, enable Developer mode, **Load unpacked** → `extensions/chrome`, and note the 32-character ID. Register the native host (preview with `--dry-run` first; it refuses to overwrite an existing manifest and never touches Chrome profiles):

   ```sh
   node scripts/install-computer-extension.mjs --extension-id <ID> --binary "$PWD/target/debug/suneiro-computer"
   ```

   This writes `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.suneiro.computer_use.json` (mode 0600). On a fixture HTTP(S) page, open the extension popup and click **Share current tab**; it shows the socket path and "Connected; waiting for agent". The host binds the stable socket `<TMPDIR>/sncu-<uid>/chrome.sock` (or `/tmp/sncu-<uid>/chrome.sock` when `TMPDIR` is too long for a socket path), so the MCP server finds it without configuration and re-sharing later needs no app restart. Only one host runs at a time.

3. **Native app (alternative).** Grant Accessibility only under the limits above, and open exactly one instance of a non-sensitive fixture app (e.g. TextEdit).

4. **Bind one chat.** Find the local session ID (`sqlite3 ~/Library/Application\ Support/com.suneiro.desktop/suneiro.sqlite 'select id, title from sessions'`), then start the app from that shell. Export these only for this launch, never in shell rc files, since login-shell values count as a grant too:

   ```sh
   export SUNEIRO_COMPUTER_SESSION='<exact session id>'
   export SUNEIRO_COMPUTER_BINARY="$PWD/target/debug/suneiro-computer"   # optional; default: the app's own executable with --suneiro-computer-mcp
   # Chrome is the default driver. For the native helper instead:
   # export SUNEIRO_COMPUTER_HELPER="$PWD/target/debug/suneiro-computer-helper"
   # export SUNEIRO_COMPUTER_APP=com.apple.TextEdit
   pnpm dev
   ```

   `SUNEIRO_COMPUTER_SOCKET` overrides the Chrome socket path (use it only if your shell's `TMPDIR` differs from Chrome's and the agent reports no shared tab at the expected path) and `SUNEIRO_COMPUTER_RUNTIME_DIR` its base directory (tests only). Only the matching session gets the `suneiro-computer` server, on its next ACP connect. The server starts without a driver and connects on the first tool call.

5. Ask the agent to observe, then act. Approve each request in the popup (badge `WAIT`) or the native alert.

Disable by quitting and relaunching without the variables. Uninstall by removing the extension and the host manifest above.

Standalone use (any MCP client): `suneiro-computer --chrome`, `--chrome-socket /abs/chrome.sock`, or `--native-helper /abs/helper --app <bundle id>`; `--native-host` (or a `chrome-extension://` first argument) runs the Chrome host. The desktop executable accepts the same after `--suneiro-computer-mcp`.

## Tests

No browser, Accessibility grant or model call is needed; CI runs these in `.github/workflows/computer-use.yml`.

```sh
cargo test -p suneiro-core --lib computer_use
cargo test -p suneiro-core --test computer_use
(cd extensions/chrome && node --test *.test.mjs)
swiftc -warnings-as-errors native/computer-use/main.swift -o /tmp/sncu && /tmp/sncu --self-test
```

The Rust tests cover grant binding, the JSON-RPC surface (cancellation, malformed frames), the driver contract and the real native-host socket path with a fake extension; the extension tests cover origin/action policy, DOM snapshots, previews, approval expiry and revocation; the Swift self-test covers sanitising, the blocklist, geometry comparison and frame limits.

## Before any public release

- Desktop consent UI: per-chat enable/revoke/status instead of environment variables and SQLite lookups.
- Signed, separately bundled helper with its own TCC identity; Chrome Web Store listing and in-app host registration.
- Human smoke on real Chrome and macOS fixtures, and verified tool discovery in the Claude, Codex and OpenCode adapters (inexpensive models only).
- Optional screenshots/coordinates with explicit Screen Recording consent; Linux and Windows drivers.
