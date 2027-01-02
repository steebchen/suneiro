import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { APP, browserTest, inApp, openChat, settled } from "./webAccounts.mjs";

// Web: another account signs in beside this tab while GitHub's address is asked for, or waits for a click. Through boot.ts and
// main.tsx, with a cloud for each account. Nothing of the first one is opened, kept or sent as the other.
const CONNECT = "/v1/repositories/connect";

for (const blocked of [false, true])
  browserTest(`another account ${blocked ? "while the address waits for a click" : "before the address is there"}: it is opened nowhere`, async (b) => {
    const { tab, p, s, actions, sessionId, api } = await openChat(b);
    const tabs = [];
    const win = p.doc.defaultView;
    win.open = () => {
      if (blocked) return null;
      const t = { document: new Window().document, closed: false, url: null, sessionStorage: { clear() {} }, close: () => void (t.closed = true), location: { replace: (url) => void (t.url = url) } };
      tabs.push(t);
      return t;
    };
    await p.until("connecting is offered", () => s().cloudRepositoryPolicy.connections);
    actions.setDraft(sessionId, "Ada's unsent words");
    let go;
    const answer = new Promise((r) => (go = r));
    b.answer = async (path) => (path === CONNECT && !blocked ? void (await answer) : undefined);
    const { connectRepository, openConnection, useConnection } = await p.server.ssrLoadModule("/src/lib/repositoryConnect.ts");
    const connecting = connectRepository();
    if (blocked) {
      await connecting;
      assert.equal(useConnection.getState().state.unopened, "once");
    } else assert.equal(tabs.length, 1);

    b.session = "user_c";
    b.ended.add("user_a");
    void api.cloudRefresh().catch(() => {});
    await p.until("the tab loads again", () => p.reloads() > 0);
    b.ended.delete("user_a");
    go();
    await connecting;
    if (blocked) await openConnection();
    await settled(200);
    assert.ok(tabs.every((t) => t.closed && t.url === null));
    assert.equal(useConnection.getState().state.consentId, null);
    const kept = () => [tab, b.local].flatMap((store) => [...Array(store.length)].map((_, i) => `${store.key(i)}=${store.getItem(store.key(i))}`)).join("\n");
    assert.doesNotMatch(kept(), /ticket|consentReturn|Ada's/);

    const next = await b.visit(tab, APP);
    await inApp(next);
    await settled(300);
    const state = (await next.server.ssrLoadModule("/src/lib/repositoryConnect.ts")).useConnection.getState().state;
    assert.equal(state.status, "idle");
    assert.ok(b.requests.some((r) => r.account === "user_c"));
    assert.deepEqual(b.requests.filter((r) => r.path.startsWith(CONNECT)).map((r) => [r.account, r.method]), [["user_a", "POST"]]);
  });
