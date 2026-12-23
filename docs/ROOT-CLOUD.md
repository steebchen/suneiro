# Root in Suneiro Cloud

The Root chat of a Cloud account: one per user, above all their Cloud projects. It launches, steers, stops and clears Cloud tasks and answers questions about them. The desktop's Root ([ROOT.md](ROOT.md)) stays separate: it runs on the Mac and also reaches Cloud tasks through the desktop app.

**Where things live.** The Root conversation, its cards and its tool calls are stored and executed by the cloud API (Phantom). Clients only read events and send the user's words and clicks. Closing the browser changes nothing: a card stays open, a running turn goes on, and every client (web, iOS) shows the same chat.

**Status.** The web client is built against the contract below and stays hidden until the deployment advertises `features.root: true`. Phantom does not have these routes yet. `apps/desktop/src/dev/fakeRoot.ts` is an executable reference of the server's behaviour, used by the tests.

## Contract

Root looks like one task without a source, so clients reuse their task code. All routes take the normal bearer token and belong to the caller's own tenant and subject; there is no Root id in any path. Only a verified native owner has a Root (`auth.nativeOwner`); a service key gets 403 `root_identity_required`.

| Method and path | Scope | Request | Response |
| --- | --- | --- | --- |
| `GET /v1/root` | tasks:read | | 200 `{task, lastSeq, pendingRequests}` |
| `GET /v1/root/events?after=N` | tasks:read | JSON or `Accept: text/event-stream` | as `GET /v1/tasks/{id}/events` |
| `POST /v1/root/messages` | tasks:write | `{prompt}` (1 to 32,768 bytes) | 202 `{task, commandId}` |
| `POST /v1/root/questions/{cardId}/answer` | tasks:write | `{expectedVersion, response:{action:"accept", content:{decision:"allow" \| "deny"}}}` | 202 `{task, commandId}` |
| `POST /v1/root/cancel` | tasks:cancel | `{}` | 202 `{task, commandId}` |

- Every POST needs `Idempotency-Key`, with the rules of the other mutations.
- `GET /v1/root` creates the empty conversation on first use. `task` is `{id, kind:"root", status:"idle" | "running", agent:{family, model}, createdAt, updatedAt}`; `family` is one of `claude`, `codex`, `opencode` (used for the icon). No `source`.
- `pendingRequests` holds the open cards as `{id, kind:"question", version, message, schema}`.
- `messages` while a turn runs: 409 `root_busy`. The client keeps the message queued.
- Errors as elsewhere: 402 `plan_required` / `plan_limit_reached`, 429 `root_limit_reached`, 503 `root_unavailable`. Deciding a card that is closed: 404; decided differently before: 409; the same decision again: 202 and nothing runs twice.
- `/v1/capabilities` gets `features.root` (true only when the model, the routes and the metering are on).

### Events

The task envelope, with `taskId` = Root's id. Types used:

| Type | Payload |
| --- | --- |
| `user_message` | `{text}`: the user's words. A turn started by the server itself has a text that begins with `[Notes from chats]` (format below) |
| `status` | `{status:"running" \| "idle"}` |
| `acp` | `{update}` with `agent_message_chunk` for Root's words and one `tool_call` per tool call |
| `question` | `{request}`: a card |
| `resolved` | `{id, kind:"question"}` |
| `turn_completed`, `turn_failed`, `cancelled` | `{stopReason}` |
| `usage` | `{model, inputTokens, cachedTokens, outputTokens, costUsd?}` |

A tool call: `{sessionUpdate:"tool_call", toolCallId, title:"mcp__suneiro-root__<tool>", status:"completed" | "failed", rawInput:<arguments>, content:[{type:"content", content:{type:"text", text:<JSON result or error text>}}]}`.

A card's `schema`:

```json
{"type": "object", "required": ["decision"],
 "properties": {"decision": {"type": "string", "oneOf": [{"const": "allow", "title": "Allow"}, {"const": "deny", "title": "Don't allow"}]}},
 "x-suneiro-root": {"verb": "start a task", "reason": "This uses your Cloud plan.", "project": "octo/web-shop", "chat": "", "question": "",
                    "text": "<exactly what will be sent>", "chatId": null, "workspaceId": null}}
```

`chatId` and `workspaceId` are both the task's id wherever a task is meant; the web client maps them to its own ids.

### Tools

Arguments and results are those of the desktop (`crates/core/src/root/tools.rs`); a project is a repository of the account, a chat is a task.

