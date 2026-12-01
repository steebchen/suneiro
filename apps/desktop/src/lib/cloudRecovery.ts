export type RecoveryNativeConfirmation = RecoveryResourceIdentity &
  Readonly<{
    previewId: string;
    request: RecoveryRequest;
  }>;
export type RecoveryIdentity = Readonly<{
  workspaceId: string;
  sessionId: string;
  endpoint: string;
  subject: string | null;
}>;
export type RecoveryBackup = Readonly<{
  version: 1;
  generation: string;
  capturedSeq: number;
  publishedSeq: number;
  revision: string;
  contentHash: string;
  createdAt: string;
}>;
export type RecoveryResourceIdentity = Readonly<{
  taskId: string;
  conversationId: string;
  sourceRevision: string;
  executionExpiresAt: number | null;
}>;
export type RecoveryPreview = RecoveryResourceIdentity &
  Readonly<{
    previewId: string;
    lastSeq: number;
    backups: readonly RecoveryBackup[];
    available: boolean;
    reason: string | null;
  }>;
export type RecoverySnapshot = Readonly<{
  identity: RecoveryIdentity;
  preview: RecoveryPreview;
}>;
export type RecoveryRequest = Readonly<{
  generation: string;
  expectedLastSeq: number;
  expectedRevision: string;
  expectedContentHash: string;
}>;
export type RecoveryConfirmation = Readonly<{
  identity: RecoveryIdentity;
  resources: RecoveryResourceIdentity;
  request: RecoveryRequest;
  nativeRequest: RecoveryNativeConfirmation;
}>;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const revision = /^[a-f0-9]{40}$/;
const contentHash = /^[a-f0-9]{64}$/;
const sequence = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function recoveryIdentityMatches(
  a: RecoveryIdentity,
  b: RecoveryIdentity,
): boolean {
  return (
    a.workspaceId === b.workspaceId &&
    a.sessionId === b.sessionId &&
    a.endpoint === b.endpoint &&
    a.subject === b.subject
  );
}

export function parseRecoveryPreview(
  value: unknown,
  identity: RecoveryIdentity,
): RecoverySnapshot {
  const result = record(value);
  const resources = resourceIdentity(result);
  if (
    typeof result.previewId !== "string" ||
    !uuid.test(result.previewId) ||
    typeof result.available !== "boolean" ||
    !sequence(result.lastSeq) ||
    !Array.isArray(result.backups) ||
    result.backups.length > 1000
  )
    throw new Error("Resource recovery preview could not be verified.");
  const generations = new Set<string>();
  const backups = result.backups.map((value): RecoveryBackup => {
    const backup = record(value);
    if (
      backup.version !== 1 ||
      typeof backup.generation !== "string" ||
      !uuid.test(backup.generation) ||
      generations.has(backup.generation) ||
      !sequence(backup.capturedSeq) ||
      !sequence(backup.publishedSeq) ||
      backup.publishedSeq === 0 ||
      backup.capturedSeq > backup.publishedSeq ||
      backup.publishedSeq > (result.lastSeq as number) ||
      typeof backup.revision !== "string" ||
      !revision.test(backup.revision) ||
      typeof backup.contentHash !== "string" ||
      !contentHash.test(backup.contentHash) ||
      typeof backup.createdAt !== "string" ||
      !Number.isFinite(Date.parse(backup.createdAt))
    )
      throw new Error("A published resource snapshot could not be verified.");
    generations.add(backup.generation);
    return Object.freeze({
      version: 1,
      generation: backup.generation,
      capturedSeq: backup.capturedSeq,
      publishedSeq: backup.publishedSeq,
      revision: backup.revision,
      contentHash: backup.contentHash,
      createdAt: backup.createdAt,
    });
  });
  if (result.available && (result.lastSeq === 0 || backups.length === 0))
    throw new Error(
      "No published resource snapshot is ready for explicit recovery.",
    );
  return Object.freeze({
    identity: Object.freeze({ ...identity }),
    preview: Object.freeze({
      ...resources,
      previewId: result.previewId as string,
      lastSeq: result.lastSeq,
      backups: Object.freeze(backups),
      available: result.available,
      reason:
        typeof result.reason === "string" && result.reason.length <= 500
          ? result.reason
          : null,
    }),
  });
}

export function confirmRecoverySnapshot(
  snapshot: RecoverySnapshot,
  generation: string,
  confirmed: boolean,
): RecoveryConfirmation {
  const backup = snapshot.preview.backups.find(
    (entry) => entry.generation === generation,
  );
  if (
    !confirmed ||
    !snapshot.preview.available ||
    !backup ||
    snapshot.preview.lastSeq <= 0
  ) {
    throw new Error(
      "Preview and explicitly confirm a published resource snapshot first.",
    );
  }
  const resources = Object.freeze({
    taskId: snapshot.preview.taskId,
    conversationId: snapshot.preview.conversationId,
    sourceRevision: snapshot.preview.sourceRevision,
    executionExpiresAt: snapshot.preview.executionExpiresAt,
  });
  const request = Object.freeze({
    generation: backup.generation,
    expectedLastSeq: snapshot.preview.lastSeq,
    expectedRevision: backup.revision,
    expectedContentHash: backup.contentHash,
  });
  return Object.freeze({
    identity: snapshot.identity,
    resources,
    request,
    nativeRequest: Object.freeze({
      previewId: snapshot.preview.previewId,
      ...resources,
      request,
    }),
  });
}

export type RecoveryPhase =
  | "idle"
  | "unconfirmed"
  | "stopping"
  | "reserved"
  | "restored"
  | "uncertain";
