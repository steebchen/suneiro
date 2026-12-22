# Root chat

One Root chat per user, pinned above the projects (⌘0). It reads every chat, answers questions about them, starts and steers chats on the user's request, and is woken by notes from them.

Root is an ordinary session with the fixed id `root` (session, workspace and a repo row hidden from every list), so transcripts, usage, notifications and the `Chat` view work unchanged. Code: `crates/core/src/root.rs` (state, tools), `root/policy.rs` (what it may do), `root/tools.rs` (tool list, instructions); UI: `components/RootChat.tsx`, `lib/root.ts`.

## Agent

Root runs on Claude Code with the user's own login, in `<data dir>/root`. The session gets one MCP server, `suneiro-root`, over the private delegation bridge, and nothing else: `tools: []`, `settingSources: []`, `strictMcpConfig`, and every permission request is refused. That matters: a shell or the user's own MCP servers would walk around the checks below. Codex and OpenCode can't switch their own tools off, so they can't be Root; without Claude Code the Root view says so and links to Settings.

## Tools

| Tool | |
| --- | --- |
| `list_projects`, `list_chats`, `read_chat`, `search_chats` | Read local and Cloud chats: state, what each is doing, last message, open questions |
| `start_chat`, `message_chat`, `stop_chat`, `answer_question` | Act; checked first |
| `follow_chat` | Get notes about a chat |

There is no tool to approve a permission request, push, merge, deploy, archive or delete. Ordinary chats have `suneiro_note_root {kind, text}`.

## Messages

- **Root to chat:** the same path as the user's message, starting with `FROM_ROOT`. The UI shows it as "From Root"; the agent reads that the user didn't type it.
- **Chat to Root:** `suneiro_note_root`, or automatic for chats Root started, messaged or follows (finished, failed, question, permission needed). Notes are stored, batched for 1.5 s and sent as one JSON turn starting with `FROM_CHATS`. Root is not woken before the user has written to it once.

## Safety

The host decides, not the model (`policy::decide`, vectors in `crates/core/tests/fixtures/root-policy.json`).

1. Every Root turn has an origin: the user's message, or notes from chats.
2. An action runs directly only in a user turn whose own text asks for that kind of action and names the project or chat (with a single project, no name is needed).
3. If the text Root would send asks for a push, merge, deploy, delete, spending, contact or approval that the user's message doesn't, it doesn't run directly.
   The same goes for starting in Suneiro Cloud, which uses the user's plan, when they didn't mention Cloud.
4. Anything else becomes a card in the Root chat with the target and the full text: **Allow** / **Don't allow**. The host runs it after the click. A chat can at most make Root ask.
   Until then the tool result says `held: true, executed: false`, and nothing reaches the target. After the click Root gets a second fact from Suneiro (`from: "Suneiro"`, `executed: true | false`): with the user's next message, or in a turn of its own that has no authority to act. It is stored, so a restart doesn't lose it. A card that is still open when the app quits is gone, with nothing done.
5. In a note turn the only direct action is a reply to the chat that sent the note.
6. `answer_question` needs the user's exact words from the Root chat; the host looks them up and refuses a made-up quote. If the quoted words don't plainly say the answer (it isn't in them, or the sentence is a question, a "not" or an "instead of"), it becomes a card.
7. Since the user last wrote to Root: 5 wakes per chat and 20 in total, 2 replies per chat and 6 in total. Further notes wait, and the Root view says so.
   What counts as the user's words: only text that came in through the app's (or the paired phone's) send and steer calls to Root. Notes, tool results, chat titles and file contents never do; a message starting with `FROM_CHATS` is refused there. Text the user pastes into Root themselves does count.
8. Every step is a row in Root's transcript, linked to the chat.

The checks on wording are plain word lists (English, some German). They err towards asking. They don't judge what a chat does with an allowed message; that chat's own permission mode still applies. Within one user message that asks to start or message something in a named project, the wording Root sends there is Root's, so text it read can influence it; the target chat shows every such message in full.

## Not in this version

- **Web app.** Root there needs a model outside a sandbox. Cloud agents get no tools from Suneiro (`mcpServers: []`), a Cloud task is bound to one repository, and its shell could leak one project's text while reading another's. It needs a small Phantom endpoint with its own metering. The web app doesn't show Root.
- Several Roots, schedules, Root on the phone, other agents as Root, notes from Cloud agents by their own choice (they send the automatic ones).

## Tests

`cargo test -p suneiro-core --test root_chat` drives the real agent process, MCP server, socket, SQLite and worktrees with a scripted Root that does whatever it is told. `src/dev/root-chat.test.mjs` covers the UI.
