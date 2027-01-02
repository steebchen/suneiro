import type { CloudRepositoryPermission } from "./api";
import { isSafeCloudBrowserUrl } from "./cloud";
import { errorCode } from "./cloudError";
import { accountChangesLimit } from "./plans";

/**
 * Longest browser ticket the service requests (30 minutes, enough to install the
 * GitHub App first) plus one minute of clock slack. Same bound as the core's `consent.rs`.
 */
export const MAX_TICKET_WINDOW_MS = 1_800_000 + 60_000;

export type RepositoryPolicy = {
  nativeOwner: boolean;
  /** Tasks can work in private repositories. That the service connects repositories doesn't say so. */
  privateAvailable: boolean;
  connections: boolean;
  publicRegistration: boolean;
  publish: boolean;
  brokerOrigin: string | null;
};
export type RepositorySelection = {
  id: string;
  url: string;
  label: string;
  visibility: "public" | "private" | null;
  permissions: CloudRepositoryPermission[];
};
export type ConsentState = {
  status:
    | "idle"
    | "pending"
    | "unconfirmed"
    | "active"
    | "revoked"
    | "cancelled";
  busy: boolean;
  consentId: string | null;
  ticketExpiresAt: number | null;
  requestedGrantTtlSeconds: number | null;
  permissions: CloudRepositoryPermission[];
  repository: RepositorySelection | null;
  /** All that this one approval connected, `repository` among them. */
  repositories: RepositorySelection[];
  /** The address is there, but no tab has it: the person opens it with a click. `again`: that click got no tab either. */
  unopened?: "once" | "again" | false;
  /** Why it isn't connected, by the cloud's code. */
  reason?: string;
  error: string | null;
};
export const noRepositoryPolicy: RepositoryPolicy = {
  nativeOwner: false,
  privateAvailable: false,
  connections: false,
  publicRegistration: false,
  publish: false,
  brokerOrigin: null,
};
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const initial = (): ConsentState => ({
  status: "idle",
  busy: false,
  consentId: null,
  ticketExpiresAt: null,
  requestedGrantTtlSeconds: null,
  permissions: [],
  repository: null,
  repositories: [],
  error: null,
});

export function repositoryPolicy(value: unknown): RepositoryPolicy {
  const caps = object(value),
    auth = object(caps.auth),
    features = object(caps.features),
    access = object(caps.repositoryAccess),
    connect = object(access.connect);
  const owner = auth.nativeOwner === true;
  const scopes = Array.isArray(auth.capabilities) ? auth.capabilities : [];
  let origin: string | null = null;
  if (
    typeof connect.origin === "string" &&
    isSafeCloudBrowserUrl(connect.origin)
  ) {
    const url = new URL(connect.origin);
    if (url.pathname === "/" && !url.search && !url.hash) origin = url.origin;
  }
  const write = owner && scopes.includes("repositories:write");
  const connections =
    write &&
    features.repositoryConnections === true &&
    connect.available === true &&
    origin !== null;
  return {
    nativeOwner: owner,
    privateAvailable:
      connect.available === true && features.privateRepositories === true,
    connections,
    publicRegistration:
      write &&
      features.publicRepositories === true &&
      access.publicRegistration === true,
    publish:
      connections &&
      features.gitPublish === true &&
      scopes.includes("git:publish"),
    brokerOrigin: origin,
  };
}

export function canonicalPublicRepository(value: string): string {
  const match = new RegExp(
    "^https://github[.]com/([a-z0-9_.-]+)/([a-z0-9_.-]+)/?$",
    "i",
  ).exec(value);
  if (
    !match ||
    value !== value.trim() ||
    [...value].some((character) => character.charCodeAt(0) <= 32) ||
    match[1] === "." ||
    match[1] === ".."
  )
    throw new Error("Enter a canonical public HTTPS GitHub repository URL.");
  const repo = match[2].replace(/[.]git$/, "");
  if (!repo || repo === "." || repo === "..")
    throw new Error("Enter a canonical public HTTPS GitHub repository URL.");
  return "https://github.com/" + match[1] + "/" + repo;
}

