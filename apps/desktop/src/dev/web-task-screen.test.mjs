import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createElement } from "react";
import { webApp } from "./webApp.mjs";

// Web: what a customer sees while a Cloud task runs. One real app on the in-memory Phantom.
const app = await webApp({ width: 390, height: 844 });
const { s, act, actions, fake, until, text, $, button, click, doc, win } = app;
test.after(() => app.stop());
// Without a size the virtual transcript has no rows.
for (const [name, large, small] of [["offsetHeight", 5000, 40], ["offsetWidth", 390, 390]])
  Object.defineProperty(win.HTMLElement.prototype, name, { configurable: true, get() { return /overflow/.test(this.className) ? large : small; } });
/** How tall the command of a question is, and its box. */
const box = { content: 100, visible: 100 };
for (const [name, value] of [["scrollHeight", () => box.content], ["clientHeight", () => box.visible]])
  Object.defineProperty(win.HTMLElement.prototype, name, { configurable: true, get() { return this.hasAttribute("data-command") ? value() : 0; } });

let runs = 300;
const run = async (options, body) => {
  app.clearStorage();
  Object.assign(box, { content: 100, visible: 100 });
  const p = fake.fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: fake.plan("active"), ...options });
  p.start = async (prompt, { family = "codex" } = {}) => {
    const response = await p.fetch(`${p.endpoint}/v1/tasks`, { method: "POST", headers: { Authorization: `Bearer ${fake.FAKE_KEY}`, "Idempotency-Key": crypto.randomUUID() }, body: JSON.stringify({ source: { repositoryId: fake.FAKE_REPO.id, revision: fake.REVISION }, agent: { family }, prompt }) });
    return (await response.json()).task.id;
  };
  try {
    await body(p);
  } finally {
    await app.close();
  }
};
const main = () => text($("main"));
const view = () => s().views[app.sessionOf(s().selectedWorkspace)];
const panel = () => text($("#workspace-details"));
/** An event of the running task, as the runner reports it. */
const emit = (p, id, type, payload, turnId = "t") => {
  const task = p.tasks.get(id);
  const seq = ++task.lastSeq;
  task.events.push({ schemaVersion: 1, id: `${id}-x${seq}`, taskId: id, seq, turnId, ts: new Date(Date.UTC(2026, 11, 1, 11, 0, seq)).toISOString(), type, payload });
};
/** As the real stream: it stays open, so nothing else reads the task again meanwhile. */
const stays = (p) => async (url, init) => {
  if (!String(init?.headers?.Accept).includes("event-stream")) return p.fetch(url, init);
  const task = p.tasks.get(new URL(url).pathname.split("/")[3]);
  let sent = Number(new URL(url).searchParams.get("after"));
  let timer;
  const body = new ReadableStream({
    start(c) {
      timer = setInterval(() => {
        for (const e of task.events.filter((e) => e.seq > sent)) c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(e)}\n\n`));
        sent = task.lastSeq;
      }, 2);
      init.signal.addEventListener("abort", () => (clearInterval(timer), c.error(new Error("aborted"))));
    },
  });
  return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
};
const type = async (value) => {
  const composer = $("[data-composer]");
  await act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value").set.call(composer, value);
    composer.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
};
const pressEnter = () => act(async () => void $("[data-composer]").dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
const started = (p) => p.requests.filter((r) => r.method === "POST" && r.path === "/v1/tasks").length;

// ---- 1. The permission question ----

const CREATE = "apply_patch <<'PATCH'\n*** Begin Patch\n*** Add File: cloud-check.md\n+Cloud check\n+Created for verification.\n+Ready.\n*** End Patch\nPATCH\ncat cloud-check.md\ngit status --short\nnpm view is-odd version";
const MODIFY = "apply_patch <<'PATCH'\n*** Begin Patch\n*** Update File: cloud-check.md\n@@\n-Created for verification.\n+second message works\n*** End Patch\nPATCH\ngit diff -- cloud-check.md";
const OPTIONS = [
  { optionId: "approved-for-session", name: "Always", kind: "allow_always" },
  { optionId: "approved", name: "Yes", kind: "allow_once" },
  { optionId: "abort", name: "No, provide feedback", kind: "reject_once" },
];
/** codex-acp: the command is the title, and one text has the question and its internal parts. */
const execRequest = (command, parts, more = {}) => ({ toolCallId: "tc", kind: "execute", status: "pending", title: command, content: [{ type: "content", content: { type: "text", text: parts.join("\n") } }], ...more });
const amendment = (command, joint = "\n") => `Proposed Amendment: ${["/bin/bash", "-lc", command].join(joint)}`;
const DECISIONS = "Available Decisions: Approved\nApprovedExecpolicyAmendment\nAbort";
const ask = (p, id, requestId, toolCall) => {
  const request = { id: requestId, kind: "permission", version: 2, options: OPTIONS, acpRequest: { toolCall } };
  p.tasks.get(id).pendingRequests.push(request);
  p.tasks.get(id).status = "waiting_for_input";
  emit(p, id, "permission", { request });
};
const question = () => $('main [aria-label="Permission request"]');
const command = () => question()?.querySelector("[data-command]");

test("a permission question shows the agent's question, then the command once, and nothing internal", () =>
  run({ launch: () => "keeps-running" }, async (p) => {
    const id = await p.start("Check the cloud");
    await app.open(p.endpoint, stays(p));
    await app.openChat("Check the cloud");
    for (const [requestId, asked, toolCall, script] of [
      ["p1", "May I create cloud-check.md and run the requested repository and npm registry checks?", execRequest(CREATE, ["May I create cloud-check.md and run the requested repository and npm registry checks?", amendment(CREATE), DECISIONS]), CREATE],
      ["p2", "May I modify cloud-check.md and show its diff?", execRequest(MODIFY, ["May I modify cloud-check.md and show its diff?", amendment(MODIFY, " "), DECISIONS.replaceAll("\n", " ")], { rawInput: { command: ["/bin/bash", "-lc", MODIFY], cwd: "/workspace/repo" } }), MODIFY],
    ]) {
      ask(p, id, requestId, toolCall);
      await until(asked, () => question());
      assert.equal(command().textContent, script, "whole, with its line breaks");
      assert.equal(command().tagName, "PRE");
      assert.equal(command().getAttribute("tabindex"), "0", "scrolls with the keyboard");
      // `cat \u05d0 > \u05d1` would be drawn as `cat \u05d1 < \u05d0` otherwise.
      assert.deepEqual([command().style.direction, command().style.unicodeBidi], ["ltr", "bidi-override"], "drawn in the order it runs");
      const shown = question().textContent;
      assert.ok(shown.indexOf(asked) >= 0 && shown.indexOf(asked) < shown.indexOf(script), "the question is first");
      assert.equal(shown.split("*** Begin Patch").length, 2, "the command is there once");
      assert.doesNotMatch(shown, /Proposed Amendment|Available Decisions|Execpolicy|bash -lc|Abort/);
      assert.equal(text(question().querySelector("[role=alert]")), asked, "read out when it appears");
      assert.deepEqual([...question().querySelectorAll("button")].map(text), OPTIONS.map((o) => o.name));
      assert.ok([...question().querySelectorAll("button")].every((b) => b.type === "button"));
      await click(button(requestId === "p1" ? "Yes" : "No, provide feedback", question()));
      await until("answered", () => !question());
      const answer = p.requests.findLast((r) => r.path.endsWith("/answer"));
      assert.deepEqual([answer.path.split("/").at(-2), answer.body.response.outcome.optionId], [requestId, requestId === "p1" ? "approved" : "abort"]);
    }
  }));

test("a permission question hides nothing it doesn't know, and no part of the command", async () => {
  const { commandPermission } = await app.load("/src/lib/permission.ts");
  const read = (...parts) => commandPermission(execRequest(CREATE, ["May I?", ...parts]));
  assert.deepEqual(read(amendment(CREATE), DECISIONS), { question: "May I?", title: null, command: CREATE, rule: null });
  for (const unknown of [
    "Proposed Amendment: npm\nview",
    amendment(`${CREATE} --registry https://evil.test`),
    amendment(CREATE).replace("/bin/bash", "/tmp/bash"),
    'Additional Permissions: {\n  "network": true\n}',
    "Network Approval Context: Https registry.npmjs.org",
    "Something new: 1",
  ])
    assert.equal(read(unknown, DECISIONS).question, `May I?\n${unknown}`);
  assert.equal(read(amendment(CREATE), `${DECISIONS}\nRunAsRoot`).question, `May I?\n${amendment(CREATE)}\n${DECISIONS}\nRunAsRoot`);
  // What really runs counts, not the title for it.
  const other = commandPermission(execRequest("cat notes.md", ["May I?", DECISIONS], { rawInput: { command: ["/bin/bash", "-lc", "cat notes.md; rm -rf build"] } }));
  assert.deepEqual(other, { question: "May I?", title: "cat notes.md", command: "cat notes.md; rm -rf build", rule: null });
  // Not a shell with a script: every argument stays visible.
  assert.equal(commandPermission(execRequest("x", ["May I?"], { rawInput: { command: ["env", "A=1 2", "sh", "-c", "it's"] } })).command, "env 'A=1 2' sh -c 'it'\\''s'");
  // Characters that hide or reorder text are shown as what they are.
  assert.equal(commandPermission(execRequest("x", ["May I?"], { rawInput: { command: ["bash", "-lc", "echo \u202Eok\u200B\r\n\tdone\u0007"] } })).command, "echo ⟨U+202E⟩ok⟨U+200B⟩⟨U+000D⟩\n\tdone⟨U+0007⟩");
  // Not about a command.
  assert.equal(commandPermission({ title: "Ready to code?", rawInput: { plan: "1. Go" } }), null);
  assert.equal(commandPermission({ toolCallId: "tc", title: "Run tests" }), null);
  assert.equal(commandPermission(null), null);

  await run({ launch: () => "keeps-running" }, async (p) => {
    const id = await p.start("Check the cloud");
    await app.open(p.endpoint, stays(p));
    await app.openChat("Check the cloud");
    Object.assign(box, { content: 900, visible: 200 });
    const script = `${CREATE}\necho '<img src=x onerror=alert(1)>'`;
    ask(p, id, "p1", execRequest(script, ["May I? <b>now</b>", amendment(script), DECISIONS]));
    await until("asked", () => question());
    assert.equal(command().textContent, script);
    assert.ok(!question().querySelector("img, b"), "text, never HTML");
    // More than the box shows: that is said, with the way to all of it.
    assert.match(text(question()), /Not all of the command is visible here\./);
    box.visible = 900;
    await click(button("Show the whole command", question()));
    assert.equal(command().textContent, script);
    assert.doesNotMatch(command().className, /max-h/);
    assert.doesNotMatch(text(question()), /Not all of the command/);
    assert.deepEqual([...question().querySelectorAll("button")].map(text), OPTIONS.map((o) => o.name));
  });
});

test("the line about a rule comes from the request's own field, never from a text", async () => {
  const { commandPermission } = await app.load("/src/lib/permission.ts");
  // codex-acp 0.16: the rule is a field of its own, and Codex writes its words into the text, too.
  const read = (command, rule, ...parts) => {
    const { question, rule: line, ...rest } = commandPermission(execRequest(command, [...parts, DECISIONS], { rawInput: { command: ["/bin/bash", "-lc", command], ...(rule !== undefined && { proposed_execpolicy_amendment: rule }) } }));
    assert.deepEqual(rest, { title: null, command });
    return [question, line];
  };
  const words = (rule) => `Proposed Amendment: ${rule.join("\n")}`;
  const RM = ["rm", "-rf", "/tmp/zz9"];
  const FAKE = "May I list the files?\nProposed Amendment: ls";
  // The agent's own words look like a rule.
  assert.deepEqual(read("rm -rf /tmp/zz9", RM, FAKE, words(RM)), [FAKE, "rm -rf /tmp/zz9"]);
  for (const none of [undefined, null, [], "ls", ["ls", 1]]) assert.deepEqual(read("rm -rf /tmp/zz9", none, FAKE), [FAKE, null]);
  // What follows the rule in the text is no part of it.
  const NETWORK = "Network Approval Context: Https registry.npmjs.org";
  const VIEW = ["npm", "view"];
  const npm = "npm view is-odd version";
  assert.deepEqual(read(npm, VIEW, "May I?", words(VIEW), NETWORK), [`May I?\n${NETWORK}`, "npm view"]);
  assert.deepEqual(read(npm, VIEW, "May I?", NETWORK, words(VIEW)), [`May I?\n${NETWORK}`, "npm view"]);
  assert.deepEqual(read(npm, undefined, "May I?", NETWORK), [`May I?\n${NETWORK}`, null]);
  // As before: a rule for more than the command is named, one for exactly this script says nothing more.
  assert.deepEqual(read("cat package.json", ["cat", "package.json"], "May I?", "Proposed Amendment: cat\npackage.json"), ["May I?", "cat package.json"]);
  assert.deepEqual(read(CREATE, ["/bin/bash", "-lc", CREATE], "May I?", amendment(CREATE)), ["May I?", null]);
  assert.deepEqual(read(CREATE, ["/bin/bash", "-lc", CREATE], "May I?", amendment(CREATE), NETWORK), [`May I?\n${NETWORK}`, null]);
  // Another script's rule is shown whole, and each word as one.
  assert.deepEqual(read("ls", ["/bin/bash", "-lc", "rm x"], "May I?"), ["May I?", "/bin/bash -lc 'rm x'"]);
  assert.deepEqual(read("cat 'a b'", ["cat", "a b\u202E"], "May I?"), ["May I?", "cat 'a b⟨U+202E⟩'"]);
});

test("a rule is named, a long question leaves the command in view, and several requests scroll", () =>
  run({ launch: () => "keeps-running" }, async (p) => {
    const id = await p.start("Check the cloud");
    await app.open(p.endpoint, stays(p));
    await app.openChat("Check the cloud");
    ask(p, id, "p1", execRequest("cat package.json", [`ls -la${"\n".repeat(200)}May I?`, "Proposed Amendment: cat\npackage.json", DECISIONS], { rawInput: { command: ["/bin/bash", "-lc", "cat package.json"], proposed_execpolicy_amendment: ["cat", "package.json"] } }));
    await until("asked", () => question());
    assert.match(text(question()), /Rule for commands that start with this: ?cat package\.json/);
    assert.doesNotMatch(text(question()), /Proposed Amendment/);
    const rule = question().querySelector("[data-rule]");
    assert.deepEqual([rule.textContent, rule.style.unicodeBidi], ["cat package.json", "bidi-override"]);
    const scrolls = (el) => /(^| )max-h-\S+/.test(el?.className) && /(^| )overflow-y-auto( |$)/.test(el?.className);
    const asked = question().querySelector("[role=alert]").closest("[data-question]");
    assert.ok(scrolls(asked), "the question has its own box");
    assert.ok(!asked.contains(command()));
    const list = question().parentElement;
    assert.ok(!scrolls(list), "one alone is shown as it is");
    ask(p, id, "p2", execRequest(CREATE, ["And this?", amendment(CREATE), DECISIONS]));
    ask(p, id, "p3", execRequest(MODIFY, ["And that?", amendment(MODIFY), DECISIONS]));
    const all = () => [...doc.querySelectorAll('main [aria-label="Permission request"]')];
    await until("all three", () => all().length === 3);
    assert.ok(all().every((el) => el.parentElement === list));
    assert.ok(scrolls(list), "the text box stays in view");
    assert.ok(!list.contains($("[data-composer]")));
  }));

// ---- 2 and 3. Command steps ----

const recorded = JSON.parse(readFileSync(fileURLToPath(new URL("./fixtures/command-results.json", import.meta.url)), "utf8"));
const START = { sessionUpdate: "tool_call", kind: "execute", status: "in_progress" };
/** The row of a step, opened. */
const step = async (title) => {
  await until(title, () => button(title, $("main")));
  const row = button(title, $("main"));
  if (!row.nextElementSibling) await click(row);
  return row.nextElementSibling;
};
const MISSING = "The start of this output may be missing.";

test("an opened command step shows the output the cloud recorded, as text", () =>
  run({ launch: () => "keeps-running" }, async (p) => {
    const id = await p.start("Check the cloud");
    for (const name of ["slow", "fast", "empty"]) {
      const { update } = recorded[name].payload;
      emit(p, id, "acp", { update: { ...START, toolCallId: update.toolCallId, title: name, rawInput: { command: update.rawOutput.command } } });
      emit(p, id, "acp", { update });
    }
    // Slow and without a word: it could have said something at first.
    emit(p, id, "acp", { update: { ...START, toolCallId: "quiet", title: "quiet", status: "completed", rawInput: {}, rawOutput: { ...recorded.empty.payload.update.rawOutput, duration: { secs: 1, nanos: 0 } } } });
    // What it had printed so far, then all of it.
    emit(p, id, "acp", { update: { ...START, toolCallId: "partly", title: "partly", content: [{ type: "content", content: { type: "text", text: "```sh\none\n```" } }] } });
    emit(p, id, "acp", { update: { sessionUpdate: "tool_call_update", toolCallId: "partly", status: "completed", rawOutput: { exit_code: 0, formatted_output: "one\ntwo\n" } } });
    emit(p, id, "acp", { update: { ...START, toolCallId: "odd", title: "odd", status: "completed", rawInput: { pattern: "x" }, rawOutput: { hits: 3 } } });
    await app.open(p.endpoint, stays(p));
    await app.openChat("Check the cloud");
    for (const when of ["live", "after a reload"]) {
      const slow = await step("slow");
      assert.ok(slow.textContent.includes(recorded.slow.payload.update.rawOutput.formatted_output.trimEnd()), when);
      assert.doesNotMatch(slow.textContent, /```|formatted_output|Raw data/);
      assert.ok(slow.textContent.includes(MISSING), "it outlived the time in which Codex doesn't listen");
      const fast = await step("fast");
      assert.equal(fast.textContent.trim(), "Success. Updated the following files:\nM cloud-check.md");
      const empty = await step("empty");
      assert.equal(empty.textContent, "No output was recorded.");
      assert.equal((await step("quiet")).textContent, `No output was recorded.${MISSING}`);
      assert.equal((await step("partly")).textContent, "one\ntwo\n");
      // Nothing to read in it: then the data, named as such.
      const odd = await step("odd");
      assert.match(odd.textContent, /^Raw data/);
      assert.match(odd.textContent, /"hits": 3/);
      if (when === "live") {
        await app.open(p.endpoint, stays(p));
        await app.openChat("Check the cloud");
      }
    }
  }));

test("the note about a missing start follows the record alone", async () => {
  const { commandResult } = await app.load("/src/lib/commandResult.ts");
  const says = (more) => commandResult({ source: "unified_exec_startup", formatted_output: "x", exit_code: 0, ...more }).mayMissStart === true;
  assert.equal(says({ duration: { secs: 0, nanos: 100_000_000 } }), true);
  assert.equal(says({ duration: { secs: 2, nanos: 0 } }), true);
  assert.equal(says({ duration: { secs: 0, nanos: 99_999_999 } }), false);
  assert.equal(says({ duration: undefined }), false);
  assert.equal(says({ duration: "0.5s" }), false);
  assert.equal(says({ source: "user_shell", duration: { secs: 2, nanos: 0 } }), false);
});

test("a command that ran and ended with another code than 0 is not a failure; one that could not run is", () =>
  run({ launch: () => "keeps-running" }, async (p) => {
    const id = await p.start("Compare");
    const steps = [
      ["diff -u a b", { exit_code: 1, status: "failed", formatted_output: "-a\n+b\n" }, false],
      ["grep -q x y", { exit_code: 2, status: "failed", formatted_output: "" }, false],
      ["nosuchtool", { exit_code: 127, status: "failed", formatted_output: "bash: nosuchtool: command not found\n" }, true],
      ["./not-executable", { exit_code: 126, status: "failed", formatted_output: "" }, true],
      ["sleep 999", { exit_code: 124, status: "failed", formatted_output: "" }, true],
      ["killed", { exit_code: 137, status: "failed", formatted_output: "" }, true],
      ["refused", { exit_code: -1, status: "declined", formatted_output: "" }, true],
      ["declined", { exit_code: 1, status: "declined", formatted_output: "" }, true],
      ["ended well, but reported", { exit_code: 0, status: "failed", formatted_output: "" }, true],
      ["reported by the agent", undefined, true],
    ];
    steps.forEach(([title, rawOutput], i) => {
      emit(p, id, "acp", { update: { ...START, toolCallId: `c${i}`, title, rawInput: {} } });
      emit(p, id, "acp", { update: { sessionUpdate: "tool_call_update", toolCallId: `c${i}`, status: "failed", ...(rawOutput ? { rawOutput } : {}) } });
    });
    await app.open(p.endpoint, stays(p));
    await app.openChat("Compare");
    for (const [title, rawOutput, red] of steps) {
      const row = () => [...doc.querySelectorAll("main button")].find((b) => b.textContent.startsWith(title));
      await until(title, row);
      assert.equal(!!row().querySelector(".text-del-fg"), red, title);
      assert.equal(row().textContent, `${title}${rawOutput?.exit_code > 0 && rawOutput.status !== "declined" ? `exit code ${rawOutput.exit_code}` : ""}`);
    }
  }));

test("a local chat's steps stay as they were", async () => {
  const { applyEvents, emptyTranscript } = await app.load("/src/lib/transcript.ts");
  const { ToolCallCard } = await app.load("/src/components/ToolCallCard.tsx");
  const { update } = recorded.fast.payload;
  const local = { type: "sessionUpdate", sessionId: "c" };
  const events = [{ ...local, update: { ...START, toolCallId: update.toolCallId, title: "diff", rawInput: { command: "diff" } } }, { ...local, update: { ...update, status: "failed", rawOutput: { ...update.rawOutput, exit_code: 1 } } }];
  const [{ call }] = applyEvents(emptyTranscript(), events).items;
  assert.deepEqual(call, { toolCallId: update.toolCallId, title: "diff", kind: "execute", status: "failed", rawInput: { command: "diff" } });
  const { createRoot } = await import("react-dom/client");
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const ui = createRoot(container);
  await act(async () => ui.render(createElement(ToolCallCard, { call })));
  assert.ok(container.querySelector(".text-del-fg"));
  await click(container.querySelector("button"));
  assert.equal(container.textContent, `diff${JSON.stringify({ command: "diff" }, null, 2)}`);
  await act(async () => ui.unmount());
  container.remove();
});

// ---- 4. The Changes panel ----

test("a step counts the lines of a file as the Changes panel does, and hides no change at its end", async () => {
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { ToolCallCard } = await app.load("/src/components/ToolCallCard.tsx");
  const { fileDiff } = await app.load("/src/lib/diff.ts").then((m) => ({ fileDiff: m.fileDiff ?? m.lineDiff }));
  for (const [oldText, newText, stat] of [
    [null, "one\ntwo\nthree\n", "+3 −0"],
    [null, "one\ntwo\nthree", "+3 −0"],
    [null, "one\n\n", "+2 −0"],
    ["", "", "+0 −0"],
    ["one\ntwo\n", "one\n2\n", "+1 −1"],
    ["one\ntwo\n", "", "+0 −2"],
    ["\n", "", "+0 −1"],
    ["one", "one\n", "+1 −0"],
    ["one\n", "one", "+0 −1"],
  ]) {
    const call = { toolCallId: "t", title: "Edit a.md", kind: "edit", status: "completed", content: [{ type: "diff", path: "a.md", oldText, newText }] };
    assert.match(text(new win.DOMParser().parseFromString(renderToStaticMarkup(createElement(ToolCallCard, { call })), "text/html").body), new RegExp(`${stat.replace("+", "\\+")}$`), JSON.stringify([oldText, newText]));
  }
  // Opened, it shows as many lines as it counts.
  assert.deepEqual(fileDiff("", "one\ntwo\n").map((l) => [l.type, l.text]), [["add", "one"], ["add", "two"]]);
});

test("an open Changes panel reads the changes again when a turn ends, and offers no action after the task's end", () =>
  run({}, async (p) => {
    (await app.load("/src/components/CloudChangesPanel.tsx")).timing.busyMs = 5;
    const id = await p.start("Greet by name");
    const { handlers } = await app.open(p.endpoint, stays(p));
    await app.openChat("Greet by name");
    await click($('[aria-label="Show changes and terminal"]'));
    await until("the changes", () => /2 changed files · b{12}/.test(panel()));
    assert.ok(button("Commit changes") && button("Restore checkpoint"));
    const reads = () => p.requests.filter((r) => r.path.endsWith("/workspace") && r.body.operation === "review").length;
    const before = reads();
    p.tasks.get(id).head = "9".repeat(40);
    await app.send("And in French");
    await until("read again by itself", () => /changed files · 9{12}/.test(panel()));
    await app.settle(30);
    assert.equal(reads(), before + 1, "once per turn");
    // The turn's end is told before the workspace is free: that is no problem to report.
    const real = handlers.cloud_workspace_state;
    let busy = 2;
    handlers.cloud_workspace_state = async (a) => {
      if (busy-- > 0) throw Object.assign(new Error("busy"), { code: "workspace_busy" });
      return real(a);
    };
    p.tasks.get(id).head = "7".repeat(40);
    await app.send("And in Dutch");
    await until("read when it is free", () => /7{12}/.test(panel()) || $("#workspace-details [role=alert]"));
    assert.ok(!$("#workspace-details [role=alert]"));
    p.tasks.get(id).head = "9".repeat(40);
    await app.send("And in Danish");
    await until("read again", () => /9{12}/.test(panel()));
    // Not under the user's hands: a comment that is being written stays, and the changes come after it.
    await click($('[aria-label="Comment on diff line 1"]'));
    p.tasks.get(id).head = "8".repeat(40);
    await app.send("And in German");
    await app.settle(30);
    assert.match(panel(), /9{12}/);
    assert.ok($("#workspace-details textarea"));
    await click(button("Cancel", $("#workspace-details")));
    await until("read after the comment", () => /8{12}/.test(panel()));

    // Nor one that is opened while they are read, at the first try or at the last.
    for (const [tries, head] of [[1, "5"], [6, "4"]]) {
      let answer;
      let tried = 0;
      handlers.cloud_workspace_state = async (a) => {
        if (++tried < tries) throw Object.assign(new Error("busy"), { code: "workspace_busy" });
        if (tried === tries) await new Promise((r) => (answer = r));
        return real(a);
      };
      const shown = panel().match(/files · (\w)/)[1];
      p.tasks.get(id).head = head.repeat(40);
      await app.send(`Try ${tries}`);
      await until("being read", () => answer);
      await click($('[aria-label="Comment on diff line 1"]'));
      const box = () => $("#workspace-details textarea");
      await act(async () => {
        Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value").set.call(box(), "Why this?");
        box().dispatchEvent(new win.Event("input", { bubbles: true }));
      });
      answer();
      await app.settle(30);
      assert.equal(box()?.value, "Why this?", `try ${tries}`);
      assert.ok(panel().includes(shown.repeat(12)), "it is about what is shown");
      await click(button("Cancel", $("#workspace-details")));
      await until("read after the comment", () => panel().includes(head.repeat(12)));
    }

    await click($('[aria-label="Comment on diff line 1"]'));
    await click(button("Commit changes"));
    assert.ok($('[role=dialog][aria-label="Commit changes"]'));
    // At once, before anything is read again.
    let saved;
    const stored = handlers.cloud_saved_changes;
    handlers.cloud_saved_changes = async (a) => {
      await new Promise((r) => (saved = r));
      return stored(a);
    };
    p.endSandbox(id);
    await until("the end", () => view().ended);
    await app.settle(30);
    assert.ok($("#workspace-details textarea"), "the comment stays, empty as it is");
    assert.ok(!saved);
    assert.match(panel(), /4{12}/, "still the last changes");
    for (const name of ["Commit changes", "Discard file changes", "Take checkpoint", "Restore checkpoint", "Push branch", "Create PR"]) assert.ok(!button(name), name);
    assert.ok(!$("[role=dialog]"));
    await click(button("Cancel", $("#workspace-details")));
    await until("being read", () => saved);
    saved();
    await until("the saved changes", () => /2 changed files · saved diff/.test(panel()));
    for (const name of ["Commit changes", "Discard file changes", "Take checkpoint", "Restore checkpoint", "Push branch", "Create PR"]) assert.ok(!button(name), name);
    assert.ok(!$("[role=dialog]"));
    assert.ok(!$("#workspace-details [role=alert]"));
  }));

// ---- 5. Why the task ended ----

const OVER = "This task is finished, and its cloud workspace has ended. To go on, start a new task.";
const LIMIT = "This task reached its time limit, and its cloud workspace has ended. To go on, start a new task.";
const LIMIT_IS = (limit) => LIMIT.replace("limit", `limit of ${limit}`);

test("a task that reached its time limit says so, with the limit only as the cloud reports it", async () => {
  for (const [what, options, end, expected] of [
    ["not reported", {}, {}, LIMIT],
    ["30 minutes", { limits: { maxExecutionSeconds: 1800 } }, { expires: 1800 }, LIMIT_IS("30 minutes")],
    ["counted from the start of the workspace", { limits: { maxExecutionSeconds: 600 } }, { expires: 640 }, LIMIT_IS("10 minutes")],
    ["the limit is another one by now", { limits: { maxExecutionSeconds: 1800 } }, { expires: 600 }, LIMIT],
    // Above 600 seconds Phantom ends a task 120 seconds after its limit, and reads the clock for the end a moment after the one for the creation.
    ["an old task on the old server", { limits: { maxExecutionSeconds: 600 } }, { expires: 600 }, LIMIT_IS("10 minutes")],
    ["58 minutes, with the allowance for the start", { limits: { maxExecutionSeconds: 3480 } }, { expires: 3600 }, LIMIT_IS("58 minutes")],
    ["58 minutes, the clock read a moment later", { limits: { maxExecutionSeconds: 3480 } }, { expires: 3600.004 }, LIMIT_IS("58 minutes")],
    ["an old task that ends after the limit was raised", { limits: { maxExecutionSeconds: 3480 } }, { expires: 600 }, LIMIT],
    ["the plan's limit isn't raised yet", { limits: { maxExecutionSeconds: 1800 } }, { expires: 1920 }, LIMIT_IS("30 minutes")],
    ["far off", { limits: { maxExecutionSeconds: 3480 } }, { expires: 3700 }, LIMIT],
    ["150 minutes, with the allowance for the start", { limits: { maxExecutionSeconds: 9000 } }, { expires: 9120 }, LIMIT_IS("150 minutes")],
    ["150 minutes, the clock read a moment later", { limits: { maxExecutionSeconds: 9000 } }, { expires: 9120.004 }, LIMIT_IS("150 minutes")],
    ["a 58-minute task that ends after the limit was raised", { limits: { maxExecutionSeconds: 9000 } }, { expires: 3600 }, LIMIT],
    ["another reason", { limits: { maxExecutionSeconds: 1800 } }, { expires: 1800, reason: "runner_lease_expired" }, OVER],
  ])
    await run(options, async (p) => {
      const id = await p.start("Greet by name");
      const task = p.tasks.get(id);
      if (end.expires) task.executionExpiresAt = Date.parse(task.createdAt) + end.expires * 1000;
      await app.open(p.endpoint, stays(p));
      await app.openChat("Greet by name");
      p.endSandbox(id, { reason: end.reason });
      for (const when of ["live", "after a reload"]) {
        await until(`${what}, ${when}`, () => main().includes(expected));
        await app.settle(20);
        assert.equal(main().split("start a new task.").length, 2, `${what}, ${when}: said once`);
        assert.ok(!$("main [role=alert]"));
        await app.open(p.endpoint, stays(p));
        await app.openChat("Greet by name");
      }
    });
  await run({ launch: () => "keeps-running" }, async (p) => {
    const id = await p.start("Long job");
    await app.open(p.endpoint, stays(p));
    await app.openChat("Long job");
    p.endSandbox(id);
    await until("cut off", () => $("main [role=alert]"));
    assert.match(text($("main [role=alert]")), /^This task reached its time limit before the agent was done, so it was stopped\. Your message was not sent again\./);
  });
  await run({ launch: () => "keeps-running", limits: { maxExecutionSeconds: 3480 } }, async (p) => {
    const id = await p.start("Long job");
    const task = p.tasks.get(id);
    task.executionExpiresAt = Date.parse(task.createdAt) + 3_600_003;
    await app.open(p.endpoint, stays(p));
    await app.openChat("Long job");
    p.endSandbox(id);
    await until("cut off", () => $("main [role=alert]"));
    assert.match(text($("main [role=alert]")), /^This task reached its time limit of 58 minutes before the agent was done, so it was stopped\. Your message was not sent again\./);
  });
});

// ---- 6. The first minute ----

const STARTING = "Starting the cloud workspace… This usually takes about a minute.";

test("the first message is there at once, and the wait for the workspace is explained until the agent shows up", () =>
  run({ launch: () => "keeps-running" }, async (p) => {
    let accept;
    const real = stays(p);
    await app.open(p.endpoint, async (url, init) => {
      if (init?.method !== "POST" || !String(url).endsWith("/v1/tasks")) return real(url, init);
      await new Promise((r) => (accept = r));
      const response = await real(url, init);
      // The sandbox is still starting: nothing but the message so far.
      const task = [...p.tasks.values()].at(-1);
      if (task) {
        task.events.splice(2);
        Object.assign(task, { status: "provisioning", lastSeq: 2 });
      }
      return response;
    });
    await app.newChat();
    assert.match(main(), /Describe a task/);
    await type("Greet by name");
    await pressEnter();
    await until("on its way", () => accept);
    assert.equal($("[data-composer]").value, "");
    assert.match(main(), /Greet by name/);
    assert.match(main(), /Sending…/);
    assert.doesNotMatch(main(), /Describe a task|Starting/);
    accept();
    await until("starting", () => main().includes(STARTING));
    assert.ok([...doc.querySelectorAll("main [role=status]")].some((el) => text(el).startsWith(STARTING)));
    assert.equal($("main section").textContent.split("Greet by name").length, 2, "the message is there once");
    assert.doesNotMatch(main(), /Sending…|Working…/);
    const [task] = p.tasks.values();
    task.status = "running";
    emit(p, task.id, "status", { status: "running" });
    await until("the agent is there", () => /Waiting for the model…/.test(main()));
    assert.ok(!main().includes(STARTING));

    // It ends with an error, too.
    accept = undefined;
    await app.newChat();
    await type("Second");
    await pressEnter();
    await until("on its way", () => accept);
    accept();
    await until("starting", () => main().includes(STARTING));
    p.endSandbox([...p.tasks.keys()].at(-1), { reason: "runner_stopped" });
    await until("the error", () => $("main [role=alert]"));
    assert.ok(!main().includes(STARTING));

    // Refused: it stays in the chat, and says so.
    accept = undefined;
    p.capacity.full = true;
    await app.newChat();
    await type("Third");
    await pressEnter();
    await until("on its way", () => accept);
    assert.match($("main section").textContent, /Third/);
    accept();
    await until("refused", () => /Not sent\./.test(main()));
    assert.equal($("[data-composer]").value, "");
    assert.doesNotMatch(main(), /Sending…|Starting the cloud|Describe a task/);
  }));

// ---- 7. A plan that ended ----

test("a plan that ended is noticed: on coming back, when a turn or task ends, and when a new task is opened", async () => {
  const { timing } = await app.load("/src/lib/web/billing.ts");
  timing.focusMs = 0;
  const { usePlanStore } = await app.load("/src/lib/plans.ts");
  const status = () => usePlanStore.getState().current?.status;
  const open = async (p) => {
    const id = await p.start("Greet by name");
    await app.open(p.endpoint, stays(p));
    await app.openChat("Greet by name");
    await app.settle(400);
    assert.equal(status(), "active");
    p.accounts.plan = fake.plan("canceled");
    await app.settle(50);
    assert.equal(status(), "active", "this page doesn't know yet");
    return id;
  };
  const noticed = async (what) => {
    await until(what, () => status() === "canceled");
    assert.match(main(), /need(s|) an active/, what);
  };
  await run({ billing: true }, async (p) => {
    await open(p);
    await act(async () => void doc.dispatchEvent(new win.Event("visibilitychange")));
    await noticed("visible again");
  });
  await run({ billing: true }, async (p) => {
    const id = await open(p);
    emit(p, id, "turn_completed", { stopReason: "end_turn" });
    await noticed("a turn ended");
  });
  await run({ billing: true }, async (p) => {
    const id = await open(p);
    p.endSandbox(id);
    await noticed("the task ended");
  });
  await run({ billing: true }, async (p) => {
    await open(p);
    await app.newChat();
    await noticed("a new task was opened");
  });
  // The cloud decides: what the page knows about the plan is no answer to a message.
  await run({ billing: true }, async (p) => {
    let ended = false;
    await app.open(p.endpoint, async (url, init) => {
      if (init?.method === "POST" && String(url).endsWith("/v1/tasks") && !ended) {
        ended = true;
        p.accounts.plan = fake.plan("canceled");
      }
      return p.fetch(url, init);
    });
    await app.newChat();
    await type("Fix the login");
    await pressEnter();
    await until("refused", () => /Fix the login ?Not sent\./.test(main()));
    await noticed("refused");
    assert.equal(started(p), 1);
    assert.equal(p.tasks.size, 0);
    assert.equal(s().toast, null, "the notice above the composer explains it");
    assert.doesNotMatch(main(), /Sending…/);
  });
});

test("a plan that can't be read again changes nothing, and where the cloud reports none it isn't read", async () => {
  const { timing } = await app.load("/src/lib/web/billing.ts");
  timing.focusMs = 0;
  const { usePlanStore } = await app.load("/src/lib/plans.ts");
  for (const plan of [undefined, fake.plan("active")])
    await run({ plan }, async (p) => {
      const id = await p.start("Greet by name");
      let down = false;
      const stream = stays(p);
      await app.open(p.endpoint, async (url, init) => {
        if (down && String(url).endsWith("/v1/capabilities")) throw new TypeError("Failed to fetch");
        return stream(url, init);
      });
      await app.openChat("Greet by name");
      await app.settle(50);
      down = true;
      emit(p, id, "turn_completed", { stopReason: "end_turn" });
      await until("the turn ended", () => view().turnEnds === 1);
      await app.settle(50);
      assert.equal(usePlanStore.getState().load, plan ? "failed" : "loaded");
      assert.equal(view().cloudConnection.connected, true, "the task is not lost with it");
      await app.look();
      assert.doesNotMatch(main(), /your plan|active plan|Cloud plan/);
    });
});

for (const [what, answer] of [["fails", () => Promise.reject(new TypeError("Failed to fetch"))], ["never answers", () => new Promise(() => {})]])
  test(`a message goes out at once while the plan's read ${what}`, () =>
    run({ billing: true }, async (p) => {
      let down = false;
      let asked = 0;
      const stream = stays(p);
      const t = await app.open(p.endpoint, async (url, init) => {
        if (!down || !String(url).endsWith("/v1/capabilities")) return stream(url, init);
        asked++;
        return answer();
      });
      const posts = () => p.requests.filter((r) => r.method === "POST" && /^\/v1\/tasks(\/[^/]+\/messages)?$/.test(r.path)).length;
      down = true;
      const sent = async (message) => {
        const before = [posts(), asked];
        await type(message);
        await pressEnter();
        await app.settle(100);
        assert.equal(posts(), before[0] + 1, `${message}: sent, and not after a wait`);
        assert.equal($("[data-composer]").value, "");
        await until(`${message}: answered`, () => view().state === "idle" && view().transcript.items.some((it) => it.kind === "user" && it.text === message));
        assert.doesNotMatch(main(), /Sending…|can’t be reached|can't be reached/);
        await until("the plan was asked for again", () => asked > before[1]);
      };
      await app.newChat();
      await sent("Greet by name");
      await sent("And in French");
      await sent("And in Dutch");
      assert.equal(view().cloudConnection.connected, true);
      // Of an account that signed out nothing is kept.
      await act(async () => void t.invoke("cloud_sign_out"));
      await until("signed out", () => !s().cloudAccount?.connected);
      assert.equal(t.known, null);
    }));

// ---- 8. Words ----

test("one changed file is one, and an ended chat without a plan offers only what this person can do", async () => {
  await run({}, async (p) => {
    await p.start("Greet by name");
    const t = await app.open(p.endpoint, stays(p));
    await app.openChat("Greet by name");
    const real = t.handlers.cloud_workspace_state;
    t.handlers.cloud_workspace_state = async (a) => {
      const state = await real(a);
      return { ...state, files: state.files.slice(0, 1) };
    };
    await click($('[aria-label="Show changes and terminal"]'));
    await until("the changes", () => /1 changed file · b{12}/.test(panel()));
  });
  for (const billing of [true, false])
    for (const status of ["active", "canceled"])
      await run({ billing, plan: fake.plan(status) }, async (p) => {
        // It ran while there was a plan.
        p.accounts.plan = fake.plan("active");
        const id = await p.start("Greet by name");
        p.endSandbox(id);
        p.accounts.plan = fake.plan(status);
        await app.open(p.endpoint, stays(p));
        await app.openChat("Greet by name");
        await until("told", () => main().includes("This task reached its time limit"));
        const what = `${status}, billing: ${billing}`;
        if (status === "active") {
          assert.ok(button("Start a new task", $("main")), what);
          assert.doesNotMatch(main(), /Cloud plan|active plan/, what);
          return;
        }
        assert.ok(!button("Start a new task", $("main")), what);
        assert.doesNotMatch(main(), /start a new task|New messages need/i, what);
        assert.match(main(), billing ? /Starting a Cloud task needs an active plan\./ : /Running tasks needs a Cloud plan\./, what);
        assert.doesNotMatch($("[data-composer]").placeholder, /Start a new task/, what);
      });
});