export type RecoveryMetadata = RecoveryResourceIdentity &
  Readonly<{
    operationId: string | null;
    generation: string | null;
    expectedLastSeq: number | null;
    status: RecoveryPhase;
    attemptId: string | null;
    epoch: number | null;
    requiresExplicitSend: boolean;
    reason: string | null;
  }>;
export type RecoveryQueueState = {
  cloudRecovery?: RecoveryMetadata | null;
  cloudRecoveryHold?: boolean;
  cloudRecoveryPending?: "requesting" | "unconfirmed" | null;
  cloudRecoveryAcknowledgedOperation?: string | null;
};
const opaque = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 200 &&
  !/[\u0000-\u001f]/.test(value);

function resourceIdentity(
  value: Record<string, unknown>,
): RecoveryResourceIdentity {
  if (
    !opaque(value.taskId) ||
    !opaque(value.conversationId) ||
    typeof value.sourceRevision !== "string" ||
    !revision.test(value.sourceRevision) ||
    (value.executionExpiresAt !== null && !sequence(value.executionExpiresAt))
  )
    throw new Error("Resource recovery identity could not be verified.");
  return {
    taskId: value.taskId,
    conversationId: value.conversationId,
    sourceRevision: value.sourceRevision,
    executionExpiresAt: value.executionExpiresAt as number | null,
  };
}

export function recoveryResourcesMatch(
  a: RecoveryResourceIdentity,
  b: RecoveryResourceIdentity,
): boolean {
  return (
    a.taskId === b.taskId &&
    a.conversationId === b.conversationId &&
    a.sourceRevision === b.sourceRevision &&
    a.executionExpiresAt === b.executionExpiresAt
  );
}

export function parseRecoveryMetadata(value: unknown): RecoveryMetadata {
  const data = record(value),
    identity = resourceIdentity(data);
  if (
    ![
      "idle",
      "unconfirmed",
      "stopping",
      "reserved",
      "restored",
      "uncertain",
    ].includes(String(data.status)) ||
    typeof data.requiresExplicitSend !== "boolean" ||
    (data.operationId !== null &&
      (typeof data.operationId !== "string" || !uuid.test(data.operationId))) ||
    (data.generation !== null &&
      (typeof data.generation !== "string" || !uuid.test(data.generation))) ||
    (data.expectedLastSeq !== null && !sequence(data.expectedLastSeq)) ||
    (data.attemptId !== null && !opaque(data.attemptId)) ||
    (data.epoch !== null && !sequence(data.epoch))
  )
    throw new Error("Resource recovery status could not be verified.");
  if (data.requiresExplicitSend && data.operationId === null)
    throw new Error("Resource recovery hold has no operation identity.");
  if (
    (data.operationId !== null &&
      !data.requiresExplicitSend &&
      data.status !== "restored" &&
      data.status !== "idle") ||
    (data.status !== "idle" && data.operationId === null)
  )
    throw new Error("Resource recovery operation metadata is incomplete.");
  return Object.freeze({
    ...identity,
    operationId: data.operationId as string | null,
    generation: data.generation as string | null,
    expectedLastSeq: data.expectedLastSeq as number | null,
    status: data.status as RecoveryPhase,
    attemptId: data.attemptId as string | null,
    epoch: data.epoch as number | null,
    requiresExplicitSend: data.requiresExplicitSend,
    reason:
      typeof data.reason === "string" && data.reason.length <= 500
        ? data.reason
        : null,
  });
}

export function recoveryBlocksSend(view: RecoveryQueueState): boolean {
  return (
    !!view.cloudRecoveryPending ||
    (!!view.cloudRecovery &&
      ["unconfirmed", "stopping", "reserved", "uncertain"].includes(
        view.cloudRecovery.status,
      ))
  );
}

export function recoveryPausesQueue(view: RecoveryQueueState): boolean {
  return view.cloudRecoveryHold === true || recoveryBlocksSend(view);
}

export function foldRecoveryMetadata(
  view: RecoveryQueueState,
  incoming: RecoveryMetadata,
): RecoveryQueueState {
  const previous = view.cloudRecovery;
  if (previous && !recoveryResourcesMatch(previous, incoming))
    throw new Error(
      "Recovery task identity changed; no local state was replaced.",
    );
  const terminal =
    previous && ["restored", "uncertain"].includes(previous.status);
  const state =
    previous?.operationId === incoming.operationId &&
    terminal &&
    ["unconfirmed", "stopping", "reserved"].includes(incoming.status)
      ? previous
      : incoming;
  // A native acknowledgement may come from another window, not this view's explicit send.
  return {
    cloudRecovery: state,
    cloudRecoveryHold:
      view.cloudRecoveryHold === true ||
      (state.operationId !== null &&
        state.operationId !== view.cloudRecoveryAcknowledgedOperation),
    cloudRecoveryPending: view.cloudRecoveryPending ?? null,
    cloudRecoveryAcknowledgedOperation:
      view.cloudRecoveryAcknowledgedOperation ?? null,
  };
}

export function acknowledgeRecoverySend(
  view: RecoveryQueueState,
): RecoveryQueueState {
  if (recoveryBlocksSend(view))
    throw new Error(
      "Resource recovery is not confirmed ready. Check recovery status before sending.",
    );
  return {
    cloudRecoveryHold: false,
    cloudRecoveryAcknowledgedOperation: view.cloudRecovery?.operationId ?? null,
  };
}

export function recoveryCanPreview(view: RecoveryQueueState): boolean {
  return (
    !recoveryBlocksSend(view) &&
    (!view.cloudRecoveryHold || view.cloudRecovery?.status === "idle")
  );
}
