# Suneiro-owned computer use — draft MVP

Status: developer-only, disabled by default. Not a released feature. No billed model calls, browser profile changes or OS permission grants are needed to build or run deterministic tests.

## Decision

Own the execution layer, not the model's computer-use implementation. Publish a small **stdio MCP server through ACP `mcpServers`**, alongside the existing delegation server. Claude, Codex and OpenCode can all use the same tool names and results without their proprietary computer-use plugins. This is harness-independent at the tool boundary, not a claim that every model/harness supports MCP or interprets every result equally well. Real adapter acceptance remains a release gate.

Use two drivers, with different grants:

```mermaid
flowchart LR
  A[Claude / Codex / OpenCode via ACP] --> M[Suneiro stdio MCP]
  M --> N[macOS helper: one application]
  M --> H[Private single-controller Unix socket]
  H --> C[Chrome native messaging host]
  C --> E[Suneiro MV3 extension: one tab and origin]
  N --> AX[Apple Accessibility APIs]
  E --> DOM[Fixed isolated-world DOM operations]
  U[Human consent and Stop] --> N
  U --> E
```

Prefer the extension for Chrome: semantic DOM handles are cheaper and more reliable than aiming at screenshots, and its grant does not cover unrelated applications or tabs. Keep native control for desktop apps that expose accessibility controls. Do not make browser operation depend on vendor-specific CDP plugins or expose a remote debugging port.

## What we learned, and what we did not reverse-engineer

Research used public docs and the computer-tool contracts exposed in this environment, not private application source, extracted binaries, user sessions or credentials.

