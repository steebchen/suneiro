import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  canonicalPublicRepository,
  createRepositoryConsent,
  parseConsentStart,
  parseConsentStatus,
  registerPublicRepository,
  repositoryPolicy,
} from "../lib/repositoryConsent.ts";
import { createRepositoryConsentMock } from "./repositoryConsentMock.ts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CloudRepositoryAccess } from "../components/CloudRepositoryAccess.tsx";
import { api } from "../lib/api.ts";

function setup(options = {}) {
  const mock = createRepositoryConsentMock({ enabled: true, ...options });
  mock.setNativeOwner(true);
  const policy = repositoryPolicy(mock.capabilities());
  const states = [],
    opened = [];
  const transport = {
    begin: (permissions, ttlSeconds) =>
      Promise.resolve().then(() =>
        mock.handlers.cloud_begin_repository_connection({
          permissions,
          ttlSeconds,
        }),
      ),
    status: (consentId) =>
      Promise.resolve().then(() =>
        mock.handlers.cloud_repository_connection({ consentId }),
      ),
    open: async (url) => {
      opened.push(url);
    },
  };
  const controller = createRepositoryConsent(policy, transport, (state) =>
    states.push(state),
  );
  return { mock, policy, states, opened, transport, controller };
}

test("repository UI requires exact native-owner, scope and server flags, never account labels", () => {
  const { mock } = setup({ publish: true });
  const caps = mock.capabilities();
  assert.equal(repositoryPolicy(caps).connections, true);
  assert.equal(repositoryPolicy(caps).publicRegistration, true);
  assert.equal(repositoryPolicy(caps).publish, true);
  for (const value of [
    {},
    { ...caps, auth: { ...caps.auth, nativeOwner: undefined } },
    { ...caps, auth: { ...caps.auth, nativeOwner: false } },
    { ...caps, auth: { nativeOwner: true, capabilities: [] } },
    { ...caps, features: {} },
    {
      ...caps,
      repositoryAccess: {
        ...caps.repositoryAccess,
        connect: { available: true, origin: "https://broker.invalid/path" },
      },
    },
  ])
    assert.equal(repositoryPolicy(value).connections, false);
  mock.setNativeOwner(false);
  assert.equal(repositoryPolicy(mock.capabilities()).publicRegistration, false);
  assert.throws(() =>
    mock.handlers.cloud_register_public_repository({
      url: "https://github.com/public/repo",
    }),
  );
  assert.throws(() =>
    mock.handlers.cloud_begin_repository_connection({ permissions: ["read"] }),
  );
});

test("consent tickets are short-lived transient URLs; requested grant lifetime is separate", async () => {
  const { controller, states, opened, mock } = setup();
  await controller.begin(["read"], 86400);
  const state = controller.getState();
  assert.equal(state.status, "pending");
  assert.deepEqual(state.permissions, ["read"]);
  assert.equal(state.requestedGrantTtlSeconds, 86400);
  assert.ok(
    state.ticketExpiresAt > Date.now() &&
      state.ticketExpiresAt <= Date.now() + 360000,
  );
  assert.equal(opened.length, 1);
  const ticket = new URL(opened[0]).searchParams.get("ticket");
  assert.ok(!JSON.stringify(states).includes(ticket));
  assert.ok(!JSON.stringify(states).includes("consentUrl"));
  assert.ok(!JSON.stringify(mock.pending()).includes(ticket));
  assert.deepEqual(
    mock.calls.map((call) => call.operation),
    ["begin"],
  );
});

test("consent rejects hostile origin/path/query, escalated permissions and grant-sized browser expiry", () => {
  const { mock, policy } = setup({ publish: true });
  const result = mock.handlers.cloud_begin_repository_connection({
    permissions: ["read"],
    ttlSeconds: 86400,
  });
  assert.doesNotThrow(() => parseConsentStart(result, policy, ["read"], 86400));
  for (const invalid of [
    {
      ...result,
      consentUrl: result.consentUrl.replace(
        "identity.preview.invalid",
        "evil.invalid",
      ),
    },
    {
      ...result,
      consentUrl: result.consentUrl.replace(
        "/repository-broker/consent/",
        "/other/",
      ),
    },
    { ...result, consentUrl: result.consentUrl + "&extra=true" },
    { ...result, consentUrl: result.consentUrl + "#secret" },
    { ...result, permissions: ["read", "publish"] },
    {
      ...result,
      expiresAt: Date.now() + 86400000,
      ticketExpiresAt: Date.now() + 86400000,
    },
    { ...result, ticketExpiresAt: Date.now() - 1 },
    { ...result, requestedGrantTtlSeconds: 3600 },
  ])
    assert.throws(() => parseConsentStart(invalid, policy, ["read"], 86400));
});