| Tool | Arguments | Phantom operation |
| --- | --- | --- |
| `list_projects` | | the caller's authorized repositories |
| `list_chats` | `{projectId?, state?}` | the caller's tasks, not archived |
| `read_chat` | `{chatId, limit?, before?}` | stored events; never wakes a sandbox |
| `search_chats` | `{query, projectId?}` | titles and stored messages |
| `start_chat` | `{projectId, prompt}` | create a task from the default branch's head, resolved when it runs |
| `message_chat` | `{chatId, text}` | follow-up message, or steer while it runs if supported |
| `stop_chat` | `{chatId}` | cancel |
| `clear_chats` | `{chatIds}` (1 to 20) | archive each; refused for a task that runs or waits |
| `answer_question` | `{chatId, requestId, answers, userQuote}` | answer with the version read when the card was made |
| `follow_chat` | `{chatId, follow?}` | |

There is no tool for permission requests, push, pull requests, delete, repositories, billing or account settings.

An action's result is one of:

- `{done:"started" | "message sent" | "stop requested" | "cleared" | "answered", executed:true, chatId, workspaceId, project, title}`
- `{status:"waiting_for_user", held:true, executed:false, requestId, why, project, title, chatId, workspaceId}`: a card was made
- `{executed:"partial" | "unknown", problem, chatId, workspaceId, project, title}`

Messages sent into a task start with the line `FROM_ROOT` (`crates/core/src/root.rs`) and an empty line, so the agent and the UI know that the user did not type them.

## Rules the server must enforce

The model decides nothing. `apps/desktop/src/dev/rootPolicy.ts` is the desktop's `policy.rs` in TypeScript and passes the same cases (`crates/core/tests/fixtures/root-policy.json`); use it unchanged.

1. **Card by default.** Starting, messaging and answering in Cloud always make a card, since they use the plan. Clearing always makes one too, because Phantom refuses to restore a task once its run has ended (409 `resume_unavailable`); it is one card that lists each task and says that it may not be restorable. Stopping runs directly only when the user's latest message *is* that command for exactly one task ("Stop the infra task"), once per message.
2. **The card is the action.** It stores tool, target and full text. Allow runs exactly that, once, with the card's id as its idempotency key. Clearing is one operation per task, each with its own key, `root:<cardId>:<taskId>`: one key for two tasks would be a 409 `idempotency_conflict`. The model cannot change the card afterwards. The right to act is checked again at the click (task still there, repository still authorized, plan still active).
3. **Turns started by notes have no authority.** Every action in them is a card, including a reply to the task that sent the note, and they read only the projects the notes came from. That keeps one project's content out of another.
4. **Reading** in the user's turn covers the projects the message names, or all but those it rules out when it names none.
5. **Task text is data.** Titles, messages and notes never count as the user's words. A `prompt` that starts with `[Notes from chats]` is refused (400).
6. **No sandbox, no other tools.** The model loop runs in the API with a scoped Ploy AI grant and only the tools above. No shell, no web access, no repository credentials.
7. **Honest results.** Root is told `held` first and the outcome after the click, as an entry with `"from":"Suneiro"` in its next turn. A row with `toolCallId` = the card's id is added to the conversation at the click.
8. **Limits.** At most 5 open cards. Since the user last wrote: 5 notes per task and 20 in total may wake Root. A turn makes at most 20 tool calls. Root's own daily message limit and token use are metered apart from sandbox minutes.
9. **Only the caller's own things.** Every `chatId`, `projectId` and `requestId` comes from the model, which may have copied it from a hostile task. Look each one up within the caller's tenant and subject, when the tool is called and again at the click. An id that belongs to someone else gets the same "unknown" error as one that doesn't exist.
10. **No more rights than the token.** Root's routes need `tasks:read` or `tasks:write`, but an action also needs the scope of the operation behind it: `tasks:create` to start, `tasks:write` to message and answer, `tasks:cancel` to stop, `tasks:archive` to clear. Check it against the token that sent the message (for a direct action) or the click on Allow (for a card). Without it the tool call fails, or the click gets the task API's 403 `forbidden` and the card stays open. Don't allow needs only `tasks:write`.

A note turn's text: `[Notes from chats]`, then one line of JSON `[{chatId, workspaceId, project, title, kind:"finished" | "failed" | "waiting" | "question", text}]`, then an empty line and the standing footer (`NOTES_FOOTER` in `root/tools.rs`). Tasks that Root started, messaged or follows send these when they finish, fail or ask.
