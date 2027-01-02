# Suneiro on the web

The web app is the desktop React UI built for a browser. It runs **cloud tasks
only**: every workspace is a Phantom task on a public GitHub repository or a
private one connected through the cloud's repository broker, and the browser
talks straight to Phantom (Suneiro Cloud) over HTTPS. There is no Rust core and
no local process behind it.

```sh
pnpm --filter desktop build:web:production  # app.suneiro.com build, endpoint https://api.cloud.suneiro.com
pnpm --filter desktop build --mode web    # static SPA in apps/desktop/dist-web/ (same endpoint by default)
pnpm --filter desktop dev:web             # http://localhost:1421 (needs a Phantom that allows this origin)
VITE_SUNEIRO_CLOUD_ENDPOINT=https://phantom.example pnpm --filter desktop build --mode web
```

## How it works

| Piece | Desktop | Web |
| --- | --- | --- |
| Backend calls (`lib/api.ts`) | `tauriTransport`: Tauri commands into the Rust core | `PhantomWebTransport` (`lib/web/phantomTransport.ts`): the same command names, served from Phantom's HTTP API |
| Native features (`lib/platform.ts`) | `platformDesktop.ts`: Tauri opener, dialogs, notifications, dock badge, menu/update events, file drops, error reports | `web/platformWeb.ts`: `window.open`, `confirm`, file input, Web Notifications (Suneiro not in front), Badging API; menus, updater and drops are no-ops |
| Phantom events -> UI events | `crates/core/src/cloud/cache.rs` (`normalize`, `project`) and `cloud.rs` (`emit_snapshot`) | `lib/phantomEvents.ts`, a port of the same mapping (keep both in sync) |
| Sign-in | In the system browser, back to a port on the Mac with PKCE; tokens in the OS credential store ([CLOUD.md](CLOUD.md#signing-in-through-the-browser)) | Redirect + PKCE through Phantom's web client; access token in memory, refresh token in an HttpOnly cookie (below) |
| Mode switch | default | `vite build --mode web` sets `import.meta.env.MODE === "web"` (`IS_WEB`) |

No component imports `@tauri-apps/*` any more; they use `platform` and `api`.
`main.tsx` installs the web platform and transport (`lib/web/boot.ts`) before
rendering. Desktop behaviour is unchanged: `tauriTransport` and
`platformDesktop` make exactly the calls the components made before.

The web transport keeps the core's cloud rules: one conversation per task (more
chats are related tasks, below); a draft becomes a task on its first prompt; history replays from sequence 0 and
continues over SSE (`Accept: text/event-stream`, reopened from the cursor when
Phantom closes it); replays must be gap-free and unchanged; answers carry the
pending request's `expectedVersion`; every write has its own `Idempotency-Key`,
and a prompt whose acknowledgement was lost is never resent by itself (sent again
by the user it keeps its key; the chat refuses other prompts until the cloud is
known to have it, or a reload finds that it doesn't). A reload rebuilds everything from Phantom
(next section).

A public task's revision comes from the public GitHub REST API (the desktop uses
`git ls-remote`): the default branch head, a named branch, or a PR head.

### Chats live in the cloud API

Phantom is the only place a Cloud chat is stored (its `docs/CHAT-STORAGE.md`). The web app
reads it, holds what it shows in memory and writes none of it to the browser, so a second
browser shows the same.

| In the browser | Kept where | What it is |
| --- | --- | --- |
| `suneiro.home:` + endpoint and account ID | localStorage, retained on sign-out | Home plan item titles in plain text, stages, project IDs and linked task IDs. Removing a plan item does not affect the task. |
| `suneiro.web.drafts`, `suneiro.web.leave`, `suneiro.web.consentReturn` | sessionStorage, over a reload and while the user is on GitHub or a hosted page, at most an hour and for the same account | Text and start point of what was **not sent** yet, in every chat; of a sent message that is back in the composer only its task and event ID, and a message that was refused or got **no clear answer** only until the cloud is known to have it (below) |
| `suneiro.web.pullRequests` | localStorage, for the same account, at most 50 tasks | Per task the last step of its pull request that was asked for: step, idempotency key, time and target branch. Never a title, a description or a file (*Pull requests* below) |
| Attached images, and waiting messages where the cloud keeps none (`queued` in `lib/store.ts`) | memory | **Not sent** yet; a reload loses them, except the text of the one message that was refused or got no clear answer, which is kept as above. Dropped on sign-out |
| Waiting messages with `features.messageQueue` (`cloudQueue`; `cloudHeld` once it is switched off) | memory | Copy of the cloud's list, which sends them also with the page closed. In sessionStorage, as above, is only what the cloud isn't known to have: a message that was refused, is on its way or got no clear answer (`queue`, with its key), and the changed text of an open editor (as a draft) |
| Which task is open: its ID | the address, and so the browser's own history (next section) | View. Never a title, a message or an account |
| Unread marks, selected tab | memory | View |
| Theme, panel widths, collapsed groups and chats (by id), dismissed desktop hint, last task location | localStorage | View |
| Sign-in: PKCE verifier and state, and the ID of the task to open after it | sessionStorage, and for other tabs localStorage (24 h, at most 10; below). If an account was open in the page, the task's ID is kept with that account's ID, and in sessionStorage only | No chat |
| Message about a sign-in that was not used | sessionStorage, until it is closed or its session ends (below) | Account ID, no chat |
| Chat list, titles, history, questions, diffs, file names | memory | Copy of what the cloud last said; read again on every load |
| What Root remembers | memory, while its page is open; in Root's chat, its rows | Copy of what the cloud last said |
| The user's own Claude token or key for Root | its password field, until it is sent | Never in the store, storage, a URL or a log ([ROOT-CLOUD.md](ROOT-CLOUD.md)) |
| `suneiro.web.notified`, `suneiro.web.notifyOffer` | localStorage | IDs of the last 200 questions a notification was shown for, so that no other tab or reload shows it again; whether notifications were offered. No chat |

`src/dev/web-two-browsers.test.mjs` holds this up with two separate browsers on one account.

- **List** (`readTasks` in `phantomTransport.ts`): `GET /v1/tasks` page by page, merged by id; with
  more than one page the first is read once more, because a chat that became active meanwhile moved
  there. The order is the cloud's `lastActivityAt`, then the id (`byActivity` in `lib/cloud.ts`).
  `lib/web/chatSync.ts` reads it again when the user comes back to the tab, and its first page every
  minute while the tab is visible (hidden: only as long as a task runs that the tab does not follow). A chat that is missing from the whole list is asked for by
  itself and leaves only if it is expired or gone. The read of every minute finds that out too, if all chats are on the
  first page; with more, it reads the other pages only when Root's chat names one that isn't on the first
  ([ROOT-CLOUD.md](ROOT-CLOUD.md), *A chat that was deleted*).
- **Title**: `task.title`, in the Mac app, too, where a name that the user gives a task stays on that Mac. Renaming is `PATCH /v1/tasks/{id} {title}` and offered only with
  `features.rename`; a title the cloud refused goes back to the old one. A name given to a chat
  before its first message is sent along with it. An answer that was asked for before a rename,
  archive or restore finished never overwrites it (`asOf`).
- **History that can't be read** (503 `chat_archive_unavailable`): the chat says so and asks again
  after 2, 5, 10 and then every 30 seconds while it is open (`HistoryNotice`). Any other server error (5xx) while
  the chat loads gets the same words and pauses, but only four automatic tries in a row; then the chat couldn't be
  loaded. *Try again*, or opening the chat again, starts a new row. It never looks like an empty chat; neither does
  one that failed to load for another reason (a network error, a refusal), which is asked for again only by hand.
- **Saved diff** (web and Mac, one panel): the cloud saves the changes of the whole task about every five minutes of a
  turn and once after it, by another way than the live view (`operation: "review"`, a command to the machine). Needs
  `features.savedChanges`. Changes shows that last saved state in place of the live view
  - at once and without any command while a turn is active, because the cloud refuses the live view then. A live view
    from before the turn stays on screen;
  - when the live view fails, **whatever the reason**: no code and no text is looked at. Only `workspace_busy` after a
    turn's end is tried again first, as before;
  - when the machine hasn't answered for 20 seconds. Its answer still counts and then takes the saved changes' place;
  - after the task's end, for an archived chat and for a lost repository, which never ask for a live view.

  It is the newest `<commandId>.changes.diff` artifact, checked against its SHA-256; the runner's own `<commandId>.diff`
  lacks new files and is never used. A newer save replaces it under a new ID, so a 404 reads the task once more. The
  Mac's core does the same in `cloud/saved.rs` (`cloud_saved_changes`): it only reads.
  The live view comes back only with *Refresh*, at the end of a turn or with a late answer, never at a save.
  - **New saves**: an `artifact` event with such a name becomes `changesStored`, which only counts
    (`SessionView.changesStored`); while no live view is shown, each new number reads the saved changes again. A save with the same
    changes as before has a new time but no event, so one more look 45 seconds after a turn's end finds it. If such a
    read fails, what is shown stays, with its time.
  - **What it says** is all in `lib/savedChanges.ts`. "While the agent is working" only if the save is of the turn that
    runs now: early in a second turn the newest save is still the first one's (`savedWhen`). While the task lives it
    always says that the files can be newer. It never promises that everything is saved, names no cause (only the chat's
    own sentence about changes that could not be saved, if it is there), and shows nothing of the server's words.
  - **No action**: a saved diff has no revision and no content hash, so there is no commit, discard, checkpoint, pull
    request or line comment on it; a pull request that is open keeps its link. An action that fails on a live view says
    that it wasn't confirmed, is not sent again, and blocks the view until *Refresh*. A pull request's steps have their
    own texts.
  - **The patch**: *Copy patch*, and on the web *Download patch*, give exactly the saved text, for `git apply` on the
    task's start commit. Files that aren't UTF-8 lose characters on the way (U+FFFD), and Git then refuses the whole
    patch: the panel says so.
- **Changes that could not be saved**: `diff_unavailable` says so in the chat, with the event's `since` in
  the person's own time (`changesMissing` in `lib/taskFailure.ts`), with its date once that isn't today, or without a time
  when the cloud names none. From the event's `reason` (`too_large`, `too_many_files`, `symbolic_link`; steebchen/phantom#77)
  it says why and what helps, never in the event's words: the saved diff is the whole task against its start commit, so
  to commit or push doesn't help. The size is `limits.maxArtifactBytes`. The chat has one such sentence: a second event
  with the same `since` names the cause in its place, another `since` is a newer loss and replaces it, and the runner's
  event without a time never replaces one with a time. It says nothing about the task: a turn goes on, with *Stop*.
  With `saved: false` in the event no changed files of the task are saved, and the sentence is "No changed files were saved
  in this task", with the cause but without a time or a word about earlier changes; `true`, or an older cloud that says
  nothing, leaves the sentence above. Changes says the same when there is no diff, and names pushed branches only with
  `features.gitPublish`.
  A `status` event with the reason `changes_saved` takes the sentence back, live and in the history, because every save
  has the changes of the whole task.
  The desktop's Cloud chats do the same (`cloud/cache.rs`), as plain text without the task's details and the size.
- **Repository lost**: a signed-in owner keeps reading such a chat. Its repository is listed as
  *Repository not connected* (`Repo.unavailable`; the task carries only an id), the composer is
  replaced by the reason (`ReadOnlyNotice`), and every action except *Delete task* is off without
  asking the cloud. When a write is answered 404 the repository list is read again to tell this case
  from a deleted chat.
- **A Phantom without this** (before steebchen/phantom#38): order by creation, the title from the
  first message once a chat was opened (*Cloud · 1234abcd* before), no rename, no saved diff.
- **Archived chats** open from Tasks (`Home.tsx`; and from Root's links) as they are: read from the API, with
  `ReadOnlyNotice` instead of the composer and the saved diff in Changes. They are not in the sidebar.
  A chat that another device or Root archives while it is open here stays open and turns read-only.
  See *The archive* for what happens to them. With a Phantom that says nothing about its archive
  *Restore* is offered only where it still allows it: it refuses once the sandbox was given
  back, and does not publish that, so `restorableUntil` (`phantomTransport.ts`) reads it from
  `archivedStatus`, `availabilityReason`, `executionExpiresAt` and `retentionUntil`; a 409
  `resume_unavailable` counts too, and the chat then says so. The repository must be connected, as
  for renaming, but not for deleting. On the Mac an archived Cloud chat opens the same way; an
  archived workspace of the Mac itself has to be restored first.
- **Several repositories** (`lib/taskRepositories.ts`, `components/TaskRepositories.tsx`): where the cloud offers it
  (`features.multiRepositoryTasks`, `limits.maxTaskRepositories`), a chat that hasn't started can get more repositories.
  The first one stays `source`, and the task is listed under it; the others go out as `additionalSources` in the order they were chosen in.
  With one repository no request changes. While the start commit of a chosen one is looked up, and after that failed, nothing can be sent
  until it is added or removed (also enforced in the transport). Every answer about the task, the one to its creation too, must have
  exactly these repositories and commits in this order. Otherwise (`Workspace.mismatch`) the chat stays in the list and can only be read, and the
  task is never created again; the next answer that has them ends that. `setSources` (`phantomTransport.ts`) changes where the chat is listed, what it
  shows and what its commands are about together, also when the list had the task before the answer to its creation. Each repository has its own checkout, so Changes shows one at a time and every command names it
  (`repositoryId`). What became of an action is kept by task and repository (`lib/fileActions.ts`). Nothing acts on all of them at once.
  The pull request button isn't there for such a task: its agent pushes in each repository itself. When one is denied at the start, nothing
  starts and it is named. When access ends later, only a refused request (403 `task_repository_unavailable`) says so; a repository
  that is missing in the account's list is not taken for lost. Checkpoints, related tasks and schedules are for tasks with one. The Mac app
  shows such tasks but doesn't start them.
- **Rename** is in the chat's menu (*Task options*, in the header and in Tasks) and in the sidebar's
  right-click menu. An archived chat can be renamed and deleted too, but not continued.
- **A sent message that is back in the composer** (*Start a new task with this message*, ↑, or a
  refused second send) is never written to the browser, edited or not (`lib/sentDraft.ts`). Over a
  reload, and while the user is on GitHub or a hosted page, only its task and event ID are kept;
  afterwards the message is read again. Changes to it are lost, and a message that is gone leaves the composer empty; a line
  above the composer says so. What the user wrote is kept until it is sent, also over an ordinary
  reload (`pagehide` in `lib/web/billing.ts`) and in chats that aren't open; attached images are not.
- **Images** are checked when they are attached (`whyNotAttached` in `lib/cloudImages.ts`), against the cloud's own
  limits: 1 MiB together and 8 in one message, 32 in one task as far as this page knows, and only files that are
  a PNG, JPEG, GIF or WebP by their first bytes, as their type says. One that doesn't fit is not attached; a
  toast says why, and the text and the other images stay. Images that come back into the text box with a
  message can be more than fit together: the composer marks those (`imagesOver`), and the message can't be sent
  until enough are removed. The transport checks once more before the first upload (`prepareImages`), so
  nothing goes up for a message that would be refused. Nothing is made smaller. The desktop checks at Send, in the core.
- **A sent message** is in the chat from the click on Send (`outgoing` in `lib/store.ts`), in a new
  task, a follow-up and in Root. The app chooses its Idempotency-Key and keeps it for every further
  try. Its event takes its place, matched by that key (its turn's `commandId`), never by its words.
  - **Refused** (a definite 4xx, or a 503 before anything was started): "Not sent", the reason and one
    action (`lib/web/sendProblem.ts` has the table; a raw code or server text is never shown). *Try again*
    sends it under the same key, because Phantom stores nothing under a refused one.
  - **No clear answer**: the app says that it is asking the cloud for the key. *Try again* asks first,
    and sends only what the cloud doesn't have, under the same key.
  - *Edit* moves text and images back to the text box; it is a new message then. The text is never in
    both places. What was sent later waits behind such a message until the user has settled it.
  - After a reload it is still there (`message` in `lib/sentDraft.ts`, the same sessionStorage entries as
    drafts). Its images are lost, and the chat says so. Signing out removes it.
- **A message without a clear answer** (the connection broke, so Suneiro Cloud may have it) keeps its
  text like a draft's, in the chat or, after *Edit*, in the composer: it may be the only copy. `settle` (`phantomTransport.ts`) asks for its Idempotency-Key
  (`GET /v1/operations/{key}`), never for the same words: right after the failure, when the chat's
  stream shows a message, on every refresh or reconnect, and before anything else is sent there. Once
  the cloud has it, the text leaves the composer, the queue and sessionStorage; only what the user
  changed or added stays. If the task a first message started is in the list already, that goes to
  the task's composer (`moveUnsent`), and the task's chat opens if the draft was the open one. After a reload the cloud is asked first. A request that was
  still open when the page went can arrive a little later, so for a minute (`ARRIVES_WITHIN_MS` in `lib/sentDraft.ts`) the chat says that the cloud
  doesn't have the message *yet*; then the cloud is asked once more, and only now the message is called not sent. Sent again unchanged by the user it
  goes out under the same key, also after a reload, so the cloud has it once even if the first request
  arrives later. A 409 `idempotency_conflict` means that it did (uploaded images get new IDs) and is
  looked up like a lost answer. A changed message is not sent while the first one is open, after a reload for that minute at most (also after another
  reload: `edits` is stored with it), so never both run. Signing out
  drops all of it, and a send that fails after that puts nothing back.

### The archive

Archiving a Cloud chat hides it and deletes nothing. Where the cloud says so, it deletes an archived
chat for good some days later. This holds for the web app and for Cloud chats on the Mac; a workspace
of the Mac itself is never deleted by it, and no sentence says so.

- **What the cloud says.** `limits.archiveDeleteAfterDays` in capabilities is the number of days, or
  `null`/missing when archived chats are not deleted. An archived task has
  `archive: { archivedAt, deleteAt }`; `deleteAt` is `null` while no date counts. `POST …/archive` and
  `/restore` answer with the task. The apps work out nothing: no date is ever calculated from the days,
  and without a date from the cloud no text says anything about a deletion. If the answer to
  archiving is lost, the task is read again before anything is said; the command is not sent twice.
- **Words**: every sentence and every date is in `lib/archive.ts`. A date is the day in the user's own time
  zone, rounded up to the next minute, so it is never before the real one. The first archiving on a
  device asks once with the whole rule (`FirstArchiveDialog`, `suneiro.archiveTold`); after that, and each
  time, a message names the date and offers *Undo* and *Open archive* (`ArchiveMessage`). Several at
  once are asked and told once. All ways to archive go through `actions.archiveWorkspaces`.
- **Where archived chats are**: *Archive* below *Tasks* in the sidebar, in the command palette and as
  *Archived* in Tasks. The next to go come first, those of the next 7 days in a part of their own. They
  are nowhere else: not in the sidebar, the palette's chats, the tabs of related chats, the counts,
  the notifications, the badge or the lists of the Mac's Root (the cloud's Root lists what the cloud gives it).
- **Restore** never depends on a plan, on free places or on Cloud being open; only the next message
  does. It stays until the cloud says that the chat is gone, also after its date, because the cloud
  begins some time later ("Deleted any time now"). The one thing it needs is the repository, as before.
- **After the deletion** nothing of the chat stays on the device: history, title, drafts, queued
  messages, images and, on the Mac, its rows in SQLite (`Store::cloud_forget`, overwritten in the file).
  Only the numbers of its usage stay. A chat counts as deleted if its task is `expired` and either was
  deleted by the user or was archived with its date passed, or if the cloud answers 410, or 404 for a
  repository that the account still has. Any other failed read leaves everything as it is. A chat that
  was open says so (`DELETED_FROM_ARCHIVE`).
- **On the Mac** the archived mark in SQLite is only a copy. It is never sent: only the user's click
  archives or restores, and whatever the cloud says replaces the copy (`take_archive` in `cloud/archive.rs`).

The archive of workspaces on the Mac has rules of its own: [ARCHIVE.md](ARCHIVE.md).

Tests: `src/dev/{web,desktop}-archive.test.mjs`, `cloud/archive_tests.rs`. In the browser preview
(`dev/mock.ts`) three archived chats have dates; `?archive-days=off` is a cloud that deletes none.

### Messages that wait

While the agent works, Enter puts a message below the ones that wait for this turn to end
(`components/MessageQueue.tsx`; Root's chat keeps its own, older list). ⌘Enter / Ctrl+Enter, the arrow at Send and a
button on each waiting message send it **now**, only where that is offered (`nowOffered`): in the desktop's chats on this
Mac, in a cloud chat with `features.messageQueue`, and on a machine that offers steering. Everywhere else ⌘Enter is Enter.
**The app never builds "stop and send" from `cancel` and `messages` in a cloud chat**: after a stop the cloud deletes the machine.

**Without `features.messageQueue`** the list is the page's (`queued`), and says
"Keep this page open, or these won't be sent." The first message goes out when the turn ends well. After a Stop or a
failed turn the others are `held`: they have *Send*, and nothing else sends them, no editor either. A 409 `turn_active`
(another device was first) puts the message back in its place, for the end of that turn. The desktop core doesn't pass this
code on: there any 409 makes the app read the task again, and the message waits only if a turn runs.

**With it** the cloud's list (`task.queue`, missing while nothing waits) is the only one. The app sends nothing at the end of a turn there. It is read again after each of the app's own
writes and at the event `queue_changed`, never taken from that event's numbers. The server is steebchen/phantom#131 (its `docs/API.md`, "Messages while a turn runs").
`lib/web/messageQueue.ts` has the types and the sentences, `lib/web/queueActions.ts` what the user does, `phantomTransport.ts` the requests.

In the Mac app the requests are the core's (`crates/core/src/cloud/queue.rs`), and *In the Mac app* below has what differs there.

- **A new message** (`POST messages` with `whenBusy`) is in the list at once as "Sending…", one request after the other, in
  the order they were written. Without a clear answer the cloud is asked for its key, then it reads "Not confirmed", and *Try again* asks first and uses the same
  key. If one fails, those written behind it aren't sent past it. `queue_full` puts the text back in the text box:
  with `details.allowed` too many wait, without it their texts are too long together (200,000 bytes; a *Save* can be refused for that, too).
  `queue_unavailable` makes the app read the capabilities again.
- **Switched off** (the operator's emergency way): the cloud sends nothing that waits any more and holds it (`code: "queue_unavailable"`), but `task.queue` still
  shows it. While `features.messageQueue` is false and that list isn't empty, the chat shows it (`cloudHeld`) with its whole text and *Delete*, without *Send* and without
  editing; `DELETE` is the only route of the queue that the app calls then. New messages are the page's (`queued`), as without the feature. The app notices it when a message is newly held for
  this reason, at a refusal, and whenever it reads the capabilities: then every open chat reads its task again. Switched on again, the messages stay held, with *Send*.
- **A sent one** leaves the list in the update that brings its `user_message`, matched by `queuedId`. An answer from before that can't bring it back (`sent`).
- **Stop and send now** is `whenBusy: "stop"`, for a waiting message `POST …/send`. One at a time: until it is answered every such button is off
  and ⌘Enter leaves the text in the text box. Not offered while the task starts, without a connection, or once it has ended. A 409 `turn_not_running` says that the turn has not
  begun yet, which the page didn't know: the message is not sent another way, and its row says to try again.
- **Stop** works while a turn runs and as long as a message goes next (`canStop`). Each press is a `cancel` with a new key; a message
  that reaches the cloud after it is stopped again. Held messages say why (`itemState`), from the cloud's `code` and `limit`:
  `task_stopped` after a Stop, `task_ended` after a failed turn, at the end of the task's time and after archiving. A restored chat goes on, so only a task that has ended (`view.ended`) is called that.
- **A limit that frees by itself** (`plan_limit_reached`, `concurrency_limit`, `project_budget_exhausted` of a waiting message) is no error: "Goes out when a place is free."
- **Editing** holds the message first (`…/editing`, 120 s) and opens after the cloud's yes. The hold is asked for again every 30 s, and at once when the page
  is seen, online or connected again; it ends on *Cancel*, *Save* and on leaving the chat (a changed text is there when the user comes back). Too late: the changed text
  goes into the text box, and nothing is sent. Changed or being edited in another window: the editor stays with its text.
  No event says that another window's hold went on or ran out, so the list is read again when its time is over (`editingOver`).
- **A machine that offers steering** (none today) takes text into the running turn; a waiting message is deleted from the list first, so it can't go out twice.

**In the Mac app** the same rows and actions run over the core's commands `queue_message`, `queue_change`, `queue_editing`, `queue_lookup` and `queue_refresh`, and its event `cloudQueue`:

- The core reads the task every second and tells the list when it is another one.
- A new message follows the rules of every cloud message (*Sending a message* in `docs/CLOUD.md`): its key and its request are stored before it goes out, and nothing goes past one without a
  clear answer ("First try the message above again."). After a restart of the app it is in the chat again, with *Try again*. *Delete* tells the core (`queue_forget`), which then never sends it again.
- What is still on its way inside the app when the user presses Stop doesn't go out (`task_stopped`). If it met the Stop on the network and nobody can say what came of it, the core sends one more `cancel`.
- An error is a `QueueProblem`: the cloud's code and the plain values of its details, never its words.

Tests: `cloud/queue_tests.rs`. In the browser preview: `?cloud-queue`, `?cloud-queue=off`, `?cloud-queue=paused`.

Tests: `src/dev/{web-queue,desktop-queue,web-message-queue,web-two-queues}.test.mjs`; `fake-queue.test.mjs` pins the fake server's answers to the real ones. By hand: `FAKE_QUEUE=1 npx tsx src/dev/fakePhantomServer.mjs`.

### Addresses

What is open shows in the address, and the address opens it (`lib/web/address.ts`, started by
`boot.ts`; the desktop never runs it). There is no router: everything that opens something does it in
the store, and `address.ts` writes the address from there.

| What is open | Address |
| --- | --- |
| A task: running, ended, archived or without its repository | `/tasks/<task id>` (Phantom's `task.id`) |
| A new task before its first message | `/new` |
| Tasks (`Home.tsx`), the list of all of them | `/tasks` |
| Settings, Billing, Account, Insights, Root, Root's memory, the empty start page | `/` |

- **History**: opening something else is a new entry. The first address of a page load, corrections
  (capitals, a slash at the end, a query), the first message of a new task and the deletion of the
  open task replace the entry. Back and Forward write nothing. `history.state` holds only the name of
  the page at `/`, or the local ID of the draft at `/new`. The tab is always called *Suneiro*.
- **At the start** a task or Tasks in the address comes first, then what a hosted page or GitHub left
  behind (`goBackTo`), then the first task. Unsent text returns to its own chat in any case. `/` and
  unknown addresses open the first task; so does `/new` without a kept draft. Sign-in and billing
  returns count only at `/`.
- **A task that isn't in the list** is looked for with another read of the list (`findTask`). Without
  an answer the page says so and offers *Try again*. Only an answer without the task leads to
  *We couldn't find this task*, with the same words for a deleted task, another account's, Root's ID
  and an ID that isn't one (for which nothing is asked). Phantom checks the account at every read, so
  the ID is no secret.
- **Several steps at once**: only the last one counts. An answer that comes later opens nothing.
- **Signed out**: the sign-in page says that it opens the task, whether or not it exists (below).

### Same as the desktop's cloud features

These are served by Phantom exactly as for the desktop (`cloud/workspace.rs`,
`cloud/consent.rs`, `cloud/related.rs`); the web transport ports the same checks
(`lib/web/cloudOps.ts`):

- **Changes and diffs**: the Changes panel (`CloudChangesPanel`) asks for a
  revision-bound `review` workspace command and shows the changed files, stats
  and unified diff; `changed_files`/`file_diff` answer from that review.
  Commit, discard file, checkpoints and restore use the reviewed revision and
  content hash and an explicit confirmation; nothing is resubmitted after an
  uncertain acknowledgement. An open panel reads the review again when a turn ends (after
  the open action or comment, and a little later while the cloud answers `workspace_busy`).
  Once the task has ended it offers no actions and shows what the cloud saved.
- **File mentions** (`@`): the files from the task's review, plus a recorded
  `list` result, plus live directory listings (`GET /v1/tasks/:id/files`) only
  where the cloud advertises them (`features.files`). Whether such a listing
  touches a sandbox is the cloud's decision; the browser cannot promise it, and
  Phantom's production configuration does not advertise it, so on the web
  @-mentions normally offer the reviewed files. The index never holds more than
  5000 paths, however large one listing is, and skips dependency folders.
- **Pull requests**: one button in the changes panel (*Pull requests* below).
  "Push branch" and "Create PR" are gone; *Commit changes* stays, because a
  related chat starts from committed files.
- **Connecting a repository**: Settings → Cloud, and in place of the button
  (*Connecting a repository* below). It posts `/v1/repositories/connect`
  (signed-in account owner only; tenant keys cannot), opens the one-time page
  and polls its status; connected repositories then appear in capabilities. No GitHub token is
  ever stored in or readable from the browser. A private task starts from a
  branch or open pull request picked in `PrivateTaskDialog`, which reads
  Phantom's owner-only ref lookup through the web-only `private_repository_refs`
  (`GET /v1/repositories/{id}/refs?kind=branches|pulls&page=N`, answered by the
  Ploy broker with names and commit SHAs only; unknown or unconnected
  repositories answer 404, lookups are rate-limited per account). Three pages
  are read first; when the repository has more, the dialog says the list is cut
  short and offers *Load more* (up to the cloud's ten pages) or the filter. The
  dialog sends the head it showed (`expectedRevision`): the task starts from
  exactly that commit, and if the branch or pull request moved, the start is
  refused and the list reloads. A fork's pull request is listed but disabled
  ("Tasks can't start from a fork's pull request."): its code would run with read
  access to the private repository, and its branch name would come into the
  repository on publish; the transport refuses it too, and treats a pull request
  not marked as same-repository as a fork. Direction-changing and zero-width
  characters are stripped from PR titles and shown as `⟨U+…⟩` in branch names. A
  PR task never changes the repository's default branch. Pasting a commit SHA stays as the advanced
  *Commit* tab, and is the only way when the service does not advertise
  `repositoryAccess.refs`. With the broker's commit lookup (steebchen/phantom#16,
  meetploy/ploy#787) Phantom refuses a pasted SHA that is not a commit of the
  repository before the task exists. The dialog only creates a draft chat, so
  that 409 `revision_unavailable` arrives on the first send: a toast
  ("PhantomError: Pinned source revision is not a commit in this repository
  (Phantom revision_unavailable, HTTP 409)") and the message goes back into the
  composer. Without `repositoryAccess.connect.available` none of this is
  offered: *Add repository*, Settings and the GitHub lookup say "Private repositories
  aren't available in Suneiro Cloud yet." instead.
  Without the lookup, or when the broker cannot answer, Phantom checks the
  commit only when it launches the task (with its scoped grant): a well-formed but
  wrong SHA is accepted, counts against the plan and then fails at launch. The
  chat never shows Phantom's own error text (see *Failed tasks* below); a Phantom
  that names this cause (error code `source_revision_unavailable`,
  steebchen/phantom#16) shows "Suneiro Cloud could not start this task: its start
  commit is not in the repository. Nothing was started; start a new task from a
  branch or another commit." (`SOURCE_REVISION_UNAVAILABLE`).
- **More chats per task**: *New related chat* creates a child or sibling cloud
  task from a frozen `source_snapshot` of the source task's committed HEAD
  (`parentTaskId` + `sourceSnapshotId`), up to four levels. After a reload,
  related tasks hang under their source again through the task's
  `parentTaskId`; Phantom does not record child vs. sibling, so a sibling of a
  root comes back as a child.
- **Root**: one chat above all Cloud tasks, stored and run by the cloud API; the browser
  reads it, sends the user's words and clicks, chooses its model and deletes the chat
  (`docs/ROOT-CLOUD.md`). Shown only when capabilities report `features.root: true`.
- **Plan status**: Settings → Cloud shows the plan Phantom advertises in
  capabilities (`PlanStatus`) and links to *Billing* (below). The desktop's plan
  cards (`Paywall.tsx`) do not appear on the web.

### Authentication

Phantom advertises its browser client in `GET /.well-known/phantom` as
`authentication.web = { clientId, authorizePath, tokenPath, refreshPath, signOutPath }`.
Phantom serves this client itself because Ploy Auth (per-deployment email and
password accounts) has no OAuth client registry or redirect allowlist; every
credential check still goes through Ploy Auth (Phantom `docs/WEB-CLIENTS.md`).

1. *Sign in* redirects to `authorizePath` with `response_type=code`,
   `client_id`, `redirect_uri` (this app's origin + `/`), an S256
   `code_challenge` and `state`. The verifier and state are kept across the
   redirect, in `sessionStorage` and in a short list shared
   between tabs (see *Accounts* below), and are deleted on return. With them the
   app keeps the ID of the task in the address, if there is one: Phantom takes
   only the registered return address, and the ID is never sent along. On return
   the address goes from `/?code=…` to the task's at once, also after a cancelled
   or failed sign-in. The ID is checked again then. If the session of an account
   ended in this page, its task opens only for that account, and is not in the
   shared list; for another account it is dropped without a word. A link opened
   while signed out opens for whoever signs in. Signing out sets the address to `/`
   in every tab of the browser once Suneiro Cloud has confirmed it, in this one at once, and so does a tab before it loads again as another account.
2. Phantom's hosted page signs in with Ploy Auth and redirects back with a
   short-lived code bound to the challenge, client and redirect URI. The code
   expires after 60 s and is strictly single-use: Phantom records each redeemed
   code in `phantom_web_auth_codes`, so a replay gets `invalid_grant` (Phantom
   `docs/WEB-CLIENTS.md`). Redeeming it also needs the PKCE verifier, which
   never leaves this browser.
3. The app posts the code and verifier to `tokenPath` (credentialed CORS).
   Phantom returns the access token in the body and sets the refresh token as an
   `HttpOnly; Secure; SameSite=Strict` cookie. `app.suneiro.com` and
   `api.cloud.suneiro.com` are the same site, so the cookie is sent to Phantom and
   never readable by script.
4. Reloads and expiring tokens call `refreshPath` (*Several tabs* below), and sign-out calls
   `signOutPath`, both with an `X-Phantom-Web: 1` header that forces a CORS
   preflight (CSRF guard). What happens when a sign-out fails, or a refresh comes
   back for another account, is under *Accounts* below.

**Several tabs** of a browser share the refresh cookie, so they are one Ploy Auth session, and in it
every new access token ends the one before it, also in the middle of an event stream. So they share
the token, too (`webAuth.ts`), over a `BroadcastChannel`, in memory only:

- A tab that needs a token asks the others first, for 250 ms. Only without an answer does it call
  `refreshPath`, one tab at a time (`navigator.locks`), and the others take the new token over. While
  one holds the lock it waits for nothing but the network: a hidden tab's timers run once a minute.
- A tab waits at most 5 s for another one's refresh, then it goes on alone. That has to stay well
  below 10 s: for that long Ploy Auth answers a used refresh token with the same new one, and after
  that it ends the session in every tab.
- A stream that ends because there is a newer token goes on with it at once and shows no message
  (`replaced`). A 401 for a token that has been replaced meanwhile costs no new one.
- Only tokens of the same account are taken over. A tab that shows an account and hears another one's
  token leaves its own at once (*Another account in an open tab* below). A tab that learns it by its
  own refresh tells the others before it goes, so none of them hands the old token to the page that
  loads again.
- Sign-out tells the others only when Suneiro Cloud has confirmed it, also after *Try again*. They ask
  it at once and are refused. A token that was refused is never taken from another tab again.
- Without `BroadcastChannel` each tab gets tokens of its own, as before.

Tokens are never written to `localStorage`. In addition to view settings and sign-in
verifiers, Home stores plan items per account in this browser, not in the cloud.
Signing out does not clear them. Anyone with access to this browser profile can
read the titles in local storage, even when signed out. For
development, *Use a tenant API key* keeps a Phantom key in memory for the tab.

The server side (CORS allowlist, web client, cookie refresh) is in the Phantom
repository (merged as phantom #9, `27a6d81`).

## What is reused

About **86%** of the web app's UI code is the desktop UI, and about **59%** of
the desktop UI also runs on the web. Measured on this change with `wc -l` over
`apps/desktop/src/{components,lib}` + `App.tsx`/`main.tsx` (tests and dev
mocks excluded): 12,785 lines in total; about 5,000 of them only render or run
on desktop (terminal, local changes/PR panels, Conductor import, insights,
repository/model/agent settings, cloud recovery and review panels, the updater
toast, Tauri platform/transport); about 7,600 shared lines (chat, transcript
reducer, tool cards, questions, model picker, sidebar, home, command palette,
store) plus about 1,260 web-only lines (`lib/web/*`, `WebSignIn`,
`DesktopNudge`). Shared logic such as `phantomEvents.ts`, `transport.ts` and
`platform.ts` is counted as shared.

## Accounts, support and failed tasks

- **Create account** and **Forgot password?** on the sign-in screen
  (`WebSignIn.tsx`) open the same PKCE authorize request as *Sign in*, with
  `page=sign-up` or `page=forgot-password`. Phantom notes that this browser started
  it and leads on to its hosted Ploy Auth page (`authentication.ployAuth` says
  whether there is one). The password is typed there, once, and never enters this
  app; the way back goes straight on to it (steebchen/phantom
  `docs/WEB-CLIENTS.md`, "One sign-in").
- **Finishing in another tab**: the verification and reset emails open another tab,
  and a plain *Sign in* can turn into either flow on the hosted page, where the app
  can't see it. So every started flow is kept for other tabs, by `state`, in a list
  in `localStorage` (`suneiro.webAuth.pendingLink`): one-time verifier, state,
  redirect address and expiry, for 24 hours and at most 10, the latest. A return
  takes its entry out before the code is redeemed, under a lock between tabs
  (`navigator.locks`), so a verifier is used once, also by the tab that started the
  flow. Every start and every return drops expired entries; signing out drops all of
  them, also a sign-up that still waits for its email, which then ends in the
  sentence below. One object instead of a list, from an earlier version, is read as
  one entry; content the app can't read is ignored. A link opened in another browser
  ends in "Sign in once more to continue in this browser", which is not shown as an
  error.
  The trade-off: an abandoned sign-in leaves a verifier that scripts of
  `app.suneiro.com` can read for up to 24 hours, or until the next clean-up if that
  is later. Without the matching code it is worth nothing.
- **A return that signs nobody in while the browser has a session** (`signInNotice.ts`,
  `SignInNotice.tsx`): the app opens that session, and says so above everything else:
  "This browser was already signed in, so this sign-in was not used. To use another account,
  sign out first." This is the first tab's normal end when the email's link finished the
  sign-in in another one. It holds for every refused return: used already, older than a day,
  a foreign link, a code Phantom refuses, a cancelled sign-in. If the token request got no
  answer, or an unreadable one, the first sentence is "Suneiro Cloud didn't confirm this
  sign-in. This browser is signed in, maybe to another account." The code of a used or
  foreign return is never sent, so it can't replace the session. The app can't know whose
  code it was, so the message also shows for the same account; it is a status, not an error.
  It stays until it is closed, over a reload too (`sessionStorage`, with the account ID of
  the session it is about), and ends with that session, which only a clear answer decides: a
  token, a 401 or a confirmed sign-out. A 403, an unreadable answer or none keeps it. *Sign out*
  stands right under its last sentence and leads to the sign-in page. The address is added ("signed in as …") only if Phantom's answer for this
  session carries `email`; it sends none today. Without a session the sign-in page says
  what it said before.
- **Signing out** (`signOut` in `webAuth.ts`, `signOut.ts`, `WebSignOut.tsx`) clears this tab at once and then asks
  Suneiro Cloud, after a refresh that is already on its way and for at most 15 seconds:
  "Signing out…". Only a success or a 401 (there was no session any more) leads to the
  sign-in page. Anything else says "You aren't signed out yet. Suneiro Cloud didn't confirm
  it, so this browser may still be signed in." with *Try again*. `sessionStorage`
  (`suneiro.webAuth.signOut`, with the account ID) keeps that from before the request until it is confirmed, so a
  reload says it too and opens no session. A sign-in that comes back to the tab ends it.
- **Another account in an open tab** (`accountChange.ts`): all tabs share one cookie, so after a
  sign-in as somebody else in another tab, that tab's message or the next refresh here brings that
  account's token. If its account ID isn't the one the page began with, the page takes no token any more:
  whatever waits for one, a message, a retry or a queue, fails and is given up. The page
  drops its unsent text, what `sessionStorage` kept of it, and the way back from GitHub or a
  billing page, and loads again as the other account. The message above then says once: "This
  tab switched to another account, because this browser is now signed in to it. Messages you
  hadn't sent were removed from this tab. To use another account, sign out first." (with the
  address, if Phantom sends one).
- **When the start fails**: until the first reads are answered, the page says
  "Connecting to Suneiro Cloud…". Checking the session has 15 seconds, and so has each
  read until the lists were read once (`startLimit` in `webAuth.ts`); nothing later has a
  limit except signing out and the answer to a question (below), and no stream or other write ever has. If the reads are refused or get no answer, `init()` sets `startProblem` and `WebStartProblem.tsx` takes the app's place, with
  *Try again*, *Sign out* and *Help and support*, and nothing of any account. Drafts and
  the way back from a hosted page wait for a try that works. A session refresh without an
  answer, or with 429 or 5xx, is not signed out: at the start it is this page too, and later
  the user stays signed in. If a script doesn't load,
  `main.tsx` shows `StartFailed.tsx` with *Reload*.
- **Starting tasks**: `PlanGate` (`WebBilling.tsx`) says wherever a task is started
  what stands in the way, from what capabilities return: the plan can't be read
  (`plan.status: "unknown"`, or no answer; with *Try again*), there is no active plan
  (without `features.billing` subscribing isn't available, which is a fault), or no agent is `available`. The
  transport reports the last one with every read as a `cloudTasks` event.
- **Errors in words**: `lib/web/errorText.ts` turns an error into one sentence, by its
  code. Toasts and the sign-in screen use it; the desktop keeps its own texts.
- **Help and support** (sidebar and sign-in screen, `WebSupport.tsx`) links to
  Discord (`DISCORD_URL` in `lib/web/support.ts`, same as `discordUrl` in the
  website's `src/lib/site.ts`) and offers details to copy: app version, task ID,
  error code and time. Only values that look like such identifiers get in.
- **Failed tasks**: `lib/taskFailure.ts` turns what Phantom reports into one
  message per cause, shown once with the task ID, the code, the time and the next
  step (`CloudTaskFailure.tsx`). Known codes, reasons and fixed Phantom sentences
  map to fixed Suneiro sentences; for a failed turn the agent's own error is
  quoted with absolute paths, local addresses, hosts with ports and key-like
  strings hidden (`lib/redact.ts`); everything else says that the cloud gave no reason. Phantom refuses
  follow-ups to such a task, so the step is *Start a new task with this message*
  (a new draft with the message in the composer, nothing is sent); for a missing start commit it is
  another start. An unconfirmed start (`launch_uncertain`) is no failure: Phantom looks again by
  itself, so the status line says that it takes longer, without a button (the same on the desktop, which
  otherwise keeps its messages, `cloud/cache.rs`).
- **Never started**: `start_failed` ends a new task whose machine never became ready (`interrupted`; the agent never ran). It shows Phantom's own
  `message` (`notStarted` in `lib/taskFailure.ts`), as plain text, through `redact`, up to 500 characters: the code is the same whether a new task makes sense now, or
  only later because no machine can be started for an hour or longer, and only the text says that and what it cost. Phantom's `docs/API.md` asks for it.
  The app never reads the case out of the words, so it can't treat the two differently: *Start a new task with this message* is a quiet link after every
  `start_failed`, and the text box says only that the task has ended. Without a text it says `START_FAILED`, which names no cost. While Phantom tries a start again (up to 3 minutes) it reports nothing new:
  the line says "Starting the sandbox…" with the time since the message. The desktop shows the same: the core passes the text on in that `turnEnd` (`cloud/cache.rs`), and its state after it has the same words.
- **Not continued**: `continue_failed` shows Phantom's `message` in the same way. The files stay, so it never offers a new task.
- **Files after a pause**: `files_after_pause` is an `error` event in a turn that goes on, so it is no failure: no state changes, nothing is
  held, and neither the list, a notification nor Root on the Mac calls it failed. It becomes `filesAfterPause`, a note in its place in the chat, once, also after a reload. Its text is
  Phantom's own, because the names of the files are the news (`filesAfterPause` in `lib/taskFailure.ts`): as plain text,
  through `redact` (which leaves names of files such as `.env.production.local` with `files`), up to 2,000 characters. Without one the note says what is known. `compared: false` adds that commit and push are off for now.
- **Lost machine**: `runner_lease_expired` reads "The connection to the cloud computer was lost", with the command that ran:
  the newest step of kind `execute` without a result when the turn ended (`cutCommand` in `lib/transcript.ts`), and not one that
  waited for a permission. Claude's adapter calls a step `pending` while it runs. The command stands beside the failure
  (`command`), not in its message, by which a later status check finds the same failure again; the turn's end decides, also when
  a status check told the end before. It is shown as its first line, up to 80 characters, through `visible` and `redact`
  (`shortCommand` in `lib/taskFailure.ts`), which also puts "…" for what follows a flag that can carry a secret (`--token x`,
  `-u name:x`, and every `-p x`, whatever it means), and is not in the support details. Without one the sentence names none. Why a machine
  was lost is not known, so no text gives or suggests a reason, whatever an exit code or an unknown field may look like. The desktop
  has no sentence of its own for it.
- **Finished tasks**: when the last turn had completed (or the user stopped it) before the
  task's workspace ended, nothing failed (`afterFinish` in `lib/taskFailure.ts`): the chat
  stays idle and a note says that the task can't go on, with *Start a new task* (an empty
  draft that takes along what was typed or queued but never sent). A turn that was cut off is
  still a failed task. A saved diff that the cloud
  doesn't have any more (410 `artifact_expired`) reads "The changes of this task are no
  longer stored."
- **Time limit**: `execution_allocation_expired` reads "This task reached its time limit". The
  limit itself is named only when capabilities `limits.maxExecutionSeconds` fits the task's own
  `createdAt` and `executionExpiresAt` (`timeLimit` in `lib/web/phantomTransport.ts`), because the
  limit can change after a task began. The desktop keeps its message. The cloud can say
  `runner_stopped` or `sandbox_released` first and name the limit up to a minute later: the limit
  wins when the workspace was gone no more than 25 seconds before `executionExpiresAt`
  (`endedByTimeLimit` in `lib/taskFailure.ts`; a runner ends itself 15 seconds before it). An earlier
  reason, and that of a task the user stopped, stays. These sentences are for a task without a `pauseState`; with one, the next point counts.
- **Paused at the time limit, and Continue**: the cloud can keep the files of a task whose time is up, of one whose machine stopped answering, and of one that ended in any other way. The task's own
  `pauseState` alone decides (`pauseOf` in `lib/taskFailure.ts`), never its status, a code, a clock or an event's text:
  `pausing` (the machine is stopping; Send is off), `paused` (**Continue**) or `files_gone` (it has ended; *Start a new task*).
  The first two are a quiet note above the text box (`PauseNote` in `Chat.tsx`). An event at the limit names no failure until the task was read.
  The task's `pauseReason` only chooses the words (`pauseText`): `paused_at_limit`, `paused_machine_lost`,
  `task_requests_used_up`, `task_ended`, and for any other one a text without a cause. Model requests that are used up are also the code of the turn's failure, which
  shows the cloud's own sentence, since only that has their number. A reason in `PAUSE_NEWS` makes the page read the task at once.
  A cloud that sends no `pauseState` changes nothing: the task ends at its limit as above. So the web app and the cloud can go live in any order.
  - **Continue** is the person's next message: the text in the box, or "Continue" (`actions.continueTask`). It is a paid turn, so nothing sends it
    by itself: no timer, reload, reconnect or queue. Right before it the transport reads the task again (`stillPaused`), and the message goes out
    without `whenBusy`, so that a second window's message is refused instead of waiting for a turn of its own. An unclear answer is treated like that of every
    message; only after the cloud's own `operation_uncertain`, with the task still paused and no message under the key, the next click has a new key.
  - A refused one goes back to the text box, and why stands in the note (`pauseProblem`). After `continue_failed` the text comes back, too, unless the page was loaded again since: then it is only in the chat.
  - While `pausing` the task is read every 30 seconds (`pauseTiming`), for as long as it takes. A copy of the task from before an accepted message is read again.
  - Images can't be sent to a paused task. Waiting messages say "Not sent: the task is paused." and have no Send until it goes on; then the person sends them.
    Changes shows what was saved last and asks no machine, and no pull request is offered.
  - Archived, such a chat has no Continue, and one that is restored is paused as before. Archived or deleted in another window counts more than
    `paused`: Continue then sends nothing, and an old answer that still says `paused` brings no deleted chat back. A cloud that says nothing about its
    archive restores a `paused` one, however it ended (`restorableUntil`).
  - **`task_ended`** is any end before the limit: a Stop, a failure, or the agent's program ended. The note says when it goes on
    while it stops (`GO_ON_IN` in `lib/taskFailure.ts`, the only place for that time), and then until when the files are kept: the cloud's own `keptUntil`, with its time, and no date without one.
    After a failure the task's own error stays in the chat beside the note, also once the task goes on; it offers no new task, because this one goes on
    (`snapshotFailure`, `stays` in `lib/transcript.ts`). After a Stop nothing failed, also when the machine was gone before the turn could end as stopped.
    The cloud begins with this pause about a minute after a Stop, and no event says so: the page reads a stopped task ten times, every 30 seconds
    (`watchPause`). A message in that minute goes out as always; one after it is refused with `pause_pending`, and then the note is the whole answer.
  - Tests: `src/dev/{web-continue,web-ended-task}.test.mjs`. By hand: `POST /__sandbox?do=limit` (or `stopped`, `failed`, `exited`), then `do=paused` or `do=gone` (`fakePhantomServer.mjs`).
  - **In the Mac app** the note, its words and *Continue* are the same (`PauseNote`, `pauseText`). The core says what the task says (`cloud/pause.rs`, event `cloudPause`), and `fromPause`
    makes the web's state of it. An event that the task has ended waits in the core until the task was read, so a pause never looks like a failure; one that an older chat has stored goes with the pause or
    with the next message (`isCoreEnd`). `send_prompt` with `goesOn` reads the task right before it sends, as `stillPaused` does. The core reads it every second anyway, so there is no `pauseTiming`.
    Tests: `cloud/pause_tests.rs`, `src/dev/desktop-queue.test.mjs`. In the browser preview: `?cloud-paused=<pauseReason>`, with `&pause=pausing` or `&pause=files_gone`.
- **Too much output**: `turn_log_limit` on an `interrupted` event reads "This task stopped because one
  turn produced more output than Suneiro Cloud can store", with what to ask for next time. The cloud's
  other storage codes (`storage_pressure`, `storage_limit`) have no sentence of their own yet: the chat says that
  there is no further reason, and shows the code. The desktop doesn't name any of the three.
- **Ended tasks** take no message: Send is off as soon as the task's state, the reason it names
  (`availabilityReason`) or its events say that it can't go on (`hasEnded` in
  `lib/taskFailure.ts`); `idle` alone doesn't mean that it can. The text and the queue stay. A
  message that is refused because the task ended meanwhile stays in the chat, with *Start a new task*. A
  failed turn keeps its own reason, whatever happens to its workspace later. Without a plan the
  chat offers no new task, and says that starting one needs a plan.
- **Commands** (also in the desktop's Cloud chats, never in local ones): a permission question
  shows the agent's question and then the command once (`lib/permission.ts`). Codex's
  "Proposed Amendment" and "Available Decisions" are left out only when they are exactly the
  command shown and decisions the app knows. "Rule for commands that start with this" shows only the
  request's own field (`rawInput.proposed_execpolicy_amendment`), never a text, because the agent writes the question. A command that is cut on screen says so, and its characters are drawn in the order they run. A step shows its
  recorded output (`lib/commandResult.ts`: `rawOutput.formatted_output` when there is no
  `content`), and raw data, named so, only without one. A command that ran and ended by itself with another exit code than 0
  is not marked as failed. "The start of this output may be missing." appears when `source` is
  `unified_exec_startup` and it ran for 100 ms or longer: Codex can miss what a command prints first.
- **File edits** (in every chat): a permission question about files shows each file with its change, from Codex's own list
  (`rawInput.changes`) or else the diffs of the request (`lib/editPermission.ts`, `EditPermission.tsx`). A
  change that isn't all in view says so and opens with one click, one that the request doesn't
  describe says that it is missing, and whatever else the request carries is named below it. No request
  says whether a file exists: one that is written whole is never called new, and the box says that
  its content is replaced if it does.
- **Answers** (permission questions in every chat): the chosen one is marked and all are locked at the click, in
  the window's memory only (`Permission.answer` in `lib/store.ts`), so a reload shows what the cloud
  has: an open question, or none once it reported `request_answered`. An answer that failed gives the buttons back with the reason.
  On the web so does one without a reply 15 seconds after the click (`answer` in `lib/web/phantomTransport.ts`),
  and nothing is sent after that. A session refresh it waits for is not cut off.
- **A question that waits** (`lib/web/waiting.ts`; web only): one list of all open questions, the oldest first,
  drives everything below, so an answer in any browser, the end of the task, a sign-out or another account ends it all.
  - The tab's title is "Question waiting · Suneiro", never with the task's title (it would stay in the
    browser's history), and its icon has a mark.
  - One rule says which questions are open, for the stream, the replay after a reload, the task's own copy and the list
    (`EventLog.isOpen`, `settle`): one is open while its turn runs and nothing has closed it. It is closed by an answer, by `response` or
    `resolvedAt` in `pendingRequests` (or when a newer copy doesn't list it), by the end of its own turn and by the end of the task. A
    replay shows no question until all events and the task were read, so one that is over doesn't flash and isn't told again.
    When the list says that a task no longer waits while a question of it is shown here, the task is read once more.
  - A notification (`lib/web/notifications.ts`) while the tab is hidden or another window is in front, once per
    question in this browser. None comes while the user looks at Suneiro in another tab (Web Locks, where the
    browser has them). The browser's own prompt opens only at *Turn on*, offered once after the first Send and in Settings;
    Settings also says when the browser blocks them. Chrome on Android shows none, because a page there
    needs a service worker for it, and Safari on iOS has them only for apps on the home screen. Any other browser that allows them
    and then can't show one is known after the first try: Settings then says so. A notification goes with its page.
  - `WaitingLine` (`components/TaskLine.tsx`) is a line above every page while the question isn't on the screen; on a phone also
    when the Changes panel covers it.
  - The question's box says how long it waits, from the `deadline` of the task's own copy (`pendingRequests`) or the end of the
    task's time. The `deadline` in the question's event is the runner's (a day) and is not used, so a new question is read
    from the task at once.
  - A question that ended without an answer leaves a line in the chat, also after a reload. Phantom writes `request_answered` for every answer and nothing
    when a turn ends with an open question, so that is how the two differ (`EventLog.asked`).
    A hidden tab then says "A question got no answer" and not "Finished".
  - A question without choices shows its text and that it can't be answered here (also on the desktop).
  - In the task list the dot and the row's second line say "Needs your answer".
  - On a phone the question's box takes at most the room above the text box and scrolls inside, so its answers and Stop stay on the
    screen. On a very low screen (a phone held sideways) the whole box scrolls, and Stop stays.
  - The page follows a task it hasn't opened from the moment the list says `waiting_for_input`. The list is read every minute, in
    a hidden tab only while a task runs that the tab doesn't follow. So such a question can show up to a minute late, later if the browser slows hidden tabs.
- **Status** (`lib/cloudStatus.ts`; also in the desktop's Cloud chats): one line below the last message
  says what is happening until the answer, from what Phantom reports and never from a timer: sending,
  waiting to start, the start with its `step` (`sandbox`, `repository`, `agent`; without one, or with one
  the app doesn't know, "Starting the cloud computer…"), the agent is ready, waiting for the model,
  working. The time beside it counts from the message's own time in the cloud, so a reload doesn't
  reset it; a screen reader hears the text once per change, not the counter. While the connection is
  lost the line is gone and the notice above the composer says so. The sidebar's dot has the same words.
  Without a running turn there is no line: not between the end of a turn and the task's `idle`, not while the chat is
  read after a reload, and not when the workspace only wakes up for the Changes panel (`EventLog` leaves such a start out, so
  a message typed meanwhile goes out and doesn't wait for a turn). Phantom's `ready` is only an event; the task itself stays
  `provisioning` until the first message runs, so a read of the task doesn't take "The agent is ready…" back (`EventLog.start`, `cloud_start` in the desktop core).
  The desktop core passes on the same `phase` (status, step, late) with `SessionState`. History that an older app saved has
  none until the task is read again: then all of a start is "Starting the cloud computer…", and a follow-up is "Sending…".
- **"Worked for"** at the end of a turn leaves out the time in which a question waited for the user (`waited`, from the
  times of the questions' own events). The desktop and Root's chat count all of it.
- **A lost connection**: when the browser is back online the open chat asks at once, instead of waiting for the end of its
  pause (up to 30 seconds). A stream that the cloud refused keeps its pause.
- **A step that never got its end** (also in the desktop's Cloud chats): once its turn has ended it has the plain circle of a step
  without a status, neither a spinner nor a result. A result that comes later still counts.
- **The note of a finished task** is the last thing in the chat: when the status says that the task has
  ended, the events are read once more first, and events that still come later stand before the note.
- **Mode**: the composer says *Plan* when the task plans, *Auto* while the agent reports a mode
  that never asks, and *May ask* while it reports one in which it may (`lib/web/agentMode.ts`).
  Without a reported mode, before the task exists, or in a mode the app doesn't know, it says
  *Plan off*: the web never assumes a mode. A switch that the cloud or the agent refuses is
  taken back.
- **The task's model** (`CloudModel.tsx`, `lib/cloudModel.ts`; also in the desktop's Cloud chats): `agents[].models` of the available
  agents says what may be chosen, `modelDetails[].name` only how it is called. With one model the composer shows its name as text. With two or
  more a chat without a task has a menu; a task keeps its model. Every choice goes through `configure_cloud_session` and counts for its chat only.
  A message sent while a choice is being stored stays in the text box and goes out once it is stored (`modelChoices` in the store). If the choice
  fails, or the user meanwhile changes the message, leaves the chat or signs out, it isn't sent. When the model is no longer offered nothing is
  sent and nothing switches by itself: the user chooses another one or, in a started task, starts a new task. The Mac says the same sentence
  when the cloud refuses a model that it still lists (`unsupported_model`), and the message goes back to where it came from.
- **The task's machine** (`CloudMachine.tsx`, `lib/{cloudMachine,machineStore}.ts`; also in the desktop's Cloud chats and settings): `machineSizes`
  of the capabilities says which ones there are, what they have and which one a new task gets (`selected`). The app has no list of its own; with
  fewer than two usable ones it shows, asks and sends nothing. The settings change the account's default (`PATCH /v1/settings`): shown is only
  the cloud's answer, and it is kept nowhere in the app. In a chat without a task the user can pick another one for that task. The pick is stored
  with the chat (the draft on the web, `cloud_size:<session>` on the Mac) without asking the cloud, goes out as `machineSize` of
  `POST /v1/tasks`, and is fixed once the first message is on its way; the same message again carries the same one. Without a pick the field
  isn't sent, and a related task takes none over. The list can change while the app is open, and the choice can begin or end with it (the cloud
  decides that by account): every look at the page reads it again, on the Mac while a new task or the settings are open. A picked machine that
  is no longer offered, alone or with the whole choice, goes back to the default with a notice; if only the cloud knew it, nothing starts and
  the text is back in the text box. A refusal for the machine (every code that starts with `machine_size_`) is one sentence, and nothing is sent
  again by itself. A started task shows the `machineSize` that the cloud reports for it, also when the choice has ended: the page remembers the
  numbers it was offered until a reload or a sign-out. Without a size, or without its numbers, it shows nothing.
- **No Plan for Codex**: the installed codex-acp can't plan, so with Plan the task doesn't start
  and a later switch is rejected. The composer, ⇧⇥ and the palette don't offer it (`canPlan`),
  a new task is sent with `plan: false`, and the mode is a word without a button, shown once the
  agent reports it.
- **Default branch**: capabilities don't name it. The app asks once per repository when a chat
  of it is opened (GitHub for a public one, the ref lookup for a private one); until it knows,
  the header names no target branch. It also names none that is the branch shown before it.
- **Codex's notice** that it has no metadata for a model is left out of the chat
  (`lib/phantomEvents.ts`): only a piece of a Codex answer that is exactly that sentence. Every
  other warning is shown.
- **How long archived chats are kept**: see *The archive*.
- **How long chats are kept** is only said as far as `limits.retentionDays` says it
  (`lib/retention.ts`, the one place for these sentences): a number of days from the
  task's creation, `null` for "until you delete them", and nothing when it is missing.
  Expiry and permanent task deletion both keep the visible Root conversation. They remove task access and task-derived saved entries.
  Once a task's storage period is over Phantom deletes its events and answers
  `resync_required`; the task then opens with that explanation and no stream.
- **Deleting a chat**: *Delete task* is in the chat's menu (`ChatMenu` in the header and in
  Tasks, also for archived ones; right-click in the sidebar), after a confirmation
  (`DeleteChat.tsx`, wording and refusals in `lib/web/deleteChat.ts`). It is
  `DELETE /v1/tasks/{id} {confirm: id}`. Phantom marks the task as expired, ends its
  storage period at once, then erases its events, commands,
  images, results and sandbox; a bare record (IDs, repository, commit, agent, turn times)
  and the plan usage stay, as do pushed branches and pull requests on GitHub. It refuses
  during a turn (`turn_active`). The confirmation explains that Root keeps its conversation, not access to the task ([ROOT-CLOUD.md](ROOT-CLOUD.md)). The chat leaves the list only once Phantom confirmed, or
  answered 410, or 404 while the account still has the repository. The owner may delete without
  the repository too; an older Phantom answers 404 to that although the chat still exists, so
  the task is read then, and the chat stays with the reason unless the task says that it is
  deleted. A turn can't be stopped without the repository, so the app says to wait for it. An
  unconfirmed deletion is never sent again by itself. `workspaceDeleted` then clears the
  chat from the store and, through `lib/forgetChat.ts`, from every cache and from the
  browser's storage. An older Phantom lists a deleted task until it is erased; `isDeletedTask`
  (`lib/retention.ts`) leaves it out, and tells it from a task whose period ran out.
- **Back from GitHub**: while a repository is being connected, `lib/web/consentReturn.ts`
  checks it when the tab is looked at and every five seconds, until 35 minutes after the link's
  end, and then once more: the link lives 5 minutes, the browser that opened it then has 30, and the cloud takes up to 3 to find out
  about an approval whose answer was lost. If that last look gets no answer, the page says that it doesn't know. On approval it
  refreshes the repository list and reopens the unsent draft the user came from.
  The browser may discard the tab meanwhile, so the draft and its text are kept in
  `sessionStorage` until GitHub is done or the user signs out (images are not).
- **Narrow screens** (below 768 px): the sidebar is a drawer behind a menu button
  and the changes panel covers the chat. These classes are only added when
  `IS_WEB`. In the drawer a chat is one line: status, title, model, menu
  (`PhoneRow` in `Sidebar.tsx`, chosen by `lib/narrow.ts`). The title keeps its space: the
  model's short name (`shortModelName`), or "Needs your answer" in its place, shows only when
  it fits beside the title in full. A screen reader always hears the full name.

## Pull requests

A cloud task ends in a pull request: one button, one form, one click. Web and Mac use the same
components (`CloudPullRequest.tsx`), words and rules (`lib/cloudPublish.ts`), and run
(`lib/publishRun.ts`, state in `lib/publishStore.ts`). Only sending and watching a step exists twice:
`publishStep` in `lib/web/phantomTransport.ts` and `crates/core/src/cloud/publish.rs`.

- **Shown only when the cloud offers it**: `features.gitPublish`, the scope `git:publish`, a
  repository with `read` and `publish`, and `task.publish.available` with a `branch` that is exactly
  `suneiro/task-<task id>`. Any other name counts as not offered, and nothing is asked for then. With
  `reason: "connected_later"`, or a repository that isn't connected, there is a row with *Connect on
  GitHub* instead, if connecting is offered.
- **The steps** are commit, push and `pr`, each bound to the revision and content hash the one before
  returned. No request has a `branch`: the cloud fills in its own, and only `task.publish.branch` is
  accepted in the answer. Before the first one the review is read again; if the files aren't the ones
  that were shown, nothing is sent. Of a picture the diff says only that it changed, so another
  revision is taken only when it is the task's last commit, with this content hash, and that commit was
  asked for with exactly the revision and content hash that were shown. Closing the panel stops nothing; a reload ends after the running
  command, and nothing is tried again without a click. Meanwhile this chat sends no message.
- **Never twice**: GitHub refuses a second pull request for the same branch and target, and accepts
  one for another target. So as soon as the task has a `pr` command, its target is locked, whatever
  became of it. It is read from that command's `payload.base` (when the form opens, before *Try again*
  and right before step 3), never from the page; if it can't be read, nothing is sent. Only the code
  `base_not_found` unlocks it, never a text. A request without an answer is asked for under its key
  (`GET /v1/operations/{key}`) and not sent again; its key, step and target are stored before it goes
  out (`lib/web/publishMemory.ts`, on the Mac `cloud_commands`). What only the cloud can close: two
  devices with different targets, where the first pull request is finished between the other one's
  last read and its request.
- **A step that never ends**: the cloud sets no end to a command. After `UNFINISHED_MS` (5 minutes,
  counted from the command's `createdAt`, so a reload doesn't start it again) the chat's text box is open
  again. The step is still watched, nothing else is sent, and the target stays locked. When it does end,
  the page says how; the next step waits for a click. The cloud itself refuses messages while a command is
  pending (`workspace_busy`): such a message stays in the chat with *Try again*, on the Mac in the text box.
- **What is done** comes from the task's events `workspace_queued` and `workspace_result`
  (`workspaceCommand` in `lib/phantomEvents.ts` and `cloud/cache.rs`), so the row with the link is there
  after a reload, on another device and when the machine is gone. A result with `url` **and** an error
  counts as opened. Only `https://github.com/<owner>/<name>/pull/<number>` becomes a link.
- **Update pull request** is there once a later turn changed something: steps 1 and 2 only.
- **Time**: `executionExpiresAt` of the task. Under 2 minutes the button is off; an ended task says so.
- **After a pause that lost files**: 409 `files_not_compared` refuses commit, push, `pr` and a related task's snapshot until the task has paused
  and a message continued it. The note says so, with *Copy patch* (and *Download patch* in the browser) in place of *Try again*; the button is off until
  another turn has ended, because the cloud sends nothing when all is well again. In the panel only *Commit changes* is off then, until the
  changes are read again (`FILES_NOT_COMPARED` in `lib/cloudPublish.ts`). The app never switches it off by itself before the cloud has refused.
- Codes choose the words, never the cloud's text. Without them (an older service) the words are those
  for a step that wasn't confirmed, and the target stays locked. The code and the time are in *Copy
  support details*.

### Connecting a repository

`ConnectRepository.tsx` and `lib/repositoryConnect.ts`, web and Mac. It asks for `read` and `publish`, or
only `read` where publishing isn't offered. The one-time address is opened once and never stored.

On the web the tab opens in the click itself (`lib/web/loadingTab.ts`) with a page of ours, and goes on once the cloud has
answered: an address that comes after a request would be blocked as a popup. The tab has no opener and an emptied copy of
`sessionStorage`. The request goes out with the capabilities that are known. The tab closes when the address is refused, takes over 45
seconds, or the user cancels, reloads or changes the account; a late answer opens nothing. Where the browser opened no tab, or the user
closed it, the address waits in memory for *Open GitHub*, for as many clicks as it takes until a tab has it. Right before it is used,
there and at once, it is checked against the account and the capabilities as last read: another account, another origin, or a right that
was asked for and is gone drops it, and nothing opens. Whether the tab is still open says nothing later: GitHub's side cuts the two
apart, so only the status of the connection counts. Each connection has its own look (35 seconds at most), so one that hangs never
holds up the next; the kept drafts go only with the end of the one that is waited for, however it ends (`cloud_end_connection`). A
late answer of an attempt that was given up keeps nothing, and drafts that a reload or a hosted page needs stay.

One approval can connect several: `selection.repositories` then lists them all (`selection.repository` is one of them, and the only one
from an older cloud). They come into the repository list; a task keeps the repository it has. Private
repositories count as available only with `connect.available` **and** `features.privateRepositories`; a
private one that comes back without it isn't offered. *Manage or disconnect* opens
`<connect origin>/github/repositories`: there is no API for disconnecting. A task that started before its
repository was connected can't open a pull request.

## Not feasible in a browser

These need the user's machine, so the web app hides them and the banner points
to the desktop app (`https://github.com/steebchen/suneiro/releases/latest/download/Suneiro.dmg`,
`https://suneiro.com/#download`):

- **Local repositories and git worktrees** (add folder, recents, workspaces
  folder, branch prefix/renaming, sync/merge base, local checkpoints, open in
  editor): a page cannot run `git` or read and write the file system.
- **Local agents** (Claude Code, Codex, OpenCode CLIs, agent detection,
  install/login terminals, the local model loadout): they are processes on the
  user's computer, signed in with the user's own subscriptions. Local
  credentials never leave the machine, so they cannot be used from a server
  either.
- **Terminals and setup/run scripts**: they need a local PTY.
- **GitHub PR tools via `gh`** (create/merge PRs, checks, PR tab, PR-based
  workspaces): they use the local `gh` login and a local checkout.
- **Folder and file-path pickers, dropping files from Finder**: browsers expose
  file contents, not paths. (Pasting and the image picker work.)
- **Updater**: a static site is always the latest build.
- **Conductor import**: reads Conductor's local database and worktrees.
- **Delegation MCP bridge**: a private Unix socket between local agent
  processes.
- **Computer use and mobile pairing**: a local accessibility helper, Chrome
  extension socket and in-process encrypted relay.
- **Local usage and insights**: the desktop records usage rows in its SQLite
  database; the web keeps nothing and shows only what the agent reports in the
  chat: the tokens, or the cost at API prices (*under $0.01* below one cent),
  with the words *at API prices, no extra charge* only if the task itself says
  that it runs on the included model (`agent.credentialSource` is `ploy_ai`).
- **Native menus, dock badge, OS notifications, error reports**: replaced by
  keyboard shortcuts, the Badging API where supported and Web Notifications (a finished
  task while the tab is hidden, a waiting question also while another window is in front),
  once the user turned them on (*A question that waits*); the web build sends no telemetry.

## Feasible, not in this version

Phantom can serve these, but the web transport does not implement them yet; the
features are reported as unavailable so the UI hides them:

- Resource recovery (`recovery`) and provider API-key connections.
- Email/password sign-up and password reset inside the app (the hosted pages
  handle accounts, below).

## Account and billing

Two pages next to Settings (`page: "account" | "billing"`), opened from the
sidebar, Settings → Cloud and the command palette. State and wording live in
`lib/web/billing.ts`, the pages in `WebAccountPage.tsx` and `WebBilling.tsx`.

- **Account**: account ID, email (only if the sign-in answer carries `email`;
  Phantom sends none today), the plan with the way to Billing, *Sign out*, and *Change password* through the hosted
  reset page. There is no API to delete an account, so that section leads to a mail to
  privacy@suneiro.com from the account's address, not to support, which is a public Discord.
- **Billing** reads the plan from `GET /v1/capabilities` (`plan`,
  `features.billing`) and says it in plain words: state, paid until, cancelled at
  the period's end, failed payment, ended. *Subscribe* is
  `POST /v1/billing/checkout {planId}`, *Manage billing* is
  `POST /v1/billing/portal` (steebchen/phantom#35); both answer with a hosted page
  that opens in the same tab. Without `features.billing`, or after a 503, the page
  says that billing isn't available and shows neither button.
- **Plans on offer**: capabilities carry no plan list, so the choices, their prices and what they include are
  `PLANS` and `PLANS_ON_SALE` in `lib/plans.ts` (all three; the desktop's plan cards offer the same). The accounts
  service must have the same ones on sale (`BILLING_PLANS_ON_SALE`), or checkout answers 400 `unknown_plan`. The hosted
  checkout shows the price again. Under the plans are links to the terms and the
  refund policy on suneiro.com; nothing says that anybody agrees to them.
  The model requests a day are in `DAILY_MODEL_REQUESTS` there and the sandbox minutes a month in `MONTHLY_SANDBOX_MINUTES`,
  and nowhere else in the apps; they must be the accounts service's (`GET /v1/plans`), because capabilities report only the
  present plan's.
- **What is never shown**: about the account's own plan, a price, an amount or a limit the API did not send; and credits,
  because nothing counts them yet. Usage is shown as reported.
  *Time per task* is capabilities `limits.maxExecutionSeconds`. *Tasks at once* is
  `limits.maxActiveTasks`, and only while the plan's own cap can't be the lower one. The
  plan's numbers for these two are never shown.
- **From the website**: `https://app.suneiro.com/?plan=<id>` opens Billing with that plan marked, after the sign-in if
  one is needed (sessionStorage, so not over an email link that opens another tab). An unknown ID is ignored, and nothing
  starts a checkout but the button.
- **Tasks of schedules** (`task.schedule`, only from a cloud with `features.schedules`): `isScheduled` in `lib/store.ts` keeps them out of the sidebar, *Tasks*, their
  numbers and the keys 1 to 9, until one asks something or the user did something with it (`kept`). One line at the end of both lists says how many there are and
  shows them. In Root's chat a card about a schedule has a table (`cardParts`; a text in another form is shown whole), a run's note names its schedule, and
  `schedule_paused` is a row. The browser's time zone goes to `PATCH /v1/settings` once per start, if the cloud has another one.
- **A turn that ended with a question** (`turn.asks` of the last turn, set by the cloud): the task counts as *Needs your answer* in the list, the badge and Root's row
  (`workspaceActivity`), also if its chat was never opened, until the user's next message is on its way. Its notice says so in place of *Finished*. In the chat the
  question is the agent's last text, answered in the text box. The Mac app does the same (`asks` of `cloudTask`). A cloud without the field changes nothing.
- **The page of schedules** (`/schedules`, `components/Schedules.tsx`, only with `features.schedules`): list, one schedule with its runs, form. All of it is
  `/v1/schedules` (`lib/web/schedules.ts`): the service works out the times (`preview`) and names the limits. A change whose answer was lost keeps its
  `Idempotency-Key` for the same change again. The form has no model and no computer: a schedule keeps the ones it has, and Root can change them.
- **Before the first task**: `FirstTaskNotice` above a new task's text box says that the agent works without asking first
  and what it can reach, until it is confirmed once in this browser (localStorage). It doesn't block sending. The Mac app shows the same above a
  new Cloud task's text box, once per account. The wording is
  the owner's, and true only while the service lets tasks with `plan: false` run without asking. Older tasks can still ask.
- **Coming back**: set the accounts service's `CHECKOUT_SUCCESS_URL` to
  `https://app.suneiro.com/?checkout=success`, `CHECKOUT_CANCEL_URL` to
  `https://app.suneiro.com/?checkout=canceled` and `PORTAL_RETURN_URL` to
  `https://app.suneiro.com/?billing=return`. The plain address works too, for the
  tab that left. The result only decides what the page says and how long it waits:
  up to 60 s after a finished checkout (15 s otherwise) it reads the plan every
  3 s; only an entitled plan from Phantom counts as active. While a finished
  checkout is unconfirmed, *Subscribe* is not offered again. The plan is
  also read again when the page is looked at (at most every 10 s), when a turn or a task ends and
  when a new task is opened, because it can be bought or end elsewhere. A message never waits for
  that read, nor for any other of capabilities: until there is a new answer the last good one counts
  (`knownCaps` in `phantomTransport.ts`, dropped on sign-out), and Phantom decides about the message.
- **Drafts**: before leaving, the unsent drafts, their text and the open task are
  kept in this tab's sessionStorage (at most an hour, for the same account,
  removed once the plan is active or on sign-out). Images are not kept; the page
  says so when there are some.
- **Without an active plan** nothing is started: `PlanGate` above a new task's
  composer, in the private-repository dialog and on the empty start screen says so
  and leads to Billing; the send button is off, in a new draft and in a chat that already ran, and a refusal
  (402 `plan_required`) leaves the message in the chat with *See plans*, or *Billing* while subscribing isn't available; both open the
  Billing page. What happens to existing chats is
  said only as `lib/retention.ts` knows it. Phantom refuses new messages to existing tasks as well, so their composer
  says that.
- **Suneiro Cloud full** (429 `project_budget_exhausted`, web and desktop): the message stays in the
  chat with its images (on the desktop it goes back to the composer), and the app says that Suneiro Cloud is full right now
  and what helps. No paywall, since no plan helps, and nothing is resent
  by itself. Phantom sends this code when all places are taken, when too many turns run at once and when the turns
  of all customers for the day are used up (they renew at midnight UTC). All sentences are in `cloudFullText` (`lib/plans.ts`):
  - A refused **new task** on the web: the app reads the task list once, for 5 seconds at most, and says which places the
    user's own tasks hold, until when, and that deleting a finished task's chat or stopping a running task frees one. A task holds a place
    until its `executionExpiresAt`, finished or archived too, unless it was stopped, failed or lost its sandbox.
    Neither the tasks' titles nor other customers' tasks are ever named.
  - Everything else (a follow-up, which needs no new place, the desktop, no own task, no answer from the list): try again in a few minutes, or after midnight UTC, in the browser's time.
  - `details.limit`, which Phantom doesn't send yet, is read strictly: `sandboxes` means the places, `dailyTurns` the day's turns
    (`details.resetsAt`, else midnight UTC). Anything else counts as not said.
- **Account limits** (429, the same on every plan, so no paywall): `daily_limit` counts the turns
  of the last 24 hours, not of a UTC day; 402 `plan_limit_reached` with `dailyTurns` reads the
  same, because the 24 hours still apply after its reset at 00:00 UTC. With `dailyModelRequests` the plan's model requests of
  the UTC day are used up, and it says from when they go on (`details.resetsAt`). `concurrency_limit` means
  too many running turns, or with `details.limit: "sandboxes"` too many held tasks: a finished
  one counts until its time is over, up to about two and a half hours after it was created. `account_changes_rate_limited` means too many added
  repositories or changed connections; it says when to try again. The words are in `accountLimitText` (`lib/plans.ts`) and,
  for the desktop, in `cloud/http.rs`.

## Deploy (static hosting on Ploy as app.suneiro.com)

Do not deploy production from this document without approval; it describes the
setup and the exact commands.

1. Phantom: set the web origin allowlist to `https://app.suneiro.com`, register
   the web client with redirect URI `https://app.suneiro.com/`, and configure
   the cookie-sealing key (see Phantom `docs/WEB-CLIENTS.md`). Without an
   allowlisted origin Phantom sends no CORS headers and the browser refuses
   every call.
2. Build: `pnpm --filter desktop build:web:production`. It pins
   `VITE_SUNEIRO_CLOUD_ENDPOINT=https://api.cloud.suneiro.com`; the
   fallback in `lib/web/boot.ts` is the same. For staging, set the variable to
   `https://cloud.suneiro.com`.
3. Ploy static project `00028nRbNyoReJDwSkqH`, configured by the committed root
   [`ploy.yaml`](../ploy.yaml) (`kind: static`, `base: apps/desktop`,
   `build: pnpm build:web:production`, `out: dist-web`). Ploy installs from the
   repository root (root `pnpm-workspace.yaml` and `pnpm-lock.yaml`, no lockfile
   in `apps/desktop`) and runs the build in `base`; `out` is relative to
   `base`. Endpoint changes go through that script, not project env vars.

   The app uses `/`, `/new`, `/tasks` and `/tasks/<id>` (*Addresses* above; sign-in
   returns to `/?code=…&state=…`). Ploy answers every missing path without a file
   extension with `index.html`, so no rewrites are needed. Scripts and styles load
   from `/assets/`: keep Vite's `base` at `/`.
4. Headers: Ploy static hosting cannot send custom response headers, so web
   builds inject `<meta>` tags instead (`webCspPlugin` in `vite.config.ts`):
   `Content-Security-Policy: default-src 'self'; script-src 'self'; connect-src 'self' <endpoint origin> https://api.github.com; img-src 'self' data: blob: https:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; object-src 'none'; base-uri 'self'; form-action 'self'`
   and `referrer: no-referrer`. `connect-src` follows
   `VITE_SUNEIRO_CLOUD_ENDPOINT` (`https://api.cloud.suneiro.com` for
   production). A meta CSP cannot express `frame-ancestors`, so the static app
   has no clickjacking header; the sign-in form lives on Phantom's origin,
   which sends `frame-ancestors 'none'`.

### Deploying app.suneiro.com

From a clean `origin/main` (after the change is merged), in a worktree:

```sh
cd ~/projects/suneiro/suneiro-app
git fetch https://github.com/steebchen/suneiro.git main:refs/remotes/origin/main
git worktree add --no-track -b deploy/web .worktrees/web-deploy origin/main
cd .worktrees/web-deploy
# local pre-check: the same build Ploy runs
pnpm install --frozen-lockfile && pnpm --filter desktop build:web:production
grep -l 'api.cloud.suneiro.com' apps/desktop/dist-web/assets/*.js                 # must match
grep -oh '[a-z.]*cloud\.suneiro\.com' apps/desktop/dist-web/assets/*.js | sort -u  # only api.cloud.suneiro.com
# preview: a non-default remote branch builds a preview deployment, not the custom domain
ploy push deploy/web --project 00028nRbNyoReJDwSkqH --remote-branch preview --ttl 10m
# production, once the preview built and loads
ploy push deploy/web --project 00028nRbNyoReJDwSkqH --remote-branch main --ttl 10m
cd ../.. && git worktree remove .worktrees/web-deploy && git branch -D deploy/web
```

Each deploy is a fast-forward of the Ploy repository's `main` from the new
`origin/main`; never use `--force`.

Request nothing from `/assets/` of the new build before Ploy reports the
deployment as `success` (`ploy api deployment list --project
00028nRbNyoReJDwSkqH --branch main --limit 1`), not even to see whether it is
live: Ploy's edge keeps the 404 of a file that isn't there yet for 4 hours, also
after the deployment, and the app then often doesn't start. A build can wait
minutes for its machine. Ask Ploy, then look at `x-ploy-deployment-id` of `/`,
and only then at the files. If it happened, roll back: the earlier build's files
have other names.

## Tests

- `src/dev/phantom-events.test.mjs`: event normalization against
  `src/dev/fixtures/phantom-task-events.json` (Phantom event pages and a task
  snapshot), replay safety and snapshot events.
- `src/dev/transport-contract.test.mjs`: both transports implement
  `Transport`; every web command is a Tauri command called from `api.ts`; the
  web transport against an in-memory Phantom (`src/dev/fakePhantom.ts`): drafts,
  task creation, replay + SSE, answers with versions, uncertain sends, images,
  public repositories, PKCE sign-in.
- `src/dev/web-image-size.test.mjs`: the limits for images, at the text box and in the transport, against the
  fake's own ones, which are Phantom's.
- `src/dev/web-gaps.test.mjs`: review, per-file diffs and the mention index;
  revision-bound commands; push/PR on the task branch only with a bound PR URL;
  private-repository connections (owner only, no ticket kept, no GitHub lookups) and
  explicit start commits; related tasks from source snapshots and their
  hierarchy after a reload.
- `src/dev/web-pull-request.test.mjs`: the whole way, each step failing before and after its work, no answer, a slow one, a reload, two
  tabs, changed files, a message meanwhile, *Update*; `web-pull-request-target.test.mjs`: the locked target against a GitHub that takes a
  second pull request for another one; `web-pull-request-unfinished.test.mjs`: a step that never ends, with a reload in between and a
  late end; `web-pull-request-offer.test.mjs`: when nothing is shown or asked for, time, texts, keyboard;
  `desktop-pull-request.test.mjs`: the Mac's side, with `cloud/publish_tests.rs` for its core.
- `src/dev/{web,desktop}-saved-fallback.test.mjs`: the saved changes in place of the live view: every way it can fail, while the agent works
  and over several turns, a late answer, a replaced and a damaged save, no action, and the patch against a real Git repository; the same
  tests for both builds, with `cloud/saved_tests.rs` for the Mac's core.
- `src/dev/{web,desktop}-connect-repository.test.mjs`: connecting, late and after a reload, stopped, refused, another account, private,
  blocked tabs, changed rights, overlapping tries. `web-connect-account.test.mjs`: another account signs in meanwhile.
  `web-connect-answers.test.mjs`: one and several repositories with the cloud's own recorded answers (`connectAnswers.json`).
- `src/dev/web-open.test.mjs`: hosted account pages and the email link's tab,
  support details, one specific message per failed task, the way back from GitHub
  (also after a reload), and the sidebar on narrow screens.
- `src/dev/web-billing.test.mjs`: billing calls and refusals, the plan in words,
  no price or limit that the API did not send, billing unavailable, what a missing
  plan blocks, the way through a hosted page and back (wait, late, left, reload,
  signed out, another account), the account page, and the unchanged desktop paywall.
- `src/dev/web-root.test.mjs`: the Root chat in the whole web app: its model, a model that is gone,
  the notes of tasks, deleting the chat here and elsewhere, every refusal's sentence, failed answers, Root switched off.
- `src/dev/web-root-memory.test.mjs`: what Root remembers: its rows in the chat with Undo, the page, every refusal, other tabs and accounts,
  and the choice when Root's chat is deleted.
- `src/dev/web-root-claude.test.mjs`: the user's own Claude for Root: who sees *Your AI plans*, saving and disconnecting, that the token or key
  stays nowhere, every state and refusal, lost answers, a stored connection without Root, and who pays for each model.
- `src/dev/web-root-drafts.test.mjs`: Root's answer while it is written, frame by frame in the order the cloud stores a turn's rows: what
  replaces it and when, several steps, a cut-off answer, reconnects, Stop, sign-out, an older cloud.
- `src/dev/web-delete.test.mjs`: the whole web app in a DOM (clicks, keys, focus): the
  confirmation, refusals, errors, already deleted chats, what stays in the browser, reloads,
  archived chats and drafts, and the desktop without any of it.
- `src/dev/web-cloud-chats.test.mjs`: the list over several pages while it changes, titles and
  renames, changes from other devices, unreadable histories, the saved diff, chats without
  their repository (also deleting them, on an older cloud too), archived chats, also one that is open, a Phantom before all that, and what the browser stores.
- `src/dev/web-sent-drafts.test.mjs`: a sent message in a composer while the user is on GitHub, a
  billing or an account page: what is stored, what comes back, edits, gone messages, another
  account, sign-out; messages sent without a clear answer, in the page and after a reload; and
  messages sent while offline, which go out again under their key, over an ordinary reload too.
- `src/dev/web-cloud-truth.test.mjs`: what the app says is what the cloud reports: finished tasks
  whose workspace ended, expired changes, the mode, sending without a plan, the default branch,
  the model notice, limits, and too many account changes; and the desktop's own mode words.
- `src/dev/web-task-screen.test.mjs`: the chat while a task runs: the permission question, command
  steps (with recorded events, `src/dev/fixtures/command-results.json`), the Changes panel after a
  turn, the time limit, the first minute, a plan that ended, and an ended chat without a plan.
- `src/dev/web-task-url.test.mjs`: the address of what is open: opening, reloading, Back and Forward,
  missing tasks, the first message, sign-in with a waiting task, two accounts, deletion, Stripe and
  GitHub, and that the desktop never touches the browser's history.
- `src/dev/web-questions.test.mjs`: an answer from the click to the cloud's word, a question
  about a file, and which reason the end of a task names.
- `src/dev/web-question-waiting.test.mjs`: a question that waits: title, notification (two tabs, a
  reload, permission granted, denied, never asked), the line on every page, the time left, the line
  after an end without an answer, questions without choices, a long question on a phone, the task list,
  sign-out and another account.
- `src/dev/web-ended-question.test.mjs`: a question or a step whose turn or task has ended: live, after a reload, in
  parts, late or twice, in the archive and by its address; and an open question that comes back.
- `src/dev/web-two-browsers.test.mjs`: one account in two browsers (a process each, over HTTP).
- `src/dev/web-start.test.mjs`: the whole app when the start is refused or gets no answer (try
  again, sign out, also during a try), and what it says where a task is started: no plan, a plan
  that can't be read, no agent; and GitHub's limit while a repository is added.
- `src/dev/web-main.test.mjs`: `main.tsx` itself when a script doesn't load, when a sign-in comes
  back to another browser, and when checking the session gets no answer at the first start.
- `src/dev/web-signin-tabs.test.mjs`: a sign-in that finishes in another tab: once, for a day,
  several at a time, tabs at the same moment, broken storage, foreign links and sign-out.
- `src/dev/web-tabs-token.test.mjs`: one to five tabs with one account, on a fake clock: new tokens
  and streams in ten minutes, renewal, sign-out, a revoked session, another account, a tab that hangs
  or is hidden, with Ploy Auth's rule for used refresh tokens.
- `src/dev/web-signin-notice.test.mjs`: `boot.ts` and `main.tsx` when a return signs nobody in but
  the browser has a session: two accounts and one, the message, its buttons, and what ends it.
- `src/dev/web-sign-out.test.mjs`: a sign-out that fails, hangs or is reloaded, and the message about
  an unused sign-in while the session check gives no clear answer.
- `src/dev/web-account-change.test.mjs`: a tab whose session becomes another account's, with a cloud for
  each account (`webAccounts.mjs`): while a chat is open, text is typed, and messages are on their
  way, queued or unconfirmed.
- `src/dev/web-send-status.test.mjs`: a sent message from the click to the answer: at once, refused,
  without a clear answer, over reloads, every status and error, and the note of a finished task.
- `src/dev/local-send.test.mjs`: the desktop's local chats, which none of this may change, and its Cloud chats.
- `src/dev/web-cloud-model.test.mjs`: the model of a task: its name, the choice, a message sent while the choice is stored, a choice that
  fails, a started task, a model that is gone, the menu by keyboard; `src/dev/desktop-cloud-model.test.mjs`: the same choice in the Mac app, and a model that the cloud refuses.
- `src/dev/web-machine-size.test.mjs`: the machine for cloud tasks: no choice, any list, the default and its refusals, the pick over chats and
  reloads and in the request, a machine that is gone, a started task, broken answers, a sign-out meanwhile, keyboard and labels;
  `src/dev/desktop-machine-size.test.mjs`: the same in the Mac app, whose core is tested in `crates/core/src/cloud/machine_tests.rs`.
- `src/dev/web-errors.test.mjs`: the sentence for every error code.
- `src/dev/web-render.test.mjs`: loads the app through Vite in `web` mode,
  backs it with the fake Phantom and renders the sign-in screen, the cloud-only
  shell with the desktop banner and the reduced settings.

All run in `pnpm --filter desktop test`.

To click through the web build against the same fake in a real browser:

```sh
cd apps/desktop
npx tsx src/dev/fakePhantomServer.mjs                                  # http://127.0.0.1:8787 (127.0.0.1 only)
VITE_SUNEIRO_CLOUD_ENDPOINT=http://127.0.0.1:8787 pnpm dev:web         # sign in with "Use a tenant API key": phantom-test-key
curl -X POST 127.0.0.1:8787/__approve                                  # approve waiting repository connections (public=1: the public one)
# FAKE_PUBLISH=1 (before the first command) offers pull requests; FAKE_CONNECTED=0 without a connection, FAKE_REASON=connected_later or access_ended
curl -X POST '127.0.0.1:8787/__publish?step=pr&fails=after&code=publish_uncertain' # what the next step does; also fails=before, silent=1, slow=2000, minutes=9, do=change
# FAKE_SESSION=1 FAKE_BILLING=1 FAKE_PLAN=none (before the first command) starts signed in, with billing and no plan
curl -X POST '127.0.0.1:8787/__plan?status=active'                     # what a payment's webhook would do; also past_due, canceled, cancel=1, billing=0
curl -X POST '127.0.0.1:8787/__archive?unavailable=1'                  # histories can't be read; also /__sandbox?task=<id> (keeps=1: it keeps its state; reason=runner_stopped) and /__forget (repositories)
# FAKE_LEGACY=1 (before the first command) is the Phantom without server titles
# FAKE_ROOT=1 (before the first command) offers the Root chat; FAKE_ROOT_MODELS=1 with one model, none without a choice; FAKE_ROOT_DRAFTS=0 without the text while Root writes
curl -X POST '127.0.0.1:8787/__root?do=withdraw&tell=1'                # Root's model is gone; also do=note, save, fail, refuse, allow, delete, off, on (the file's header)
# a message starting with "fail:waits" stays queued; then:
curl -X POST '127.0.0.1:8787/__status?status=provisioning&step=sandbox' # repository, agent; status=ready, running; /__say?text=Hello
curl -X POST '127.0.0.1:8787/__usage?usd=0.42'                         # what a turn used, in the newest task; without usd only tokens; context=28500
# FAKE_MODELS=1, 2 or 3 (before the first command) offers one named model, two, or two and another agent's; then:
curl -X POST '127.0.0.1:8787/__models?gone=gpt-6-luna'                 # that model is no longer offered; back=<id> offers it again
# FAKE_MACHINES=1 (before the first command) offers three machines for tasks
# FAKE_PAYER=api_key (before the first command) makes new tasks run on the user's own key
# a message starting with "fail:turn-fails" (or another launch of fakePhantom.ts) makes the task fail that way
```