test("a 30-minute ticket passes with a minute of clock slack, and nothing longer", () => {
  const { mock, policy } = setup();
  const result = mock.handlers.cloud_begin_repository_connection({
    permissions: ["read"],
    ttlSeconds: 86400,
  });
  const now = Date.now();
  const start = (lifetime) =>
    parseConsentStart(
      { ...result, expiresAt: now + lifetime, ticketExpiresAt: now + lifetime },
      policy,
      ["read"],
      86400,
      now,
    );
  for (const lifetime of [1_800_000, 1_860_000])
    assert.equal(start(lifetime).metadata.ticketExpiresAt, now + lifetime);
  assert.throws(() => start(1_860_001), /short lifetime/);
});

test("publish permission needs separate advertised support and explicit read-plus-publish choice", async () => {
  const readOnly = setup();
  await assert.rejects(readOnly.controller.begin(["read", "publish"], null));
  assert.equal(readOnly.mock.calls.length, 0);
  const allowed = setup({ publish: true, status: "active" });
  await allowed.controller.begin(["read", "publish"], null);
  await allowed.controller.refresh();
  assert.deepEqual(allowed.controller.getState().repository.permissions, [
    "read",
    "publish",
  ]);
  assert.deepEqual(allowed.mock.calls[0].permissions, ["read", "publish"]);
});

test("pending, active and revoked status checks are GET-only and never replay consent POST", async () => {
  const { controller, mock } = setup();
  await controller.begin(["read"], null);
  await controller.refresh();
  assert.equal(controller.getState().status, "pending");
  mock.setStatus(controller.getState().consentId, "active");
  await controller.refresh();
  assert.equal(controller.getState().status, "active");
  assert.deepEqual(controller.getState().repository.permissions, ["read"]);
  mock.setStatus(controller.getState().consentId, "revoked");
  await controller.refresh();
  assert.equal(controller.getState().status, "revoked");
  assert.equal(controller.getState().repository, null);
  assert.equal(
    mock.calls.filter((call) => call.operation === "begin").length,
    1,
  );
});

test("lost acknowledgement and restoring safe pending metadata never initiate a POST", async () => {
  const { controller, mock, policy } = setup({ loseAcknowledgement: true });
  await controller.begin(["read"], null);
  assert.equal(controller.getState().status, "unconfirmed");
  assert.equal(controller.getState().consentId, null);
  await controller.refresh();
  const restored = createRepositoryConsent(
    policy,
    {
      begin: async () => {
        throw Error("must not replay");
      },
      status: async () => ({ status: "pending" }),
      open: async () => {
        throw Error("no saved browser URL");
      },
    },
    () => {},
  );
  restored.restore(mock.pending());
  await restored.refresh();
  assert.equal(restored.getState().status, "unconfirmed");
  assert.equal(mock.calls.length, 1);
});

test("a consent refused for too many changes did not happen: the one before it stays", async () => {
  const { controller, transport, mock } = setup();
  const begin = transport.begin;
  const refuse = async () => {
    throw "You've added repositories or changed connections too often. Try again in 3 minutes (Phantom account_changes_rate_limited, HTTP 429); the command was not accepted.";
  };
  const sentence =
    "You've added repositories or changed connections too often. Try again in 3 minutes.";
  transport.begin = refuse;
  await controller.begin(["read"], null);
  assert.equal(controller.getState().status, "idle");
  assert.equal(controller.getState().busy, false);
  assert.equal(controller.getState().error, sentence);

  transport.begin = begin;
  await controller.begin(["read"], null);
  const { consentId } = controller.getState();
  assert.ok(consentId);
  assert.equal(controller.getState().error, null);
  transport.begin = refuse;
  await controller.begin(["read"], null);
  assert.equal(controller.getState().status, "pending");
  assert.equal(controller.getState().consentId, consentId);
  assert.equal(controller.getState().error, sentence);
  assert.equal(mock.calls.length, 1);
});

