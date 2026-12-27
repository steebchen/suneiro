// The same screen and the same tests in the Mac app's build: there, too, it looks by itself.
process.env.CONNECT_ON = "mac";
await import("./web-connect-repository.test.mjs");
