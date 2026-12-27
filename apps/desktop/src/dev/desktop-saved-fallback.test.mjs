// The same panel and the same tests in the Mac app's build, where an error is plain text and nothing tells that a task has ended.
process.env.CHANGES_ON = "mac";
await import("./web-saved-fallback.test.mjs");