test("cancel waiting does not revoke access or open a delayed one-time browser URL", async () => {
  const { mock, policy } = setup();
  let finish;
  let opens = 0;
  const controller = createRepositoryConsent(
    policy,
    {
      begin: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
      status: async () => ({ status: "pending" }),
      open: async () => {
        opens++;
      },
    },
    () => {},
  );
  const pending = controller.begin(["read"], null);
  controller.cancel();
  finish(
    mock.handlers.cloud_begin_repository_connection({ permissions: ["read"] }),
  );
  await pending;
  assert.equal(controller.getState().status, "cancelled");
  assert.equal(opens, 0);
  assert.equal(mock.calls.length, 1);
});

test("unsupported services do not post, and active selection never assumes missing read/publish rights", async () => {
  const { controller, mock } = setup({ enabled: false });
  await assert.rejects(controller.begin(["read"], null));
  assert.equal(mock.calls.length, 0);
  const selected = parseConsentStatus({
    status: "active",
    credential: "must-not-escape",
    selection: {
      binding: { secret: "hidden" },
      repository: {
        id: "repo",
        url: "https://github.com/owner/repo",
        visibility: "private",
      },
    },
  });
  assert.deepEqual(selected.repository.permissions, []);
  assert.ok(!JSON.stringify(selected).includes("must-not-escape"));
  assert.ok(!JSON.stringify(selected).includes("hidden"));
  assert.throws(() =>
    parseConsentStatus({
      status: "pending",
      selection: {
        repository: { id: "repo", url: "https://github.com/owner/repo" },
      },
    }),
  );
});

test("one approval can connect several repositories; an older service names one", () => {
  const repository = (n) => ({ id: `github_${n}`, url: `https://github.com/owner/repo-${n}`, label: `owner/repo-${n}`, visibility: "public", permissions: ["read"] });
  const ids = (selection, status = "active") => parseConsentStatus({ status, selection }).repositories.map((r) => r.id);
  assert.deepEqual(ids({ repository: repository(1) }), ["github_1"]);
  assert.deepEqual(ids({ repository: repository(1), repositories: [repository(1), repository(2)] }), ["github_1", "github_2"]);
  assert.equal(parseConsentStatus({ status: "active", selection: { repositories: [repository(2)] } }).repository.id, "github_2");
  assert.deepEqual(ids(null, "pending"), []);
  for (const repositories of ["all", [repository(1), { ...repository(2), url: "https://evil.test/owner/repo" }]]) assert.throws(() => ids({ repository: repository(1), repositories }));
  assert.throws(() => ids({ repositories: [repository(1)] }, "pending"));
});

test("public URL registration is explicit native-owner read-source consent, not private or publish", async () => {
  const { mock, policy } = setup();
  const register = (url) =>
    Promise.resolve(mock.handlers.cloud_register_public_repository({ url }));
  await assert.rejects(
    registerPublicRepository(
      "https://github.com/owner/repo",
      false,
      policy,
      register,
    ),
  );
  assert.equal(mock.calls.length, 0);
  const repository = await registerPublicRepository(
    "https://github.com/owner/repo.git",
    true,
    policy,
    register,
  );
  assert.equal(repository.visibility, "public");
  assert.deepEqual(repository.permissions, ["read"]);
  assert.equal(repository.url, "https://github.com/owner/repo");
  for (const url of [
    "http://github.com/owner/repo",
    "https://user:secret@github.com/owner/repo",
    "https://github.com/owner/repo?token=secret",
    "https://github.com/owner/repo/tree/main",
    "https://github.com/owner/x/../repo",
    "https://github.com/owner/%2e%2e/repo",
    "https://github.com:443/owner/repo",
  ])
    assert.throws(() => canonicalPublicRepository(url));
  await assert.rejects(
    registerPublicRepository(
      "https://github.com/owner/repo",
      true,
      policy,
      async () => ({
        repository: {
          id: "github_42",
          url: "https://github.com/owner/repo",
          visibility: "private",
        },
      }),
    ),
  );
});

