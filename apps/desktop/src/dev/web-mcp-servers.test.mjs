import assert from "node:assert/strict";
import test from "node:test";
import { webApp } from "./webApp.mjs";

// Web, Settings → MCP servers: the account's own list in the cloud. The real store, transport and screens on the in-memory service.
const app = await webApp();
const { act, actions, fake, until, text, doc, win } = app;
test.after(() => app.stop());

const FORM = 'form[aria-label="MCP server"]';
const label = (name) => doc.querySelector(`[aria-label="${name}"]`);
const press = (el) => act(async () => el.click());
const type = (el, value) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value").set.call(el, value);
    el.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
const submit = () => act(async () => void doc.querySelector(FORM).dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true })));
const button = (name) => [...doc.querySelectorAll("button")].find((b) => text(b) === name);

test("a server is added, changed, switched off and removed, and its secrets leave the page once", async () => {
  app.clearStorage();
  const p = fake.fakePhantom({ ids: 4100, session: { subject: "user_1" }, plan: fake.plan("active") });
  const sent = () => p.requests.filter((r) => r.path.startsWith("/v1/mcp-servers") && r.method !== "GET").at(-1);
  try {
    await app.open(p.endpoint, p.fetch);
    await act(async () => actions.openSettings(true));
    await until("the section", () => button("Add server"));
    assert.doesNotMatch(text(doc.body), /From your agents/);
    await press(button("Add server"));
    assert.equal(button("Local command"), undefined, "cloud tasks take remote servers only");
    await press(button("Add header"));
    const [name, address, header, value] = doc.querySelectorAll(`${FORM} input`);
    await type(name, "docs");
    await type(address, "https://mcp.example.com/SECRET1");
    await type(header, "Authorization");
    await type(value, "Bearer SECRET2");
    await submit();
    await until("the new server", () => label("Edit docs"));
    assert.equal(sent().method, "POST");
    assert.deepEqual(sent().body, { name: "docs", kind: "http", address: "https://mcp.example.com/SECRET1", values: { Authorization: "Bearer SECRET2" } });
    assert.match(text(doc.body), /https:\/\/mcp\.example\.com · Authorization/);

    await press(label("Edit docs"));
    assert.doesNotMatch(doc.body.innerHTML, /SECRET/);
    await submit();
    await until("the saved server", () => label("Edit docs"));
    assert.equal(sent().method, "PUT");
    assert.deepEqual(sent().body, { name: "docs", kind: "http", address: null, values: { Authorization: null } });

    await press(button("Add server"));
    await type(doc.querySelectorAll(`${FORM} input`)[0], "docs");
    await type(doc.querySelectorAll(`${FORM} input`)[1], "https://other.example.com");
    await submit();
    await until("the reason", () => /There is already an MCP server named docs/.test(text(doc.querySelector(`${FORM} [role=alert]`)) ?? ""));
    await press(button("Cancel"));

    await press(label("Use docs"));
    await until("the switch", () => label("Use docs").getAttribute("aria-checked") === "false");
    win.confirm = () => true;
    await press(label("Remove docs"));
    await until("an empty list", () => !label("Edit docs"));
    assert.equal(sent().method, "DELETE");
  } finally {
    await app.close();
  }
});
