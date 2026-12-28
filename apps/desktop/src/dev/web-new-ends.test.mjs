import assert from "node:assert/strict";
import test from "node:test";
import { newEnds, REFUSED } from "./newEnds.mjs";
import { webApp } from "./webApp.mjs";

// Web: a pause that lost files, a commit that is off because of it, and a task whose machine never started (newEnds.mjs).
const app = await webApp();
test.after(() => app.stop());
await newEnds(app, { ids: 3100 });

test("a related task from such files is refused in the same words", async () => {
  const { errorText } = await app.load("/src/lib/web/errorText.ts");
  assert.equal(errorText(Object.assign(new Error("raw"), { code: "files_not_compared", status: 409 })), REFUSED);
});
