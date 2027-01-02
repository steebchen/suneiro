import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readCloudResource } from "../lib/cloud.ts";
import { parseUnifiedDiff } from "../lib/diff.ts";
import { CloudReadUnavailable } from "../components/ChangesPanel.tsx";

test("stopped, expired and unavailable cloud reads are never synthesized as empty data or retried", async () => {
  let reads = 0;
  for (const reason of ["runtime stopped", "lease expired", "source unavailable"]) {
    const result = await readCloudResource(async () => { reads++; throw Error(reason); });
    assert.deepEqual(result, { available: false });
    assert.ok(!("data" in result));
    assert.ok(!JSON.stringify(result).includes(reason));
  }
  assert.equal(reads, 3);
});

test("legitimate empty cloud checkouts and diffs remain distinguishable from failed reads", async () => {
  assert.deepEqual(await readCloudResource(async () => []), { available: true, data: [] });
  assert.deepEqual(await readCloudResource(async () => ""), { available: true, data: "" });
  // The diff parser correctly ignores non-diff errors; callers must render a read failure instead.
  assert.equal(parseUnifiedDiff("error: runtime stopped").hunks.length, 0);
  assert.deepEqual(await readCloudResource(async () => { throw Error("runtime stopped"); }), { available: false });
});

test("cloud list and diff failures render an accessible unavailable state, never No changes", () => {
  for (const resource of ["changes", "file diff"]) {
    const html = renderToStaticMarkup(createElement(CloudReadUnavailable, { resource, onRetry: () => {} }));
    assert.ok(html.includes('role="alert"'));
    assert.ok(html.includes("unavailable"));
    assert.ok(html.includes("stopped, expired, or temporarily inaccessible"));
    assert.ok(html.includes("No local fallback was used"));
    assert.ok(html.includes("Retry cloud read"));
    assert.ok(!html.includes("No changes"));
  }
});

test("software review stays mounted independently of deprecated files/changes capability flags", () => {
  const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  const workspace = source("../components/WorkspaceView.tsx");
  const gate = workspace.slice(workspace.indexOf("const cloudReview ="), workspace.indexOf("const sessionTitle", workspace.indexOf("const cloudReview =")));
  assert.ok(gate.includes("cloudFeatures.workspaceReview === true"));
  assert.ok(gate.includes("cloudFeatures.workspaceCommands === true"));
  assert.ok(!gate.includes("cloudFeatures.files"));
  assert.ok(!gate.includes("cloudFeatures.changes"));
  const fallback = source("../components/ChangesPanel.tsx");
  assert.ok(fallback.includes("readCloudResource(() => api.changedFiles(workspaceId))"));
  assert.ok(fallback.includes("readCloudResource(() => api.fileDiff(workspaceId, path))"));
  assert.ok(fallback.includes('resource="changes"'));
  assert.ok(fallback.includes('resource="file diff"'));
  const review = source("../components/CloudChangesPanel.tsx");
  assert.ok(review.includes("api.cloudWorkspaceState(workspaceId, repositoryId)"));
  assert.ok(!review.includes("api.changedFiles("));
  assert.ok(!review.includes("api.fileDiff("));
});

test("legacy cloud fallback does not poll or re-read on workspace activity ticks", () => {
  const source = readFileSync(new URL("../components/ChangesPanel.tsx", import.meta.url), "utf8");
  assert.ok(source.includes("const refreshTick = cloud ? 0 : tick"));
  assert.ok(source.includes("if (cloud) return;"));
  const guard = source.indexOf("if (cloud) return;");
  assert.ok(guard >= 0 && guard < source.indexOf("setInterval", guard));
  assert.ok(source.includes("[refresh, refreshTick, cloud]"));
});
