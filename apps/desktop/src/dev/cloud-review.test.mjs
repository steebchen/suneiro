import assert from "node:assert/strict";
import test from "node:test";
import {
  parseCloudReview,
  parseCloudCheckpoints,
  reviewedCloudRequest,
} from "../lib/cloudReview.ts";

const snapshot = {
  operation: "review",
  revision: "a".repeat(40),
  contentHash: "b".repeat(64),
  files: [
    {
      path: "src/main.ts",
      status: "M",
      additions: 1,
      deletions: 0,
      binary: false,
    },
  ],
  diff: "diff --git a/src/main.ts b/src/main.ts\n+safe text",
};

test("atomic full-diff reviews require both pins and reject partial or oversized output", () => {
  const review = parseCloudReview(snapshot);
  assert.equal(review.revision, snapshot.revision);
  assert.equal(review.contentHash, snapshot.contentHash);
  assert.equal(review.files[0].path, "src/main.ts");
  for (const input of [
    null,
    {},
    { ...snapshot, operation: "list" },
    { ...snapshot, contentHash: null },
    { ...snapshot, revision: "newest" },
    { ...snapshot, diff: "a".repeat(1024 * 1024 + 1) },
  ])
    assert.throws(() => parseCloudReview(input));
});

test("cloud review paths reject traversal, absolute paths, controls and duplicate files", () => {
  for (const path of [
    "../secret",
    "/etc/passwd",
    "src/../secret",
    "src" + String.fromCharCode(92) + "secret",
    "src/" + String.fromCharCode(0),
  ])
    assert.throws(() =>
      parseCloudReview({
        ...snapshot,
        files: [{ ...snapshot.files[0], path }],
      }),
    );
  assert.throws(() =>
    parseCloudReview({
      ...snapshot,
      files: [snapshot.files[0], snapshot.files[0]],
    }),
  );
});

test("mutations use exactly the reviewed pins and require explicit confirmation", () => {
  const review = parseCloudReview(snapshot);
  assert.throws(() =>
    reviewedCloudRequest(review, "commit", { message: "Fix" }, false),
  );
  const request = reviewedCloudRequest(
    review,
    "commit",
    { message: " Fix " },
    true,
  );
  assert.deepEqual(request, {
    operation: "commit",
    expectedRevision: snapshot.revision,
    expectedContentHash: snapshot.contentHash,
    confirm: true,
    message: "Fix",
  });
  assert.throws(() =>
    reviewedCloudRequest(
      review,
      "revert_file",
      { path: "unreviewed.ts" },
      true,
    ),
  );
  assert.throws(() =>
    reviewedCloudRequest(review, "commit", { message: "" }, true),
  );
  assert.throws(() => reviewedCloudRequest(review, "unknown", {}, true));
  assert.equal(
    reviewedCloudRequest(review, "revert_file", { path: "src/main.ts" }, true)
      .path,
    "src/main.ts",
  );
});

test("push/PR requests never choose a destination branch and PRs send typed title/base", () => {
  const review = parseCloudReview(snapshot);
  assert.throws(() => reviewedCloudRequest(review, "push", {}, false));
  assert.deepEqual(reviewedCloudRequest(review, "push", {}, true), {
    operation: "push",
    expectedRevision: snapshot.revision,
    expectedContentHash: snapshot.contentHash,
    confirm: true,
  });
  assert.deepEqual(
    reviewedCloudRequest(
      review,
      "pr",
      { message: " Add feature ", base: "main", body: "Why" },
      true,
    ),
    {
      operation: "pr",
      expectedRevision: snapshot.revision,
      expectedContentHash: snapshot.contentHash,
      confirm: true,
      title: "Add feature",
      base: "main",
      body: "Why",
    },
  );
  for (const input of [
    { message: "Title" },
    { message: "", base: "main" },
    { message: "x".repeat(201), base: "main" },
    { message: "Title", base: "--force" },
    { message: "Title", base: "a/../main" },
    // A task's own branch, by its old and by its new name.
    { message: "Title", base: "phantom/task-self" },
    { message: "Title", base: "suneiro/task-self" },
    { message: "Title", base: "main", body: "x".repeat(65_537) },
  ])
    assert.throws(() => reviewedCloudRequest(review, "pr", input, true));
});

test("checkpoint restore uses immutable versioned manifest SHAs, never artifact IDs", () => {
  const checkpoint = "c".repeat(40);
  assert.deepEqual(
    parseCloudCheckpoints({
      checkpoints: [
        { version: 1, sha: checkpoint },
        { version: 2, sha: checkpoint },
        { version: 1, sha: "opaque-id" },
      ],
    }),
    [{ sha: checkpoint }],
  );
  const review = parseCloudReview(snapshot);
  assert.throws(() =>
    reviewedCloudRequest(
      review,
      "restore_checkpoint",
      { checkpoint: "opaque-id" },
      true,
    ),
  );
  assert.equal(
    reviewedCloudRequest(review, "restore_checkpoint", { checkpoint }, true)
      .checkpoint,
    checkpoint,
  );
});