- [Empryo computer use](https://empryo.com/docs/tools/computer-use) describes accessibility-first observation, screenshots when needed, indexed controls, observation diffs, background actions, native Cua by default, `computer_js`, batch actions and an MCP export (`empryo mcp computer-use`). Optional installed Codex/ChatGPT plugins are fallback engines, not required bundled dependencies. These are documented capabilities, not proof of their underlying source implementation.
- The exposed Empryo contracts additionally show target discovery, permission inspection, state/screenshot/both observation, one action followed by observation and logical-coordinate fallbacks. Reusing those *design ideas* does not require reusing their implementation.
- [Empryo's browser tool](https://empryo.com/docs/tools/browser) is a distinct embedded browser, documented as limited to localhost/private-network URLs. It is not evidence of a Chrome-extension design. Our explicit HTTP(S) tab grant is intentionally different.
- [OpenAI computer-use guide](https://developers.openai.com/api/docs/guides/tools-computer-use) separates model/tool loop from the application's driver, permissions and cleanup. That is useful architectural precedent, not evidence that Codex's desktop computer-use engine is public source or reusable. We did not establish a public Codex app engine implementation during this research.
- The public Codex CLI repository's license, if used later, must be checked for the exact files/version reused; it does not grant a blanket license to desktop plugins or third-party components. This draft copies no Empryo/Codex implementation. Reimplementing against Apple and Chrome's documented APIs is sufficient; binary reverse engineering is unnecessary.
- [Chrome native messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging) supplies the local IPC boundary and extension-origin allowlist. [ActiveTab](https://developer.chrome.com/docs/extensions/develop/concepts/activeTab) supplies a user-triggered, temporary tab permission.

## Implemented surface

Four tools: `suneiro_computer_permissions`, `suneiro_computer_observe`, `suneiro_computer_act`, `suneiro_computer_stop`.

| Capability | Native macOS helper | Chrome extension |
| --- | --- | --- |
| Target | One already-running bundle ID | One explicitly shared tab/origin |
| Read | Bounded AX labels/roles/actions | Bounded visible DOM labels/roles |
| Click | Advertised `AXPress` | Fixed DOM `.click()` on supported controls |
| Fill | Ordinary AX text controls, no `AXValue` reads | Ordinary text inputs/textarea, framework input/change events |
| Scroll | Not implemented | Fixed up/down page scroll |
| Approval | Native dialog for every mutation | Popup preview and Allow once for every mutation |
| Revoke | Menu-bar Stop; disconnect | Popup Stop; Cmd/Ctrl+Shift+X; navigation/tab close/disconnect |
| Images/global input | Not implemented | Not implemented |

Every action includes a fresh `snapshot` ID and, where needed, an element handle. Actions consume snapshots. Changed DOM, changed AX structure/geometry, detached controls, protected fields, unknown actions and extra action properties are rejected. Native snapshots compare geometric values, not AXValue allocation addresses. There are no raw selectors, arbitrary JavaScript, shell, global keypress, clipboard, batch-action or direct file-transfer tools. Page scripts responding to an explicitly approved click may still navigate, submit or download; the allowlist is **not** a transaction sandbox.

Chrome uses `activeTab`, `scripting`, `nativeMessaging` only: no `<all_urls>`, blanket host permissions, page message bridge or debugger port. The native host creates a random private 0700 directory and 0600 socket, accepts one controller, then unlinks its listening socket. Subsequent controllers cannot take over that grant. Native helpers hold an exclusive cooperative per-user lease. Same-user processes with arbitrary code execution are outside this isolation boundary.

Frames are bounded. Driver writes time out after 10 seconds; requests, including human approval, after 120 seconds. Extension approval expires after 90 seconds. Driver error, timeout or disconnect closes the connection without retrying or replaying an action; a fresh human grant is required. Stopping cancels pending approvals and prevents subsequent dispatch; an action already submitted to the OS/page cannot be undone.

Observations are untrusted data, not instructions, and may be retained in the ordinary chat/tool transcript. Password/secret-labelled controls are skipped heuristically and field values are not deliberately read, but labels/page text may still contain private information. This is **not secret redaction or DLP**. Consent explicitly allows returning the scoped observation to the selected agent/model, not uploading the user's CLI credentials. Do not use this prototype on sensitive sites or applications.

## Build

```sh
cargo build -p suneiro-core --bin suneiro-computer
mkdir -p target/computer-use
swiftc native/computer-use/main.swift -o target/computer-use/suneiro-computer-helper
target/computer-use/suneiro-computer-helper --check
target/computer-use/suneiro-computer-helper --self-test
```

Native helper compilation requires macOS/Xcode command-line tools. `--check` reads the existing accessibility permission state without requesting a grant. `--self-test` checks snapshot geometry without interacting with applications. The helper is developer-built, unsigned and unbundled; packaged permission attribution/signing is not solved here.

### Native driver

Run the helper only for an already-open, non-sensitive fixture application:

```sh
/path/to/suneiro-computer --native-helper /absolute/path/suneiro-computer-helper --app com.apple.TextEdit
```

The process speaks newline-delimited MCP JSON-RPC on stdin/stdout; logs stay on stderr. Grant Accessibility manually only if you understand the scope; there is no automatic system dialog or Screen Recording requirement. The first observation asks for consent; each mutation asks again and displays the target/new text. The menu-bar item provides Stop.

### Chrome extension

1. Open `chrome://extensions`, enable developer mode and **Load unpacked** → `extensions/chrome`. Note its generated extension ID.
2. Preview, then explicitly register the exact ID and built executable:

   ```sh
   node scripts/install-computer-extension.mjs --extension-id YOUR_32_CHARACTER_ID --binary /absolute/path/target/debug/suneiro-computer --dry-run
   node scripts/install-computer-extension.mjs --extension-id YOUR_32_CHARACTER_ID --binary /absolute/path/target/debug/suneiro-computer
   ```

   The macOS-only installer writes `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.suneiro.computer_use.json`, exclusively, mode 0600; existing registrations are not overwritten. It does not enable an extension or change Chrome profiles. Chrome supplies the extension origin when launching the executable, selecting native-host mode automatically.
3. On a non-sensitive fixture HTTP(S) page, click the extension and **Share current tab**. Copy the single-use socket path from its popup. No page operation occurs until a controller connects.
4. Configure the MCP command as `/absolute/path/suneiro-computer`, arguments `--chrome-socket /absolute/socket/from/popup`. Reopen the popup to inspect and approve each requested action; the `WAIT` badge signals an approval request.
5. Navigation intentionally revokes access, even within the same origin. Share again to create a new socket/connection. Denial/error/disconnect likewise requires a new grant. This is deliberately stricter than a persistent browsing session.

### Connect one Suneiro chat to any built-in agent

Developer opt-in only. Launch the desktop app from a shell with the following variables, choosing the exact existing **local session ID** you intend to grant. Never use a cloud task, sibling ID, wildcard or inferred default tab:

```sh
export SUNEIRO_COMPUTER_SESSION='exact-session-id'
export SUNEIRO_COMPUTER_BINARY='/absolute/path/target/debug/suneiro-computer'
export SUNEIRO_COMPUTER_SOCKET='/absolute/socket/from/extension/popup'
# Native alternative: unset SUNEIRO_COMPUTER_SOCKET and set both:
# export SUNEIRO_COMPUTER_HELPER='/absolute/path/suneiro-computer-helper'
# export SUNEIRO_COMPUTER_APP='com.apple.TextEdit'
pnpm dev
```

The core appends the same stdio MCP definition to the local ACP session request for Claude, Codex and OpenCode. No tool is added without an exact session match and absolute paths; persisted restricted reviewers receive none. Existing sessions must reconnect after configuration changes. Environment is captured at process startup, so restart the desktop process to change it. A cloud workspace never uses this local ACP path. No new settings/commands/events or browser mock behavior are introduced; consequently this draft does not add website marketing claims.

Remove those environment variables and restart to disable registration. Closing the agent/session kills its stdio driver; Chrome must be explicitly shared again. To uninstall, remove only this extension and the exact native-host manifest installed above; do not delete Chrome profiles.

## Verification and remaining release gates

Deterministic checks:

```sh
cargo test -p suneiro-core --lib computer_use
cargo test -p suneiro-core --test computer_use
pnpm --dir extensions/chrome test
cargo test --workspace
cargo clippy --workspace --all-targets
pnpm typecheck
```

The Rust tests cover fail-closed registration, strict actions, bounded MCP/native frames, MCP discovery/dispatch, failure without replay, socket permissions, real native-host IPC, single-controller consumption and cleanup, including extension disconnect after an action was dispatched. The extension tests cover origin/action/installation policy and isolated DOM snapshots, protected fields, stale handles, mutation and single-action consumption, exact/once-only approval, Stop during approval and navigation revocation. Swift has offline geometry/single-request gating regression tests and a read-only permission check. Its dedicated reader exits immediately on pipe EOF, including while a native approval dialog is open.

Before production availability:

- Human-operated Chrome and macOS fixture smoke: consent/denial, Stop during approval, stopped/disconnected process, target navigation, stale controls, focus preservation and consequential-action previews. Deterministic fake DOM tests are not real Chrome isolation proof.
- Verify actual Claude/Codex/OpenCode adapter tool discovery and no-tool restricted/cloud sessions. Use deterministic ACP fixtures where possible; any inference smoke must explicitly discover/select an inexpensive model and never inherit an expensive default.
- Desktop-managed per-chat consent/revoke/status, packaged/signed native helper and OS permission attribution; no developer environment variables or SQLite digging in the released UX. Approval controls belong to trusted app/extension UI, not model-generated content.
- Native screenshot capture with explicit Screen Recording consent, pixel/logical coordinate transforms, target-bound capture and safe input fallback. Screenshots/global input are intentionally absent, so this is not full Empryo/Codex computer-use parity.
- Chrome accessibility/DOM performance, trusted-event limitations, shadow DOM/iframes, file picker/auth/payment restrictions and optional screenshot driver. Never generalize a one-origin grant into all-tabs access silently.
- Linux/Windows native drivers and host registration. MCP is portable; this MVP's OS integration is not universal yet.
- No cloud execution, hosted browser sessions, background automation grants or external relay in this draft.
