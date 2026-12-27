import { queuePage } from "./queuePage.mjs";
import { webApp } from "./webApp.mjs";

/** One browser of its own, as a process: runs the functions the test sends it (web-two-browsers.test.mjs, web-two-queues.test.mjs). */
const app = await webApp(JSON.parse(process.argv[2] ?? "{}"));
app.page = queuePage(app);
process.on("message", async ({ id, source, arg }) => {
  try {
    const value = await new Function("app", "arg", `return (${source})(app, arg)`)(app, arg);
    process.send({ id, value });
  } catch (e) {
    process.send({ id, error: e?.stack ?? String(e) });
  }
});
process.on("disconnect", () => process.exit());
process.send({ ready: true });
