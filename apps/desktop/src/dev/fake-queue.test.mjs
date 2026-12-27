import assert from "node:assert/strict";
import test from "node:test";
import { FAKE_KEY, FAKE_REPO, fakePhantom, plan, REVISION } from "./fakePhantom.ts";

// The fake cloud's message queue answers as the real one: steebchen/phantom#131 at ce6e46a, docs/API.md ("Messages while a turn runs") and
// tests/message-queue{,-stop,-switch}.test.ts there. Without this the app's tests would prove nothing.
let runs = 5000;
const EDITOR = crypto.randomUUID();
const OTHER = crypto.randomUUID();

/** A task whose turns run until `p.finish(id)`. */
async function cloud(options = {}) {
  const p = fakePhantom({ ids: ++runs, session: { subject: "user_1" }, plan: plan("active"), launch: () => "keeps-running", repliesRun: true, features: { messageQueue: true }, limits: { maxQueuedMessages: 5 }, ...options });
  const call = async (method, path, body, key = crypto.randomUUID()) => {
    const answer = await p.fetch(`${p.endpoint}/v1/${path}`, { method, headers: { Authorization: `Bearer ${FAKE_KEY}`, ...(key && method !== "GET" ? { "Idempotency-Key": key } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: answer.status, ...(await answer.json()) };
  };
  const { task } = await call("POST", "tasks", { source: { repositoryId: FAKE_REPO.id, revision: REVISION }, agent: { family: "claude" }, prompt: "Fix it" });
  const at = `tasks/${task.id}`;
  const send = (prompt, whenBusy, key) => call("POST", `${at}/messages`, { prompt, ...(whenBusy ? { whenBusy } : {}) }, key);
  const item = (id, method, body, sub = "", key) => call(method, `${at}/queue/${id}${sub}`, body, key);
  return {
    p,
    id: task.id,
    call,
    at,
    send,
    queue: async (prompt) => (await send(prompt, "queue")).queuedId,
    remove: (id, key) => item(id, "DELETE", undefined, "", key),
    save: (id, prompt, expectedVersion, editId) => item(id, "PATCH", { prompt, expectedVersion, ...(editId ? { editId } : {}) }),
    editing: (id, body) => item(id, "POST", body, "/editing", null),
    again: (id, body = {}) => item(id, "POST", body, "/send"),
    cancel: () => call("POST", `${at}/cancel`, {}),
    task: async () => (await call("GET", at)).task,
    states: async () => ((await call("GET", at)).task.queue ?? []).map((i) => [i.text, i.state, i.code]),
    changes: () => p.tasks.get(task.id).events.filter((e) => e.type === "queue_changed").map((e) => e.payload),
    turns: () => p.tasks.get(task.id).events.filter((e) => e.type === "user_message").map((e) => e.payload.text),
  };
}
const refusal = ({ status, error }) => [status, error.code, error.details];
const shape = (answer) => Object.keys(answer).sort();

test("held: after a Stop, a failed turn, the end of the time, and archiving", async () => {
  const archive = (q) => {
    q.p.places.refuse = { code: "concurrency_limit" };
    q.p.finish(q.id);
    return q.call("POST", `${q.at}/archive`, {});
  };
  for (const [end, code] of [
    [(q) => q.cancel(), "task_stopped"],
    [(q) => q.p.finish(q.id, "", "failed"), "task_ended"],
    [(q) => q.p.endSandbox(q.id), "task_ended"],
    [archive, "task_ended"],
  ]) {
    const q = await cloud();
    await q.queue("One");
    await end(q);
    assert.deepEqual(await q.states(), [["One", "held", code]]);
    assert.deepEqual(q.changes().at(-1), { waiting: 0, held: 1 });
  }
});

test("`queue_changed` counts, comes when an editor opens or closes, and not when one is extended or runs out", async () => {
  const q = await cloud();
  const id = await q.queue("One");
  assert.deepEqual(q.changes(), [{ waiting: 1, held: 0 }]);
  const open = { editId: EDITOR, expectedVersion: 1 };
  const count = () => q.changes().length;
  await q.editing(id, open);
  assert.equal(count(), 2);
  await q.editing(id, open);
  assert.equal(count(), 2, "extended");
  await q.editing(id, { editId: EDITOR, done: true });
  assert.equal(count(), 3);
  await q.editing(id, { editId: EDITOR, done: true });
  assert.equal(count(), 3, "closed already");
  await q.editing(id, open);
  assert.equal(count(), 4);
  q.p.holdRanOut(q.id);
  assert.equal(count(), 4, "over without a word");
  await q.editing(id, open);
  assert.equal(count(), 5, "again after that");
  q.p.finish(q.id);
  q.p.holdRanOut(q.id);
  assert.deepEqual([q.changes().at(-1), q.turns()], [{ waiting: 0, held: 0 }, ["Fix it", "One"]]);
  const types = q.p.tasks.get(q.id).events.map((e) => e.type);
  assert.ok(types.lastIndexOf("user_message") < types.lastIndexOf("queue_changed"));
});

test("`queue_full`: `allowed` only for the number of messages, not for 200,000 bytes", async () => {
  const q = await cloud();
  const big = "ü".repeat(49_000);
  const first = await q.queue(big);
  await q.queue(big);
  assert.deepEqual(refusal(await q.send("x".repeat(5_000), "queue")), [409, "queue_full", undefined]);
  assert.equal((await q.save(first, "Small", 1)).status, 200);
  for (const text of ["3", "4", "5"]) await q.queue(text);
  assert.deepEqual(refusal(await q.send("6", "queue")), [409, "queue_full", { allowed: 5 }]);
  assert.deepEqual(refusal(await q.send("6", "stop")), [409, "queue_full", { allowed: 5 }]);
  assert.equal((await q.task()).status, "running", "a refused stop stops nothing");
});

test("DELETE: 200 with `{task, queuedId}`, also when it is gone, and with `sent` when it became a turn", async () => {
  const q = await cloud();
  const [one, two] = [await q.queue("One"), await q.queue("Two")];
  const key = crypto.randomUUID();
  const done = await q.remove(one, key);
  assert.deepEqual([done.status, shape(done), done.queuedId, done.task.queue.map((i) => i.text)], [200, ["queuedId", "status", "task"], one, ["Two"]]);
  assert.deepEqual([(await q.remove(one)).status, shape(await q.remove(one, key))], [200, ["queuedId", "status", "task"]]);
  q.p.finish(q.id);
  const late = await q.remove(two);
  assert.deepEqual([late.status, late.sent, late.task.queue], [200, true, undefined]);
  assert.deepEqual([refusal(await q.again(one)), refusal(await q.again(two))], [[404, "queue_item_not_found", undefined], [409, "queue_item_sent", undefined]]);
});

test("PATCH and `editing`: 200 with the task, and refusals without details", async () => {
  const q = await cloud();
  const id = await q.queue("One");
  const open = await q.editing(id, { editId: EDITOR, expectedVersion: 1 });
  assert.deepEqual([open.status, shape(open), open.task.queue[0].editingUntil], [200, ["editingUntil", "queuedId", "status", "task"], open.editingUntil]);
  for (const busy of [await q.editing(id, { editId: OTHER, expectedVersion: 1 }), await q.editing(id, { editId: OTHER, done: true }), await q.save(id, "Mine", 1), await q.again(id)]) assert.deepEqual(refusal(busy), [409, "queue_item_editing", undefined]);
  const saved = await q.save(id, "Two", 1, EDITOR);
  assert.deepEqual([saved.status, shape(saved), saved.task.queue[0].version, saved.task.queue[0].editingUntil], [200, ["queuedId", "status", "task"], 2, undefined]);
  assert.deepEqual(refusal(await q.save(id, "Three", 1)), [409, "stale_queue_item", undefined]);
  assert.deepEqual(refusal(await q.editing(id, { editId: EDITOR, expectedVersion: 1 })), [409, "stale_queue_item", undefined]);
  assert.deepEqual(shape(await q.editing(id, { editId: EDITOR, done: true })), ["queuedId", "status", "task"]);
  assert.equal((await q.editing(id, { editId: "mine", expectedVersion: 2 })).status, 400);
});

test("a second stop has the `commandId` of the first; without a turn there is none; one that has not begun isn't stopped", async () => {
  const q = await cloud();
  q.p.stops.slow = true;
  await q.queue("Z");
  const x = await q.send("X", "stop");
  const y = await q.send("Y", "stop");
  assert.deepEqual([x.status, typeof x.commandId, y.commandId], [202, "string", x.commandId]);
  assert.equal(q.p.tasks.get(q.id).events.filter((e) => e.payload.status === "cancelling").length, 1);
  assert.deepEqual((await q.task()).queue.map((i) => [i.text, i.now]), [["X", true], ["Y", true], ["Z", undefined]]);
  for (const refused of [await q.save(x.queuedId, "New", 1), await q.editing(x.queuedId, { editId: EDITOR, expectedVersion: 1 })]) assert.deepEqual(refusal(refused), [409, "queue_item_sending", undefined]);
  q.p.places.refuse = { code: "concurrency_limit" };
  q.p.stopped(q.id);
  assert.equal((await q.task()).status, "cancelled");
  assert.equal((await q.send("W", "stop")).commandId, undefined);
  q.p.placeFree(q.id);
  assert.deepEqual(q.turns(), ["Fix it", "X"]);
  q.p.tasks.get(q.id).status = "queued";
  assert.deepEqual(refusal(await q.send("Now", "stop")), [409, "turn_not_running", undefined]);
});

test("`send` puts a held message before the others; the day's turns hold them all", async () => {
  const q = await cloud();
  q.p.stops.slow = true;
  const held = await q.queue("Held");
  await q.cancel();
  await q.queue("After the stop");
  assert.deepEqual([(await q.again(held)).status, await q.states()], [202, [["Held", "waiting", undefined], ["After the stop", "waiting", undefined]]]);
  q.p.places.refuse = { code: "plan_limit_reached", limit: "dailyTurns" };
  q.p.stopped(q.id);
  assert.deepEqual((await q.task()).queue.map((i) => [i.state, i.code, i.limit]), Array(2).fill(["held", "plan_limit_reached", "dailyTurns"]));
});

test("`task.queue`: only at the task itself and in the queue's answers, and missing when nothing waits", async () => {
  const q = await cloud();
  assert.ok(!("queue" in (await q.task())));
  const key = crypto.randomUUID();
  assert.equal((await q.send("One", "queue", key)).task.queue.length, 1);
  assert.equal((await q.task()).queue.length, 1);
  assert.ok(!("queue" in (await q.call("GET", "tasks")).tasks[0]));
  assert.equal((await q.call("GET", `operations/${key}`)).result.task.queue.length, 1);
  assert.ok(!("queue" in (await q.cancel()).task));
});

test("a caller without a queue: 409 `queue_unavailable`, and the capabilities say no", async () => {
  const q = await cloud({ nativeOwner: false });
  assert.equal((await q.call("GET", "capabilities")).features.messageQueue, false);
  for (const refused of [await q.send("One", "queue"), await q.send("One", "stop"), await q.remove(crypto.randomUUID()), await q.again(crypto.randomUUID())]) assert.deepEqual(refusal(refused), [409, "queue_unavailable", undefined]);
  assert.equal((await q.send("One", "later")).status, 400);
  assert.deepEqual(refusal(await q.send("One")), [409, "turn_active", undefined]);
});

test("switched off: what waits is held and still shown; only DELETE and Stop work, and on again it stays held", async () => {
  const features = { messageQueue: true };
  const q = await cloud({ features });
  const [one, two] = [(await q.send("One", "queue")).queuedId, (await q.send("Two", "queue")).queuedId];
  features.messageQueue = false;
  for (const refused of [await q.send("Three", "queue"), await q.send("Three", "stop"), await q.again(one), await q.editing(one, { editId: crypto.randomUUID(), expectedVersion: 1 })]) assert.deepEqual(refusal(refused), [409, "queue_unavailable", undefined]);
  q.p.pass(q.id);
  assert.deepEqual(await q.states(), [["One", "held", "queue_unavailable"], ["Two", "held", "queue_unavailable"]]);
  assert.equal((await q.remove(one)).status, 200);
  q.p.finish(q.id);
  assert.deepEqual(await q.states(), [["Two", "held", "queue_unavailable"]]);
  features.messageQueue = true;
  q.p.pass(q.id);
  assert.deepEqual(await q.states(), [["Two", "held", "queue_unavailable"]]);
  assert.equal((await q.again(two)).status, 202);
  assert.deepEqual(await q.states(), []);
});