test("bootstrap binding is explicit Core-only discovery with no frontend credential fallback", () => {
  const source = readFileSync(
    new URL("../../src-tauri/src/cloud.rs", import.meta.url),
    "utf8",
  );
  const body = source.slice(
    source.indexOf("pub async fn cloud_bootstrap"),
    source.indexOf("pub async fn cloud_begin_repository_connection"),
  );
  assert.ok(body.includes("app.core.cloud_bootstrap().await.map_err(err)"));
  for (const forbidden of [
    "vault",
    "sign_in",
    "cloud_connect_key",
    "agents",
  ])
    assert.ok(!body.includes(forbidden));
  const ui = readFileSync(
    new URL("../components/CloudSettings.tsx", import.meta.url),
    "utf8",
  );
  assert.ok(ui.includes("const configured = !!config?.endpoint"));
  assert.ok(ui.includes("api.cloudBeginSignIn(create)"));
  assert.ok(!ui.includes("localStorage"));
});

test(
  "repository controls fail closed without hydrated native-owner policy",
  testDefaultRepositoryControls,
);
function testDefaultRepositoryControls() {
  const html = renderToStaticMarkup(createElement(CloudRepositoryAccess));
  assert.ok(!html.includes("Connect on GitHub"));
  assert.ok(!html.includes("Register public source"));
  assert.ok(html.includes("API keys cannot expand repository access"));
  const source = readFileSync(
    new URL("../components/CloudRepositoryAccess.tsx", import.meta.url),
    "utf8",
  );
  const connect = readFileSync(new URL("../components/ConnectRepository.tsx", import.meta.url), "utf8");
  assert.ok(connect.includes("if (!policy.connections) return null;"));
  assert.ok(source.includes("{policy.publicRegistration &&"));
}

test("new API hooks forward exact commands without bootstrap side effects", async () => {
  const original = globalThis.window;
  const calls = [];
  globalThis.window = {
    __TAURI_INTERNALS__: {
      invoke: async (command, args) => {
        calls.push({ command, args });
        return command === "cloud_bootstrap"
          ? { endpoint: "https://deployment.invalid" }
          : {};
      },
    },
  };
  try {
    const config = await api.cloudBootstrap();
    assert.equal(config.endpoint, "https://deployment.invalid");
    await api.cloudBeginRepositoryConnection(["read"], 86400);
    await api.cloudRepositoryConnection("11111111-1111-4111-8111-111111111111");
    await api.cloudRegisterPublicRepository(
      "https://github.com/owner/repository",
    );
    assert.deepEqual(
      calls.map((call) => call.command),
      [
        "cloud_bootstrap",
        "cloud_begin_repository_connection",
        "cloud_repository_connection",
        "cloud_register_public_repository",
      ],
    );
    assert.deepEqual(calls[1].args, {
      permissions: ["read"],
      ttlSeconds: 86400,
    });
    assert.deepEqual(calls[2].args, {
      consentId: "11111111-1111-4111-8111-111111111111",
    });
    assert.deepEqual(calls[3].args, {
      url: "https://github.com/owner/repository",
    });
  } finally {
    globalThis.window = original;
  }
});

test("browser opener failures never leak or retain one-time tickets and do not repost", async () => {
  const { mock, policy } = setup();
  const states = [];
  let opened = "";
  const controller = createRepositoryConsent(
    policy,
    {
      begin: async (permissions, ttlSeconds) =>
        mock.handlers.cloud_begin_repository_connection({
          permissions,
          ttlSeconds,
        }),
      status: async (consentId) =>
        mock.handlers.cloud_repository_connection({ consentId }),
      open: async (url) => {
        opened = url;
        throw Error("sensitive browser failure " + url);
      },
    },
    (state) => states.push(state),
  );
  await controller.begin(["read"], null);
  assert.equal(controller.getState().status, "pending");
  assert.ok(controller.getState().consentId);
  assert.ok(!JSON.stringify(states).includes(opened));
  assert.ok(
    !JSON.stringify(states).includes(
      new URL(opened).searchParams.get("ticket"),
    ),
  );
  await controller.refresh();
  assert.deepEqual(
    mock.calls.map((call) => call.operation),
    ["begin", "status"],
  );
});
