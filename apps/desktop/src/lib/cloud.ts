import type { Workspace, Catalog, CoreEvent } from "./api";

export function isCloudWorkspace(
  workspace: Pick<Workspace, "path"> | null | undefined,
): boolean {
  return workspace?.path.startsWith("phantom://") ?? false;
}

export function cloudCatalogs(value: unknown): Record<string, Catalog> {
  if (
    !value ||
    typeof value !== "object" ||
    !("agents" in value) ||
    !Array.isArray(value.agents)
  )
    return {};
  const catalogs: Record<string, Catalog> = {};
  for (const agent of value.agents) {
    if (
      !agent ||
      typeof agent !== "object" ||
      agent.available !== true ||
      !["claude", "codex", "opencode"].includes(agent.family) ||
      !Array.isArray(agent.models)
    )
      continue;
    catalogs[agent.family] = {
      models: agent.models
        .filter(
          (model: unknown): model is string =>
            typeof model === "string" && !!model.trim(),
        )
        .map((model: string) => ({ value: model, name: model })),
      efforts: [],
      hasFast: false,
      updatedAt: Date.now(),
    };
  }
  return catalogs;
}

export function mergeCloudHistory(
  history: CoreEvent[],
  live: CoreEvent[],
): CoreEvent[] {
  if (![...history, ...live].some((event) => event.cloudSeq !== undefined)) {
    let overlap = Math.min(history.length, live.length);
    for (; overlap > 0; overlap--) {
      if (
        history
          .slice(-overlap)
          .every(
            (event, index) =>
              JSON.stringify(event) === JSON.stringify(live[index]),
          )
      )
        break;
    }
    return [...history, ...live.slice(overlap)];
  }
  const seen = new Set(
    history.flatMap((event) =>
      event.cloudSeq === undefined ? [] : [event.cloudSeq],
    ),
  );
  const highwater = history.reduce(
    (max, event) => Math.max(max, event.cloudSeq ?? -1),
    -1,
  );
  const tail = live.filter((event) => {
    const seq = event.cloudSeq;
    if (seq === undefined) return false;
    if (seq <= highwater || seen.has(seq)) return false;
    seen.add(seq);
    return true;
  });
  return [...history, ...tail];
}

export function cloudFeatures(value: unknown): Record<string, boolean> {
  if (
    !value ||
    typeof value !== "object" ||
    !("features" in value) ||
    !value.features ||
    typeof value.features !== "object"
  )
    return {};
  return Object.fromEntries(
    Object.entries(value.features).filter(
      (entry): entry is [string, boolean] => typeof entry[1] === "boolean",
    ),
  );
}
export const CLOUD_IMAGE_REASON =
  "Images are not supported by this cloud task.";

export function isSafeCloudBrowserUrl(value: string): boolean {
  try {
    if (/[\u0000-\u001f]/.test(value)) return false;
    const url = new URL(value);
    return (
      !url.username &&
      !url.password &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" &&
          ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
    );
  } catch {
    return false;
  }
}

export function cloudScopes(value: unknown): string[] {
  if (
    !value ||
    typeof value !== "object" ||
    !("auth" in value) ||
    !value.auth ||
    typeof value.auth !== "object" ||
    !("capabilities" in value.auth) ||
    !Array.isArray(value.auth.capabilities)
  )
    return [];
  return value.auth.capabilities.filter(
    (scope): scope is string => typeof scope === "string",
  );
}

export async function readCloudResource<T>(read: () => Promise<T>): Promise<{ available: true; data: T } | { available: false }> {
  try { return { available: true, data: await read() }; }
  catch { return { available: false }; }
}