function permissions(value: unknown): CloudRepositoryPermission[] {
  if (
    !Array.isArray(value) ||
    (value.length !== 1 && value.length !== 2) ||
    !value.includes("read") ||
    value.some((entry) => entry !== "read" && entry !== "publish") ||
    new Set(value).size !== value.length
  )
    throw new Error(
      "Choose explicit read access, with publish access only if separately requested.",
    );
  return value.includes("publish") ? ["read", "publish"] : ["read"];
}
function grantTtl(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 60 ||
    value > 2592000
  )
    throw new Error(
      "Choose a repository access lifetime between one minute and 30 days.",
    );
  return value;
}
function samePermissions(
  a: CloudRepositoryPermission[],
  b: CloudRepositoryPermission[],
) {
  return a.length === b.length && a.every((entry, index) => entry === b[index]);
}

export function parseConsentStart(
  value: unknown,
  policy: RepositoryPolicy,
  requested: CloudRepositoryPermission[],
  ttl: number | null,
  now = Date.now(),
): { metadata: Omit<ConsentState, "busy" | "error">; browserUrl: string } {
  const result = object(value),
    selected = permissions(result.permissions);
  if (
    !policy.connections ||
    !policy.brokerOrigin ||
    !samePermissions(selected, permissions(requested)) ||
    (selected.includes("publish") && !policy.publish) ||
    grantTtl(result.requestedGrantTtlSeconds) !== grantTtl(ttl) ||
    typeof result.consentId !== "string" ||
    !uuid.test(result.consentId) ||
    typeof result.consentUrl !== "string"
  )
    throw new Error("Repository consent response could not be verified.");
  const expires = result.ticketExpiresAt;
  if (
    typeof expires !== "number" ||
    !Number.isSafeInteger(expires) ||
    expires <= now ||
    expires > now + MAX_TICKET_WINDOW_MS ||
    result.expiresAt !== expires
  )
    throw new Error(
      "Repository browser ticket has an invalid or expired short lifetime.",
    );
  const url = new URL(result.consentUrl);
  const entries = [...url.searchParams.entries()];
  const ticket = entries[0]?.[1] ?? "";
  if (
    !isSafeCloudBrowserUrl(result.consentUrl) ||
    url.origin !== policy.brokerOrigin ||
    url.pathname !== "/repository-broker/consent/" + result.consentId ||
    url.hash ||
    entries.length !== 1 ||
    entries[0][0] !== "ticket" ||
    !/^[a-z0-9_-]{43}$/i.test(ticket)
  )
    throw new Error(
      "Repository browser ticket is not bound to the trusted consent origin.",
    );
  const decoded = atob(ticket.replaceAll("-", "+").replaceAll("_", "/") + "=");
  if (
    decoded.length !== 32 ||
    btoa(decoded)
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replace(/=+$/, "") !== ticket
  )
    throw new Error("Invalid repository browser ticket.");
  return {
    browserUrl: result.consentUrl,
    metadata: {
      status: "pending",
      consentId: result.consentId,
      ticketExpiresAt: expires,
      requestedGrantTtlSeconds: grantTtl(ttl),
      permissions: selected,
      repository: null,
      repositories: [],
    },
  };
}

function repositorySelection(value: unknown): RepositorySelection {
  const entry = object(value);
  if (
    typeof entry.id !== "string" ||
    !entry.id ||
    entry.id.length > 100 ||
    /[\u0000-\u001f]/.test(entry.id) ||
    typeof entry.url !== "string"
  )
    throw new Error("Repository selection could not be verified.");
  if (
    entry.visibility !== undefined &&
    entry.visibility !== null &&
    entry.visibility !== "public" &&
    entry.visibility !== "private"
  )
    throw new Error("Repository selection visibility could not be verified.");
  return {
    id: entry.id,
    url: canonicalPublicRepository(entry.url),
    label:
      typeof entry.label === "string" && entry.label.length <= 300
        ? entry.label
        : entry.id,
    visibility:
      entry.visibility === "public" || entry.visibility === "private"
        ? entry.visibility
        : null,
    permissions:
      Array.isArray(entry.permissions) && entry.permissions.length
        ? permissions(entry.permissions)
        : [],
  };
}

