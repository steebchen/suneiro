# Freefall as a computer use engine: the look

Question: can Suneiro offer [Freefall](https://github.com/walidboulanouar/freefall) as an alternative to its own [computer use](COMPUTER_USE.md)?

**Answer: not yet.** Connecting to a Freefall the user installed is the right way to do it, but versions 0.3.0 and 0.3.1 don't give Suneiro what it needs to keep the rule that only the approved action runs. Nothing is built. [Four changes in Freefall](#what-freefall-would-need) would make it possible.

Based on reading the code of 0.3.1 ([`88520b2`](https://github.com/walidboulanouar/freefall/tree/88520b21c6afdb85ad616d3486ca6cf988a40eeb), 23 December 2026) and comparing the parts that matter with 0.3.0. Nothing of it was installed or run, so how it behaves on a real Mac is not tested.

## What Freefall is

A menu bar app for macOS 14+ on Apple silicon, plus a Python process it starts, the "brain". The app captures the screen and sends input. The brain asks a model what to do and checks each step. Windows and Linux are previews.

It is not our feature with another engine:

| | Suneiro's computer use | Freefall |
| --- | --- | --- |
| Reaches | One Chrome tab the user shares | Every app on the Mac, or one app in its Private mode |
| The agent gets | The page's text and controls, no picture | A picture of the whole display, or of one app |
| Approval | Every action, in Chrome | Only what it rates as risky (send, delete, pay, sign in), in its own window |
| macOS permissions | None | Screen Recording, Accessibility, Microphone |

Its modes: Dry-run sends no input, Background (the app's default) acts without moving the pointer, Drive uses the real mouse and keyboard after an opt-in in the app, and Guide only points at things.

`freefall mcp` passes calls from other agents to the brain. `freefall_run_task` lets Freefall plan and run many steps with its own model. `freefall_act` runs command lines such as `click 400 300`.

## The shape we checked

Suneiro as the only client of `freefall mcp`. The chat's agent gets three Suneiro tools: look, do one action, stop. The user approves each action in Suneiro, which then sends it as one `freefall_act` line.

What works:

- **One line can be one action**, if Suneiro writes the line itself and allows only a few commands. It would have to leave out `point`, which can run several clicks, and text with Tab or Return in it.
- **The chat's own model can do the planning.** `freefall_act` doesn't call Freefall's planning model.
- **Stop works.** `freefall_stop` cancels the current work and what is waiting. It also stops a task the user started in Freefall.
- **Background can't turn into Drive through MCP.** The app refuses a command whose mode isn't the one selected in the app.

What doesn't:

1. **An approval can't be tied to the screen the user saw.** `freefall_act` takes only the lines. It acts on the newest picture at that moment and doesn't say which one that was ([`act`](https://github.com/walidboulanouar/freefall/blob/88520b21c6afdb85ad616d3486ca6cf988a40eeb/src/freefall/server/session.py#L1794), [`raw`](https://github.com/walidboulanouar/freefall/blob/88520b21c6afdb85ad616d3486ca6cf988a40eeb/src/freefall/server/dispatch.py#L666)). Suneiro could compare pictures just before, which makes the gap small but doesn't close it. Freefall's own check for a changed screen starts from that newer picture, and covers only commands with a position, not typing or keys.
2. **Suneiro can't say where typed text will go.** When the whole screen is shared, Background sends keys to the app Freefall last used, or else to the app in front ([`targetPID`](https://github.com/walidboulanouar/freefall/blob/88520b21c6afdb85ad616d3486ca6cf988a40eeb/app/Sources/FreefallClient/Executor.swift#L231)). Right after the user clicks Allow, the app in front is Suneiro, so the text could land in a Suneiro chat. `freefall_observe` names neither the app nor the field. Private mode fixes the app, but `freefall_observe` doesn't say whether it is on or for which app.
3. **Suneiro can't be the only client.** On the Mac, the brain listens on a socket in `~/.freefall` that every program of the same user can use, without a token ([`control`](https://github.com/walidboulanouar/freefall/blob/88520b21c6afdb85ad616d3486ca6cf988a40eeb/src/freefall/server/__init__.py#L191)). That includes the shell of any agent in Suneiro, and our agents run commands without asking by default. An agent could go around Suneiro's approval and look at the screen or act, with only Freefall's own check left. This is the reason our own [macOS helper](COMPUTER_USE.md#the-macos-helper) isn't in the app. It applies to anyone who runs Freefall next to a coding agent, also without Suneiro.
4. **`freefall mcp` may capture the screen itself.** If it doesn't reach a connected Freefall app, it starts its own session ([`Bridge.call`](https://github.com/walidboulanouar/freefall/blob/88520b21c6afdb85ad616d3486ca6cf988a40eeb/src/freefall/mcp/__init__.py#L80)), as a child of Suneiro, so macOS may ask for Screen Recording for Suneiro. The answers don't show which of the two replied, and checking first doesn't help if the app quits in between. The only sure way is to skip `freefall mcp` and use its internal socket, which has no promise to stay the same.

Points 1 and 2 are each enough to break the approval rule, and point 3 is a way around it. `freefall_run_task` is no way out: Suneiro would see no step before it runs.

### Is it installed, ready and the right version?

- **Ready:** `~/Library/Application Support/Freefall/readiness.json` lists permissions, whether a model key is saved, the provider and any problems, as of the last launch or request.
- **Version:** neither that file nor MCP has it. The version in the MCP greeting is the one of the Python MCP package, and the brain reports a fixed `freefall/0.2` to the app. The app's `Info.plist` has the installed version, which can differ from the running one after an update.
- **Genuine:** can't be checked, because the app has no Developer ID signature.

## What leaves the Mac

| | To whom | What |
| --- | --- | --- |
| Suneiro's computer use | The chat's model provider | Text and controls of the shared tab |
| Freefall, its own tasks | The provider picked in Freefall | Pictures of the screen, the task, names of controls |
| Freefall, its risk check | OpenAI by default, if an OpenAI key is saved in Freefall | A picture of the screen and the action, including the text to type |
| Freefall, voice | OpenAI by default | Audio while the talk key is held |
| The shape above | The chat's model provider, **and** the risk check's | A picture of the screen for each look, and a picture plus the action for most actions |

Without an OpenAI key, the default risk check uses word rules on the Mac. Freefall says it has no telemetry, and we found nothing in the code we read that contradicts it. It hides password fields and the windows of common password managers in its pictures. Its docs call password fields in Chrome best effort.

In our shape, pictures of the screen would probably also end up in the agent's own conversation files, so Suneiro would have to keep them out of its database and logs.

## Models and keys

Freefall uses its own keys from the Mac's Keychain, a local model, or the user's ChatGPT plan through the Codex CLI. It can't use a chat's Claude or OpenCode login, and Suneiro should not pass it any key. In our shape the chat's model plans, and Freefall needs a key only for the online risk check. With `freefall_run_task` the user would pay for a second model.

## Licence, and how safe it is to depend on

- **Licence:** MIT. We may use, change and ship the code if we keep its copyright and licence text. A bundle would also contain Python and other packages with their own licences, which we haven't checked.
- **Age:** first commit on 15 December 2026, four versions in nine days, the last on 23 December. 53 of 69 commits are under the main author's name, the rest by eleven others. The file with the safety check alone changed by about 800 lines from 0.3.0 to 0.3.1.
- **Builds:** not signed with an Apple Developer ID and not notarized, so macOS blocks the first start. The author's one-line installer removes that block. Permissions can be lost with every update, because each build has a new signature.
- **Release checks:** releases are built on GitHub from a tag, with checksums and proof of origin. The checksums are on the same page as the files, so they don't help if the release account is taken over. Signed updates are prepared, but the key list is empty.

We couldn't check stars, open issues, download counts or the published files.

## Ways to connect

| | Cost | Risk |
| --- | --- | --- |
| **(a) Talk to a Freefall the user installed** | Medium: a client, approval cards with pictures, a check for each version | The four points above. Interfaces can change any day |
| **(b) Ship or download it** | High: sign and notarize a Python app, carry its updates and licences, support its permissions | We would answer for an app that controls the whole Mac, with the same four points |
| **(c) Only learn from it** | Low | None for users, but no control of Mac apps |

**Recommendation: (c) now, and (a) once Freefall has the four changes below.** (b) isn't worth it for a project this young.

Worth learning for our own helper: black out password fields and password managers in pictures, check again that the spot around a click hasn't changed, always ask before sign-in and payment, and never let the app's own input count as an approval.

### What Freefall would need

1. `freefall_act` accepts the picture number, mode and app that were approved, and refuses if any of them changed, up to the moment it acts.
2. `freefall_observe` also returns the app's version, the capture mode, and the app and field that would receive keys.
3. Other programs get in only after the user allows them in Freefall, each with its own token.
4. A `freefall mcp` option that never captures by itself and returns an error if the app isn't connected.

With these, the first version should be macOS only, need Private mode with one app, and start in Dry-run or Background.

## Decision needed

- **Wait and ask for the changes (recommended).** We propose the four changes to the author, or contribute them, and build the option when a release has them.
- **Hand over whole tasks.** The user approves one task text in Suneiro, then Freefall plans and acts with its own model and key and asks only for risky steps. This can be built sooner, but it gives up approval of every action, and point 3 stays open.
- **Drop it** and put the work into our own signed helper for Mac apps.
