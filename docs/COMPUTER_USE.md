# Chrome in a chat

A chat can read one Chrome tab the user shares and act in it, with the user approving every action. It works the same with Claude Code, Codex and OpenCode, on the Mac, in Google Chrome.

Status: built and proven locally. Release builds offer it with [the extension from the Chrome Web Store](https://chromewebstore.google.com/detail/klejncpipagdmepgngpeklbmhmkjkbfg) (`EXTENSION_URL` in `computer_use/bridge.rs`); debug builds also accept the id of the one in this repository. Store version 1.0.0 has a gap: the shortcut can miss a share that is just starting. Version 1.0.1 fixes that, and the app refuses older ones (`MIN_EXTENSION_VERSION`), so 1.0.1 has to be in the store before an app with this check is released.

## What it does and doesn't do

| The agent can | The agent can't |
| --- | --- |
| Read the visible text and controls of the shared site | See images, layout or colours: there are no screenshots |
| Click links and buttons, open menus | Reach other tabs, other sites or frames inside the page |
| Fill text fields, choose options, press Enter or Escape, scroll | Read or fill password and similar fields |
| Go on after a page load on the same site | Upload, download, run scripts, use the clipboard |

It doesn't work in other browsers, in Cloud chats, on Windows or Linux, or in Mac apps.

## How the user turns it on

1. **In the chat:** Chrome, then Turn on Chrome. The question says what the agent gets. One chat at a time; the switch is never saved, so it is off after a restart. The agent gets its tools with the next message, because agents only take tools when they start.
2. **In Chrome:** open the page, click the Suneiro extension, Share this tab. The extension names the chat it goes to.
3. **Every action** opens a question in Chrome: what will be done, the text or option, where a form or link goes, and apart from that what the page calls the element. Allow works after 1 second; without an answer nothing runs after 45 seconds.

The chat shows the shared site, "Waiting for your approval in Chrome" and Stop. Stop works at any moment, also during an approval (for an action you already allowed, see the limits), and so do Stop sharing and Cmd/Ctrl+Shift+X in Chrome, stopping the agent's turn, closing the chat and quitting.

| Event | Tab stays shared | Switch stays on |
| --- | --- | --- |
| Don't allow, or no answer in 45 s | yes | yes |
| Page changed during the approval | yes, the question is withdrawn | yes |
| Page load on the same site | yes, the agent has to look again | yes |
| Other site, tab closed, Stop sharing | no | yes |
| Turn stopped during an approval | no | yes |
| Stop in the chat, chat closed, switch moved, app quit | no | no |

## How it works

```mermaid
flowchart LR
  A[Agent of the chat] -->|starts, stdio MCP| M["app executable --suneiro-computer-mcp"]
  M -->|token, works once| B[Running app: bridge.rs]
  C[Extension: worker.mjs] -->|native messaging| H[app executable, started by Chrome]
  H --> B
  C -->|fixed functions| T[Shared tab: dom.mjs]
```

- `bridge.rs` is the only path between an agent and the tab. Its socket (`<user temp>/sncu-<uid>/<app>.sock`, folder 0700) exists only while a switch is on.
- Requests go one at a time and are never repeated. If an answer doesn't come, the agent is told that the outcome is unknown.
- An action names a snapshot and an element from it. The extension checks the live page before asking, every 500 ms while it waits, and right before acting: same document, same elements, text, targets and field values as observed. Animations don't count as a change, unless they show or hide something.
- An action runs within 2 seconds of Allow, and within 50 seconds of the request, or not at all. The page checks that itself, because Chrome keeps a script for a busy page and runs it later. It checks again before every step: if the page opens a dialog in between, the action stops there.
- Enter on a link or button is a click on it, under the same rules. Enter in a field presses the first submit button that belongs to its form.
- If the page points a link or form elsewhere during the action, it isn't followed.
- Turning the switch on writes `com.suneiro.computer_use.json` into Chrome's `NativeMessagingHosts` folder, for the ids in `EXTENSION_IDS` only. The host checks the origin Chrome passes against the same list before it does anything else.
- The extension names its version with the page. If it is missing, malformed or older than `MIN_EXTENSION_VERSION`, the app refuses before anything is shared, and the extension shows how to update. That is about compatibility: any program can claim a version.

## Security

- **One way in on Suneiro's side.** The agent gets the token over ACP, not in its environment, and its MCP server uses it up before the agent can run anything. A copy is useless. On macOS both ends also check that the other process is this app's executable. `SUNEIRO_COMPUTER_*` is removed from every process Suneiro starts. Root, restricted reviewers and Cloud chats are refused.
- **Pages are data.** Page text is marked untrusted for the agent. The question in Chrome keeps the page's own labels apart from what the extension knows, because a page can call a Pay button "Cancel".
- **Permissions of the extension:** `activeTab`, `scripting`, `nativeMessaging`, `storage` (only to say that sharing stopped after a restart). No access to sites by default, no debugger.
- **Refused before asking:** links and forms to other sites or new windows, links marked as downloads, file fields, protected fields.

Limits to know:

- **It limits Suneiro's tools, not the agent's own.** Codex ships its own browser tools and has them on by default. They can reach other tabs and don't ask in Chrome. In one test it used one instead of the shared tab. The question before the switch says so. The chat now tells the agent to use Suneiro's tools for the shared tab, which is a request, not a barrier.
- An allowed click can do whatever the page does with it, including with the user's login there. Stop can't undo it. An action already sent to the page can't be recalled either: if the page is busy, it can still run up to 2 seconds after Allow, also after Stop.
- What the page shows goes to the model's provider. Protected fields are recognised by their names and types, which is not a guarantee.
- **It doesn't protect against other programs of the same user.** Such a program can replace `com.suneiro.computer_use.json` in Chrome's folder with its own. The extension then talks to that program instead of Suneiro: it reads the next page the user shares, under any chat name it likes. Suneiro isn't involved, so its check of the other process can't help. Every action still needs Allow in Chrome.
- **An id is not proof of where the extension came from.** The store's public key is public too, so someone who can load an unpacked extension in Chrome can give it the store's id. The list keeps out extensions with other ids and keeps the development id out of release builds, nothing more.
- Such a program can also start the app's executable as Chrome would, with an id from the list, and offer the agent a made-up page, and the chat then shows that site as shared.
- Links marked as downloads are refused, but a site can still answer an ordinary link or form with a file.

## Development

```sh
cargo test -p suneiro-core --lib computer_use
cargo test -p suneiro-core --test computer_use        # real host and MCP processes, scripted agent and extension
(cd extensions/chrome && node --test *.test.mjs)

# Real Chrome with a throwaway profile; needs a desktop session.
cargo build -p suneiro-core --example computer_smoke
node --test scripts/computer-smoke/check.mjs                        # no model, no cost
node scripts/computer-smoke/run.mjs codex gpt-6-luna --out /tmp/cu  # a real agent on its own login; pick a cheap model
```

To use it by hand: `pnpm dev`, then load `extensions/chrome` in `chrome://extensions` (Developer mode, Load unpacked). The `key` in its manifest fixes its id. `EXTENSION_IDS` allows that id only in debug builds; release builds allow only the store's id. A copy without the `key`, such as the unzipped store package, gets another id when loaded unpacked, and the host refuses it, also in `scripts/computer-smoke`. The smoke scripts load this folder, so they send its version; an older copy in `EXTENSION` is refused.

Real agents, 23 December 2026, through the app core, on a small task app with a seeded counter bug (4 approvals). The task text told them to use only these tools:

| Agent | Model | Task | Stop during an approval |
| --- | --- | --- | --- |
| Claude Code 2.1.356 | Haiku | not repeated since the switch exists: the CLI was signed out. On 22 December, before it: done, bug found (1 of 1) | nothing ran (22 December) |
| Codex 0.167.0 | `gpt-6-luna` | done, bug found (3 of 3) | nothing ran, agent said so |
| OpenCode 1.19.4 | `deepseek-v4.1-flash-free` | done, bug found (3 of 3) | nothing ran, agent said so |

### The macOS helper

`native/computer-use/main.swift` drives one Mac app through Accessibility. It is not in the app: the driver is only compiled with `--features native-helper`, and it has never been run on real apps. macOS gives the Accessibility right to the app that starts the helper, so granting it to Suneiro or a terminal would let any agent's shell drive every app. It needs its own signed app first.

### Freefall

We looked at Freefall, a separate app that works on the whole Mac, as an alternative engine. It isn't one yet: [COMPUTER_USE_FREEFALL.md](COMPUTER_USE_FREEFALL.md) says why and what it would take.
