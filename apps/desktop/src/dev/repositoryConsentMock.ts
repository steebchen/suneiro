import type { CloudRepositoryPermission } from "../lib/api";
import { canonicalPublicRepository } from "../lib/repositoryConsent";

type Options = {
  enabled?: boolean;
  publish?: boolean;
  status?: "pending" | "active" | "revoked";
  loseAcknowledgement?: boolean;
};
export function createRepositoryConsentMock(options: Options = {}) {
  const origin = "https://identity.preview.invalid";
  const records = new Map<
    string,
    {
      status: "pending" | "active" | "revoked";
      permissions: CloudRepositoryPermission[];
      ticketExpiresAt: number;
      requestedGrantTtlSeconds: number | null;
    }
  >();
  const calls: {
    operation: "begin" | "status" | "register";
    permissions?: CloudRepositoryPermission[];
    ttlSeconds?: number | null;
    consentId?: string;
    url?: string;
  }[] = [];
  const publicRepos = new Map<
    string,
    { id: string; url: string; label: string; visibility: "public" }
  >();
  let nativeOwner = false,
    latestId: string | null = null,
    unconfirmed = false;
  const capabilities = () => ({
    features: {
      repositoryConnections: options.enabled === true,
      privateRepositories: options.enabled === true,
      publicRepositories: options.enabled === true,
      gitPublish: options.enabled === true && options.publish === true,
    },
    repositoryAccess: {
      publicRegistration: options.enabled === true,
      connect: {
        available: options.enabled === true,
        origin: options.enabled ? origin : null,
      },
    },
    auth: {
      nativeOwner,
      capabilities: [
        "workspace:write",
        ...(nativeOwner
          ? ["repositories:write", ...(options.publish ? ["git:publish"] : [])]
          : []),
      ],
    },
  });
  const requireNative = () => {
    if (!options.enabled || !nativeOwner)
      throw new Error(
        "Repository onboarding requires supported native-owner consent.",
      );
  };
  const pending = () => {
    if (unconfirmed) return { status: "unconfirmed" };
    const record = latestId ? records.get(latestId) : undefined;
    return record ? { consentId: latestId, ...record } : null;
  };
  const handlers = {
    cloud_begin_repository_connection: (args: {
      permissions: CloudRepositoryPermission[];
      ttlSeconds?: number | null;
    }) => {
      requireNative();
      const permissions = args.permissions;
      if (
        permissions.length < 1 ||
        permissions.length > 2 ||
        !permissions.includes("read") ||
        new Set(permissions).size !== permissions.length ||
        permissions.some(
          (permission) => permission !== "read" && permission !== "publish",
        ) ||
        (permissions.includes("publish") && !options.publish)
      )
        throw new Error("Unsupported explicit repository permissions.");
      const ttl = args.ttlSeconds ?? null;
      if (
        ttl !== null &&
        (!Number.isSafeInteger(ttl) || ttl < 60 || ttl > 2592000)
      )
        throw new Error("Invalid repository grant lifetime.");
      calls.push({
        operation: "begin",
        permissions: [...permissions],
        ttlSeconds: ttl,
      });
      const id = crypto.randomUUID(),
        expiry = Date.now() + 300000;
      latestId = id;
      records.set(id, {
        status: options.status ?? "pending",
        permissions: [...permissions],
        ticketExpiresAt: expiry,
        requestedGrantTtlSeconds: ttl,
      });
      if (options.loseAcknowledgement) {
        unconfirmed = true;
        throw new Error("Mock acknowledgement lost; do not replay.");
      }
      unconfirmed = false;
      const ticket = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .replace(/=+$/, "");
      return {
        consentId: id,
        consentUrl:
          origin + "/repository-broker/consent/" + id + "?ticket=" + ticket,
        expiresAt: expiry,
        ticketExpiresAt: expiry,
        permissions: [...permissions],
        requestedGrantTtlSeconds: ttl,
      };
    },
    cloud_repository_connection: (args: { consentId: string }) => {
      requireNative();
      calls.push({ operation: "status", consentId: args.consentId });
      const record = records.get(args.consentId);
      if (!record) throw new Error("Unknown mock consent.");
      return {
        status: record.status,
        ...(record.status === "active"
          ? {
              selection: {
                repository: {
                  id: "github_42",
                  url: "https://github.com/preview/selected",
                  label: "preview/selected",
                  visibility: "private",
                  permissions: [...record.permissions],
                },
              },
            }
          : {}),
      };
    },
    cloud_register_public_repository: (args: { url: string }) => {
      requireNative();
      const url = canonicalPublicRepository(args.url);
      calls.push({ operation: "register", url });
      let repository = publicRepos.get(url);
      if (!repository) {
        repository = {
          id: "github_" + (publicRepos.size + 100),
          url,
          label: new URL(url).pathname.slice(1),
          visibility: "public",
        };
        publicRepos.set(url, repository);
      }
      return { repository: { ...repository } };
    },
    cloud_repository_access: (_args: { repoId: string }) => ({
      provider: "github",
      available: options.enabled === true && nativeOwner,
      status:
        options.enabled && nativeOwner
          ? "authorizationRequired"
          : "unavailable",
      reason:
        options.enabled && nativeOwner
          ? "Suneiro Cloud needs access to this repository on GitHub."
          : "Private repositories can't be connected on this service yet.",
      connectUrl: null,
      repositoryUrl: "https://github.com/preview/selected",
      pendingConnection: pending(),
    }),
  };
  return {
    handlers,
    capabilities,
    calls,
    pending,
    setNativeOwner: (value: boolean) => {
      nativeOwner = value;
    },
    setStatus: (id: string, status: "pending" | "active" | "revoked") => {
      const record = records.get(id);
      if (record) record.status = status;
    },
  };
}