/** `selection.repositories` is only there where the cloud connects several at once; `selection.repository` always was. */
export function parseConsentStatus(value: unknown): {
  status: "pending" | "active" | "revoked";
  repository: RepositorySelection | null;
  repositories: RepositorySelection[];
  reason?: string;
} {
  const result = object(value);
  if (
    result.status !== "pending" &&
    result.status !== "active" &&
    result.status !== "revoked"
  )
    throw new Error("Repository consent status could not be verified.");
  const selection = object(result.selection);
  const several = selection.repositories ?? [];
  if (!Array.isArray(several))
    throw new Error("Repository selection could not be verified.");
  const found = new Map<string, RepositorySelection>();
  for (const entry of [selection.repository, ...several]) {
    if (!Object.keys(object(entry)).length) continue;
    const repository = repositorySelection(entry);
    if (!found.has(repository.id)) found.set(repository.id, repository);
  }
  const repositories = [...found.values()];
  if (repositories.length && result.status !== "active")
    throw new Error("Repository selection could not be verified.");
  return {
    status: result.status,
    repository: repositories[0] ?? null,
    repositories,
    ...(!repositories.length && typeof result.reason === "string"
      ? { reason: result.reason }
      : {}),
  };
}

/** Why the service didn't begin, in words; null when that isn't sure. */
export function connectRefusal(e: unknown): string | null {
  switch (errorCode(e)) {
    case "repository_identity_required":
      return "Confirm your email address first.";
    case "repository_broker_unavailable":
      return "Connecting repositories is switched off right now. Try again later.";
    case "repository_connect_rate_limited":
      return "Too many tries. Wait an hour, then try again.";
    default:
      return accountChangesLimit(e);
  }
}

/** What the account may connect, or where, is no longer what the address was asked for with: it is dropped. */
export class ConnectionChanged extends Error {}
const CHANGED =
  "What you can connect has changed, so GitHub was not opened. Try again.";

