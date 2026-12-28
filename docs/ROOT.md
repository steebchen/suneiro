# Root chat

One Root chat per user, pinned above the projects (⌘0). It reads every chat, answers questions about them, starts and steers chats on the user's request, and is woken by notes from them.

Root is an ordinary session with the fixed id `root` (session, workspace and a repo row hidden from every list), so transcripts, usage, notifications and the `Chat` view work unchanged. Code: `crates/core/src/root.rs` (state, tools), `root/policy.rs` (what it may do), `root/tools.rs` (tool list, instructions); UI: `components/RootChat.tsx`, `lib/root.ts`.

## Agent

Root runs on Claude Code with the user's own login, in `<data dir>/root`. The session gets one MCP server, `suneiro-root`, over the private delegation bridge, and nothing else: `tools: []`, `settingSources: []`, `strictMcpConfig`, and every permission request is refused. That matters: a shell or the user's own MCP servers would walk around the checks below. Codex and OpenCode can't switch their own tools off, so they can't be Root; without Claude Code the Root view says so and links to Settings.

## Tools

| Tool | |
| --- | --- |
| `list_projects`, `list_chats`, `read_chat`, `search_chats` | Read local and Cloud chats: state, what each is doing, last message, open questions |
| `start_chat`, `message_chat`, `stop_chat`, `clear_chats`, `answer_question` | Act; checked first |
| `follow_chat` | Get notes about a chat |

`clear_chats` archives up to 20 chats at once, local or Cloud: the workspace leaves the list with all its chats. On this Mac a restore from Archive shows it again until Suneiro deletes it ([ARCHIVE.md](ARCHIVE.md)); the card says so, and without a card the step in Root's chat does (`afterwards`). Clearing a Cloud task always asks, and the card says what happens to it: archived chats can be restored until Suneiro Cloud deletes them (`limits.archiveDeleteAfterDays`, *The archive* in [WEB.md](WEB.md)), or, from a cloud that says nothing about that, that it may not be restorable. Archived chats are in no list and no search of Root's, unless the user asks about the archive (`archived` of `search_chats`). A chat that runs or waits is refused, also when it started after the card was made. The card lists every chat of each workspace; if another one was opened there before the click, that workspace is left alone.

There is no tool to approve a permission request, push, merge, deploy or delete. Ordinary chats have `suneiro_note_root {kind, text}`.

## Messages

- **Root to chat:** the same path as the user's message, starting with `FROM_ROOT`. The UI shows it as "From Root"; the agent reads that the user didn't type it.
- **Chat to Root:** `suneiro_note_root`, or automatic for chats Root started, messaged or follows (finished, failed, question, permission needed). Notes are stored, batched for 1.5 s and sent as one JSON turn starting with `FROM_CHATS`. Root is not woken before the user has written to it once.

## Safety

The host decides, not the model (`policy::decide` and `policy::scope`, cases in `crates/core/tests/fixtures/root-policy.json`).

**The rule.** Every start, message, stop, clear and answer becomes a card in the Root chat (**Allow** / **Don't allow**, with the target and the full text), unless the user's latest message *is* that command from its first word to its last:

- `Start a task in <project>: <words>` (also `create`/`open`, `a new`/`another`, `chat`, and `to` instead of the colon)
- `Tell <chat> to <words>` (also `Ask`/`Message`, and a colon)
- `Stop <chat>`
- `Clear <chat>` (also `Archive`)
- `Answer <chat>: <answer>`

and all of this holds:

1. The target fits exactly one project or open chat. A project's name stands for its chat only while it has one. Two chats, a shared title or a plural fit nothing.
2. The rest is one plain sentence. A negation, an "if" or "actually", a second sentence or a question makes it a card. So does any language but English.
3. Root sends exactly those words. Anything Root writes itself is a card, however sensible.
4. It is the first action for this message. One message allows one action; the card for the next one says so. At most 5 cards are open.
5. It isn't Suneiro Cloud work. Starting there, and messages and answers to Cloud chats, always ask because they use the plan.
6. For clearing: it is one workspace on this Mac with one chat. Several are one card that lists each of them; a Cloud task always asks.
7. For an answer: it is the chat's only open question, it has one part, and it was asked before the user wrote. A bare yes, no or OK always asks. `userQuote` must be the user's own words from this chat, or the call is refused. The card shows the question.

The word lists in the policy can only turn a direct action into a card, never the other way round.

**Turns started by notes** have no authority: every action is a card, including a reply to the chat that sent the note, because Root may remember other projects. They can read, search and follow only the projects the notes came from.

**Reading** in the user's turn covers the projects the message names, or all but those it rules out when it names none.

**Limits on notes.** Since the user last wrote to Root: 5 wakes per chat and 20 in total. Further notes wait, and the Root view says so.

**What counts as the user's words:** only text that came in through the app's (or the paired phone's) send and steer calls to Root. Notes, tool results, chat titles and file contents never do; a message starting with `FROM_CHATS` is refused there. Text the user pastes into Root themselves does count.

**What Root is told.** While a card is open the tool result says `held: true, executed: false`, and nothing reaches the target. After the click Root gets a second fact from Suneiro (`from: "Suneiro"`): with the user's next message, or in a turn of its own that has no authority to act. `executed` is `true`, `false` (nothing happened), `"partial"` (a chat was created but didn't get its message; its id is included) or `"unknown"` (it may have arrived). Facts are stored. A card that is still open when the app quits is reported as expired at the next start.

Every step is a row in Root's transcript, linked to the chat. The checks don't judge what a chat does with an allowed message; that chat's own permission mode still applies.

**Privacy.** Root runs on the user's Claude account, so what it reads goes to Anthropic, also from Codex, OpenCode and Cloud chats. The empty state says so.

## Not in this version

- **Suneiro Cloud's own Root.** The web app has a client for it ([ROOT-CLOUD.md](ROOT-CLOUD.md)), hidden until the cloud API offers `features.root`. It is a separate chat from the one on the Mac.
- Several Roots, schedules, Root on the phone, other agents as Root, notes from Cloud agents by their own choice (they send the automatic ones).

## Tests

`cargo test -p suneiro-core --test root_chat` drives the real agent process, MCP server, socket, SQLite and worktrees with a scripted Root that does whatever it is told; `--test root_attacks` replays the attacks from the security review. `src/dev/root-chat.test.mjs` covers the UI.
