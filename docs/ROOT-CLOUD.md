# Root in Suneiro Cloud: the web client

The Root chat of a Cloud account: one per user, above all their Cloud tasks. The cloud API (Phantom) stores and runs it, with its cards, its tool calls and its model. This app reads its events and sends the user's words and clicks. The desktop's Root ([ROOT.md](ROOT.md)) is another chat, runs on the Mac, and nothing here changes it.

**The contract is Phantom's**: `docs/ROOT-CLOUD.md` and `docs/openapi.json` in `steebchen/phantom` (routes, events, limits, and the rules that the server enforces). This page only says what the client does with it.

**Switch.** Nothing shows until capabilities report `features.root` for the account. A 404 `not_found` from `/v1/root` later means that Root was switched off: the entry goes without a message, and whoever had it open is on Home.

## What the client does

Root is one `Link` in `lib/web/phantomTransport.ts` with the fixed session id `root`, outside the list of tasks. Its events run through the same `EventLog` as those of a task, and an event type that the app doesn't know only counts.

- **Model** (`features.rootModels`, `components/RootModel.tsx`). The list, the names and the chosen one come from every answer of `/v1/root` (`rootModels`), never from the task catalog or the Mac's settings. One model is a name, not a menu; without the feature nothing shows. A change is one `PATCH`. If its answer is lost, `GET /v1/root` says what holds; without that answer, too, the app says that it wasn't confirmed, not that nothing changed. A change that fails goes back to the old model with the reason, and a message sent meanwhile waits for it: it is never answered by a model the user had just left.
- **Model gone** (409 `root_model_not_offered`, or `modelOffered: false`). The notice at the text box has the other models. The refused message, and what waited behind an answer, are back in the text box. The app neither chooses nor sends anything by itself. With an empty list nothing is blocked, because the reason can be another one (an account that may not run anything gets one, too): a message then gets the service's own refusal.
- **Deleting the chat** (`DELETE /v1/root`, `lib/web/deleteChat.ts`). The chat that follows has a new id and starts at event 1, so the client starts a new link (`follow`) and drops whatever still arrives for the old one. Other tabs notice it by the id: in Root's snapshot, in its events, or by 409 `resync_required`. For that the stream asks for the last event once more, because the new chat can have just as many. A message that was not sent stays with the user; one that the old chat had taken goes with it. What the browser keeps of a sent message is its place with the chat's id (`root/<id>`), because the same number is another message's afterwards.
- **Failed answers** (`turn_failed`) show the service's `message` as text and end nothing. Refusals have sentences of the app's own (`lib/web/sendProblem.ts`, `lib/web/errorText.ts`); the service's text and codes are never shown for them.
- **Cards.** `x-suneiro-root` may have `model`, `branch` and `revision` of a task to start; the card shows them, and the whole text as plain text.
- **Usage** is read as for a task (`usage` in `lib/phantomEvents.ts`): `inputTokens` is without cached tokens, `cachedReadTokens` and `cachedWriteTokens` count together, and `thoughtTokens` count as output. A cost counts only in US dollars. `cachedTokens` and `costUsd` are older names. What the chat used so far comes from its history once that is loaded (`loadHistory` in `lib/store.ts`, also for a task), and live events add to it.

## Without a server

`apps/desktop/src/dev/fakeRoot.ts` does what the contract says, on top of the fake Phantom, with a scripted model; `dev/rootPolicy.ts` is the server's copy of the policy and must stay as it is. In a browser: `FAKE_ROOT=1 npx tsx src/dev/fakePhantomServer.mjs`, whose header lists what can be made to happen (a model withdrawn, a failed answer, a refusal, a deletion elsewhere). See [WEB.md](WEB.md).

Tests: `src/dev/root-cloud.test.mjs` (transport and policy) and `src/dev/web-root.test.mjs` (the whole web app in a DOM).
