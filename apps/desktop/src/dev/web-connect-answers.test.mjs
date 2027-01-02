import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { webApp } from "./webApp.mjs";

// Back from GitHub with what Suneiro Cloud really answers: connectAnswers.json is its own output (the build is in `source`), for made-up
// accounts and repositories. Only tasks and the session are the fake cloud's.
const app = await webApp();
const { s, act, actions, until, text, click, doc, fake, button, settle } = app;
test.after(() => app.stop());

/** The recorded answers: `approve` is what the person does on the hosted page. */
function recorded() {
  const said = JSON.parse(readFileSync(new URL("connectAnswers.json", import.meta.url), "utf8"), (key, value) => (key === "connectedUntil" ? Date.now() + 29 * 86_400_000 : value));
  const all = said.capabilities.repositories;
  let connected = [];
  let now;
  return {
    async answer(method, path) {
      if (path === "/v1/capabilities") return { ...said.capabilities, repositories: connected };
      if (method === "GET") return now;
      now = said.pending;
      const consentId = crypto.randomUUID();
      return { consentId, consentUrl: `${said.capabilities.repositoryAccess.connect.origin}/repository-broker/consent/${consentId}?ticket=${"A".repeat(43)}`, expiresAt: Date.now() + 300_000 };
    },
    async approve(_id, which) {
      now = said[which];
      const { repository, repositories = [repository] } = now.selection;
      connected = all.filter((r) => connected.includes(r) || repositories.some((x) => x.id === r.id));
    },
    async disconnect() {
      connected = connected.filter((r) => !said.several.selection.repositories.some((x) => x.id === r.id));
      now = said.disconnected;
    },
    expire: () => void (now = said.expired),
  };
}
const server = recorded();

const WORDS = "My words before GitHub";
const listed = () => [...doc.querySelectorAll('[aria-label="Connected repositories"] li span')].map(text);
const section = () => doc.querySelector("[data-connect]");

test("one and several repositories come back: the list is fresh, also after a reload, and the draft stays in its repository", { timeout: 120_000 }, async () => {
  const phantom = fake.fakePhantom({ session: { subject: "user_1" }, plan: fake.plan("active"), publish: true });
  const fetch = async (input, init = {}) => {
    const { pathname } = new URL(String(input));
    const mine = pathname.startsWith("/v1/repositories/connect");
    if (!mine && pathname !== "/v1/capabilities") return phantom.fetch(input, init);
    const answer = await server.answer(init.method ?? "GET", pathname, init.body);
    if (mine) return Response.json(answer);
    const caps = await (await phantom.fetch(input, init)).json();
    return Response.json({ ...caps, auth: { ...caps.auth, ...answer.auth }, features: { ...caps.features, ...answer.features, relatedTasks: true }, repositoryAccess: answer.repositoryAccess, repositories: [fake.FAKE_REPO, ...answer.repositories] });
  };
  const load = () => app.open(phantom.endpoint, fetch);
  const connect = async () => {
    await act(async () => actions.openSettings());
    await until("the section", section);
    const opened = app.opened.length;
    await click(button("Connect on GitHub", section()) ?? button("Connect another", section()));
    await until("the tab went on", () => app.opened.length > opened && /Continue in your browser/.test(text(section())));
    assert.equal(new URL(app.opened.at(-1)).origin, "https://api.example");
    return /consent\/([^?]+)/.exec(app.opened.at(-1))[1];
  };
  const back = async (id) => {
    await app.look();
    await until("back in the draft", () => s().page === "workspace" && s().selectedWorkspace === id);
    assert.equal(s().drafts[app.sessionOf(id)], WORDS);
    assert.equal(s().workspaces.find((w) => w.id === id).repoId, fake.FAKE_REPO.id, "no repository was added to the task");
  };
  await load();
  await act(() => actions.createWorkspace(fake.FAKE_REPO.id, "cloud"));
  const draft = s().selectedWorkspace;
  await act(async () => actions.setDraft(app.sessionOf(draft), WORDS));

  let id = await connect();
  await app.look();
  assert.match(text(section()), /Continue in your browser/, "pending");
  await server.approve(id, "single");
  await back(draft);
  assert.match(s().toast.text, /^Connected\. beta\/fourth is now in your repository list\.$/);

  id = await connect();
  await server.approve(id, "several");
  await back(draft);
  assert.match(s().toast.text, /^Connected\. 3 repositories are now in your repository list\.$/);
  const names = ["acme/other", "acme/private", "beta/fourth", "beta/third"];
  const check = async () => {
    await act(async () => actions.openSettings());
    await until("the list", () => listed().length === 4);
    assert.deepEqual(listed(), names);
    const ids = s().repos.filter((r) => !r.unavailable).map((r) => r.id);
    for (const repository of ["github_7001", "github_7002", "github_7003", "github_7004"]) assert.ok(ids.includes(repository));
  };
  await check();
  await load();
  await check();

  // Connected and disconnected on the hosted page before this one looked.
  await act(() => actions.createWorkspace(fake.FAKE_REPO.id, "cloud"));
  const later = s().selectedWorkspace;
  await act(async () => actions.setDraft(app.sessionOf(later), WORDS));
  id = await connect();
  await server.approve(id, "several");
  await server.disconnect(id);
  await app.look();
  await until("the words", () => /The link has expired, or the connection was ended\./.test(text(section())));
  await until("the list without them", () => listed().length === 1);
  assert.deepEqual(listed(), ["beta/fourth"]);
  assert.equal(s().drafts[app.sessionOf(later)], WORDS);
  assert.equal(s().workspaces.find((w) => w.id === later).repoId, fake.FAKE_REPO.id);

  // A link nobody opened in time.
  id = await connect();
  await server.expire(id);
  await app.look();
  await until("the words", () => /The link has expired, or the connection was ended\./.test(text(section())));
  assert.equal(listed().length, 1);
  await settle(20);
});
