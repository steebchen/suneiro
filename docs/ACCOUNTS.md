# Several accounts of one provider

Settings → Agents on this Mac lists the user's Claude logins in their order. A chat uses the first account that is signed in and not at a limit; a change of order or a sign-out applies from the chat's next message. Claude is the only provider so far. Another one needs an entry in `PROVIDERS` (`crates/core/src/accounts.rs`), its status format, and an entry in `ACCOUNT_PROVIDERS` (`apps/desktop/src/lib/accounts.ts`).

## Where a login lives

| | Login kept by | Directory |
| --- | --- | --- |
| `own` | The user's Claude Code, also used in their terminal | `CLAUDE_CONFIG_DIR` or `~/.claude` |
| Added accounts | Claude Code again, one Keychain entry per directory on macOS | `<app data>/accounts/claude/<uuid>`, mode 0700 |

This is Claude Code's documented way to stay signed in to several accounts. Sign-in, refresh and sign-out run `claude auth login`, `status` and `logout` in that directory. Suneiro never reads, copies, logs or stores a password, code or token; its database holds each account's id, email, organization id, plan and position.

An added account links the user's own conversations (`projects`), settings, `CLAUDE.md`, agents, commands, skills and plugins, so a chat can resume on another account. MCP servers are copied into its `.claude.json` when an agent starts, because that file also holds the login's identity. An MCP server that needs its own browser sign-in needs it once per account.

Added accounts start without `ANTHROPIC_API_KEY` and the other credentials that Claude Code prefers over a login. Only the user's first account may be something other than a subscription, so skipping a signed-out account never starts to cost money.

## Fallback

- **At a limit:** the agent's turn fails, and Claude Code's own numbers have to confirm that a plan limit is used up. Then the agent process stops, starts on the next account, resumes the same conversation and is asked to continue. The user's message is not sent twice, because it is already part of the conversation. A short rate limit without a used-up plan switches nothing.
- **Back:** when the limit's reported reset time has passed, the chat's next message uses the higher account again. A running turn is never moved for this.
- **One model's limit** (such as "weekly · Opus") only moves chats that use that model.
- **No account left:** the chat stays where it is and shows the provider's error.
- **Money:** fallback only goes to subscription logins the user added, in their order. When Claude Code reports that a chat now draws on paid usage credits, that account counts as out and the next message goes to the next account. Without another account, Claude Code behaves as the user set it up at Anthropic.
- **What the user sees:** a line in the conversation names both accounts, the limit and its reset time, and the composer shows the chat's account.
- **What a switch costs:** background commands of the old process stop, and the new account reads the conversation without a prompt cache.
- **Model:** the chat keeps its model and effort. If the next account's plan does not offer that model, the chat runs on that account's default and the composer shows it. Going back to the higher account does not restore the earlier choice.

## Where the numbers come from

| Source | When | Contains |
| --- | --- | --- |
| Claude Code's `get_usage` request, the data behind `/usage` | App start, opening Settings, Re-check, after a sign-in, and to confirm a limit | 5h, weekly and per-model windows: percent and reset time |
| `rate_limit_event`, passed on by the ACP adapter | With an answer, while a chat runs | The window that applied: status, reset time, percent |

`get_usage` is marked experimental in Anthropic's SDK and may change; an answer that can't be read keeps the last numbers with their time. A window without a number is stored as unknown. Usage on other devices shows up at the next check.

## Bars

Settings shows one bar per window the provider reports, with the percent used, "out", and the time to the reset. "not reported" means Claude Code gave no number. "reset" means the window ended after the last report. The line below the bars says when the numbers were read.

## Sign-out

- Signing out waits until no chat is working on the account. An idle chat's process drops the login at its next message.
- Signing out `own` also signs out the user's terminal. The app says so first.
- Sign-ins that were cancelled, or cut off when the app quit, are signed out and removed at the next check.

Tests: `cargo test -p suneiro-core --test accounts` and `apps/desktop/src/dev/accounts.test.mjs`, with a fake CLI and a fake agent.