type ConsentTransport = {
  begin: (
    permissions: CloudRepositoryPermission[],
    ttlSeconds: number | null,
  ) => Promise<unknown>;
  status: (consentId: string) => Promise<unknown>;
  /** false: no tab could be opened, and the address waits for a click. */
  open: (url: string) => Promise<boolean | void>;
};
export function createRepositoryConsent(
  policy: RepositoryPolicy,
  transport: ConsentTransport,
  changed: (state: ConsentState) => void,
  now: () => number = Date.now,
) {
  let state = initial(),
    generation = 0,
    starting = false;
  const update = (next: ConsentState) => {
    state = next;
    changed(next);
  };
  const stop = () => {
    generation++;
    starting = false;
    state = { ...state, busy: false };
  };
  const changedMeanwhile = () => {
    stop();
    update({ ...initial(), status: "cancelled", error: CHANGED });
  };
  async function begin(
    requested: CloudRepositoryPermission[],
    ttl: number | null,
  ) {
    // A look at the consent before doesn't hold this up: its answer is no longer wanted.
    if (starting) return;
    const selected = permissions(requested),
      lifetime = grantTtl(ttl);
    if (
      !policy.connections ||
      (selected.includes("publish") && !policy.publish)
    )
      throw new Error(
        "This service does not authorize the requested repository connection.",
      );
    const current = ++generation;
    const before = state;
    starting = true;
    update({
      ...initial(),
      status: "pending",
      busy: true,
      permissions: selected,
      requestedGrantTtlSeconds: lifetime,
    });
    let acknowledged = false;
    try {
      const response = await transport.begin(selected, lifetime);
      if (current !== generation) return;
      const verified = parseConsentStart(
        response,
        policy,
        selected,
        lifetime,
        now(),
      );
      acknowledged = true;
      update({ ...verified.metadata, busy: true, error: null });
      const opened = await transport.open(verified.browserUrl);
      if (current === generation)
        update({ ...state, busy: false, unopened: opened === false && "once" });
    } catch (e) {
      if (current !== generation) return;
      if (e instanceof ConnectionChanged) return changedMeanwhile();
      const limit = acknowledged ? null : connectRefusal(e);
      if (limit) {
        // Refused before anything began, so an earlier consent is still the one to check.
        update({ ...before, busy: false, error: limit });
        return;
      }
      update({
        ...state,
        status: acknowledged ? "pending" : "unconfirmed",
        busy: false,
        error: acknowledged
          ? "The browser could not be opened. Start again."
          : "Suneiro Cloud didn't answer, so nothing was opened. Try again.",
      });
    } finally {
      if (current === generation) starting = false;
    }
  }
  /** What the cloud says of this consent; null when it said nothing, or another one has taken its place. */
  async function refresh(): Promise<ReturnType<typeof parseConsentStatus> | null> {
    if (!state.consentId || state.busy || !policy.connections) return null;
    const current = ++generation,
      id = state.consentId;
    update({ ...state, busy: true, error: null });
    try {
      const result = parseConsentStatus(await transport.status(id));
      if (current !== generation) return null;
      update({ ...state, ...result, busy: false, error: null });
      return result;
    } catch {
      if (current === generation)
        update({
          ...state,
          busy: false,
          error:
            "Suneiro Cloud didn't say yet whether the repository is connected.",
        });
      return null;
    }
  }
  function restore(value: unknown) {
    const record = object(value);
    if (state.status !== "idle" || !policy.connections) return;
    if (record.status === "unconfirmed") {
      update({
        ...initial(),
        status: "unconfirmed",
        error:
          "Suneiro Cloud didn't answer, so nothing was opened. Try again.",
      });
      return;
    }
    if (
      typeof record.consentId !== "string" ||
      !uuid.test(record.consentId) ||
      !["pending", "active", "revoked"].includes(String(record.status))
    )
      return;
    try {
      update({
        ...initial(),
        status: record.status as "pending" | "active" | "revoked",
        consentId: record.consentId,
        permissions: permissions(record.permissions),
        requestedGrantTtlSeconds: grantTtl(record.requestedGrantTtlSeconds),
        ticketExpiresAt:
          typeof record.ticketExpiresAt === "number"
            ? record.ticketExpiresAt
            : null,
      });
    } catch {
      /* Invalid saved metadata is not a consent. */
    }
  }
  return {
    begin,
    refresh,
    restore,
    stop,
    getState: () => state,
    /** The person's click on the address that had no tab: whether it got one. */
    opened: (done: boolean) =>
      update({ ...state, unopened: !done && "again", error: null }),
    changedMeanwhile,
    /** Nobody can be done with this link any more. `unknown`: the cloud couldn't be asked how it ended. */
    expire: (unknown = false) => {
      stop();
      update({
        ...state,
        status: unknown ? "unconfirmed" : "revoked",
        busy: false,
        error: unknown
          ? "Suneiro Cloud didn't say whether the repository is connected. Look at your repository list before you start again."
          : null,
      });
    },
    cancel: () => {
      stop();
      update({ ...state, status: "cancelled", busy: false, error: null });
    },
  };
}

export async function registerPublicRepository(
  rawUrl: string,
  confirmed: boolean,
  policy: RepositoryPolicy,
  register: (url: string) => Promise<unknown>,
): Promise<RepositorySelection> {
  if (!policy.publicRegistration || !confirmed)
    throw new Error(
      "Explicit native-owner public repository consent is required.",
    );
  const url = canonicalPublicRepository(rawUrl);
  const result = object(await register(url)),
    repository = object(result.repository);
  if (
    typeof repository.id !== "string" ||
    !/^github_[0-9]+$/.test(repository.id) ||
    repository.visibility !== "public" ||
    typeof repository.url !== "string" ||
    canonicalPublicRepository(repository.url).toLowerCase() !==
      url.toLowerCase()
  )
    throw new Error(
      "The service did not confirm this public repository identity.",
    );
  return {
    id: repository.id,
    url: canonicalPublicRepository(repository.url),
    label:
      typeof repository.label === "string" && repository.label.length <= 300
        ? repository.label
        : url,
    visibility: "public",
    permissions: ["read"],
  };
}
