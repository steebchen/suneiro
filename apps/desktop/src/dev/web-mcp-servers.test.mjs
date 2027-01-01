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

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { resolve, promise }; };
const input = name => ({id:null,name,kind:"http",address:"https://example.test/mcp",values:{}});

test("a pending save cannot close a different draft and full-list writes cannot overtake it", async () => {
  app.clearStorage();
  const p = fake.fakePhantom({ ids: 4200, session: { subject: "owner-a" }, plan: fake.plan("active") });
  const entered = deferred(), release = deferred(), methods = [];
  let hold = false;
  try {
    await app.open(p.endpoint, async (url, init={}) => {
      if (String(url).includes("/v1/mcp-servers") && init.method !== "GET") {
        methods.push(init.method);
        if (hold && init.method === "PUT") { entered.resolve(); await release.promise; }
      }
      return p.fetch(url, init);
    });
    const [a] = await app.api.saveMcpServer(input("first"));
    await app.api.saveMcpServer(input("second"));
    await act(async () => actions.openSettings(true));
    await until("servers", () => label("Edit first"));
    hold = true;
    await press(label("Edit first")); await type(doc.querySelector(FORM + " input"), "renamed"); await submit(); await entered.promise;
    await press(label("Edit second"));
    await type(doc.querySelector(FORM + " input"), "keep-this-draft");
    assert.ok(label("Edit first").disabled);
    await press(label("Edit first"));
    assert.equal(doc.querySelector(FORM + " input").value,"keep-this-draft");
    assert.ok(button("Save").disabled);
    assert.ok(label("Use first").disabled);
    const secondWrite = app.api.enableMcpServer(a.id,false);
    await app.settle(); assert.deepEqual(methods,["POST","POST","PUT"]);
    release.resolve(); await secondWrite; await app.settle();
    assert.deepEqual(methods,["POST","POST","PUT","PATCH"]);
    assert.equal(doc.querySelector(FORM + " input").value,"keep-this-draft");
    await press(label("Edit renamed"));
    assert.equal(doc.querySelector(FORM + " input").value,"renamed");
    assert.doesNotMatch(text(doc.querySelector(FORM)),/New tasks use the server/);
    assert.equal((await app.api.mcpServers()).find(s=>s.id===a.id).enabled,false);
  } finally { release.resolve(); await app.close(); }
});

test("account switches discard stale replies and queued writes; service errors never display the submitted secrets", async () => {
  app.clearStorage();
  const p = fake.fakePhantom({ ids: 4300, session: { subject: "owner-a" }, plan: fake.plan("active") });
  const entered = deferred(), release = deferred(); let switched=false, fail=true, writes=0;
  try {
    await app.open(p.endpoint, async (url, init={}) => {
      if (String(url).includes("/v1/mcp-servers")) {
        if (init.method === "POST") {
          writes++;
          if (fail) return Response.json({error:{code:"invalid_mcp_server",message:"URL /synthetic-private-path; Authorization: synthetic-header",details:{header:"synthetic-header"}}},{status:400});
          entered.resolve(); await release.promise;
        }
        if (switched && init.method === "GET") return Response.json({servers:[]});
      }
      return p.fetch(url,init);
    });
    await act(async () => actions.openSettings(true)); await until("section",()=>button("Add server"));
    await press(button("Add server")); await type(doc.querySelectorAll(FORM+" input")[0],"old-account-server");
    await type(doc.querySelectorAll(FORM+" input")[1],"https://example.test/mcp");
    await submit(); await until("safe refusal",()=>text(doc.querySelector(FORM+" [role=alert]"))?.includes("Names must be unique"));
    assert.doesNotMatch(doc.body.innerHTML,/synthetic-private-path|synthetic-header/);
    fail=false; await submit(); await entered.promise;
    const queued=app.api.saveMcpServer(input("never-send")).then(()=>false,()=>true);
    // Same transport, a different authenticated owner while A's POST is outstanding.
    const auth=app.transport().options.auth; const account={...auth.account(),subject:"owner-b"};
    auth.account=()=>account; switched=true;
    await act(async()=>app.useStore.setState({cloudAccount:account}));
    release.resolve(); assert.ok(await queued);
    await until("second account",()=>button("Add server")); await app.settle();
    assert.equal(writes,2); assert.equal(label("Edit old-account-server"),null); assert.equal(doc.querySelector(FORM),null);
    assert.doesNotMatch(doc.body.innerHTML,/synthetic-private-path|synthetic-header/);
  } finally { release.resolve(); await app.close(); }
});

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
    await until("the reason", () => /Names must be unique/.test(text(doc.querySelector(`${FORM} [role=alert]`)) ?? ""));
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
