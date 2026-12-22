import type {
  RecoveryMetadata,
  RecoveryPhase,
  RecoveryPreview,
  RecoveryRequest,
  RecoveryNativeConfirmation,
  RecoveryResourceIdentity,
} from "../lib/cloudRecovery";
import { recoveryResourcesMatch } from "../lib/cloudRecovery";

type Options = {
  enabled?: boolean;
  uncertain?: boolean;
  loseAcknowledgement?: boolean;
  unavailable?: boolean;
  stalePreview?: boolean;
  replacementPreview?: Partial<RecoveryResourceIdentity>;
  definitiveReject?: boolean;
  now?: () => number;
};
type MetadataEvent = {
  type: "cloudRecoveryState";
  sessionId: string;
  state: RecoveryMetadata;
};
type Record = {
  preview: RecoveryPreview;
  state: RecoveryMetadata;
  step: number;
};
export function createRecoveryMock(
  options: Options,
  sessionFor: (workspaceId: string) => string | null,
  emit: (event: MetadataEvent) => void,
) {
  const records = new Map<string, Record>();
  const calls: {
    operation: "preview" | "request" | "status";
    workspaceId: string;
    request?: RecoveryNativeConfirmation;
  }[] = [];
  const posts: RecoveryRequest[] = [];
  const receipts: RecoveryNativeConfirmation[] = [];
  const now = options.now ?? Date.now;
  const entry = (workspaceId: string): Record => {
    const sessionId = sessionFor(workspaceId);
    if (!sessionId) throw new Error("Unknown cloud recovery conversation.");
    let value = records.get(workspaceId);
    if (!value) {
      const identity = {
        taskId: "fixture-task-" + workspaceId,
        conversationId: "fixture-conversation-" + sessionId,
        sourceRevision: "c".repeat(40),
        executionExpiresAt: now() + 600000,
      };
      const preview: RecoveryPreview = {
        previewId: crypto.randomUUID(),
        ...identity,
        lastSeq: 8,
        available: options.enabled === true && !options.unavailable,
        reason: !options.enabled
          ? "Resource recovery is not advertised by this fixture."
          : options.unavailable
            ? "No published resource snapshot is available."
            : null,
        backups:
          options.enabled && !options.unavailable
            ? [
                {
                  version: 1,
                  generation: crypto.randomUUID(),
                  capturedSeq: 5,
                  publishedSeq: 8,
                  revision: "a".repeat(40),
                  contentHash: "b".repeat(64),
                  createdAt: new Date(now() - 300000).toISOString(),
                },
              ]
            : [],
      };
      const state: RecoveryMetadata = {
        ...identity,
        operationId: null,
        generation: null,
        expectedLastSeq: null,
        status: "idle",
        attemptId: null,
        epoch: null,
        requiresExplicitSend: false,
        reason: null,
      };
      value = { preview, state, step: 0 };
      records.set(workspaceId, value);
    }
    return value;
  };
  const report = (workspaceId: string, value: Record) => {
    const sessionId = sessionFor(workspaceId);
    if (sessionId)
      emit({
        type: "cloudRecoveryState",
        sessionId,
        state: structuredClone(value.state),
      });
    return structuredClone(value.state);
  };
  const handlers = {
    cloud_recovery_preview: (args: { workspaceId: string }) => {
      calls.push({ operation: "preview", workspaceId: args.workspaceId });
      const cached = entry(args.workspaceId);
      cached.preview = {
        ...cached.preview,
        ...(calls.filter(
          (call) =>
            call.operation === "preview" &&
            call.workspaceId === args.workspaceId,
        ).length > 1
          ? options.replacementPreview
          : {}),
        previewId: crypto.randomUUID(),
      };
      const value = entry(args.workspaceId);
      return structuredClone(
        value.state.operationId && value.state.status !== "idle"
          ? {
              ...value.preview,
              available: false,
              reason:
                "A recovery operation is already recorded; check its status.",
              backups: [],
            }
          : value.preview,
      );
    },
    cloud_request_recovery: (args: {
      workspaceId: string;
      request: RecoveryNativeConfirmation;
    }) => {
      const value = entry(args.workspaceId),
        confirmation = args.request,
        request = confirmation.request;
      calls.push({
        operation: "request",
        workspaceId: args.workspaceId,
        request: structuredClone(confirmation),
      });
      const backup = value.preview.backups.find(
        (item) => item.generation === request.generation,
      );
      if (
        !options.enabled ||
        Object.keys(confirmation).sort().join(",") !==
          "conversationId,executionExpiresAt,previewId,request,sourceRevision,taskId" ||
        confirmation.previewId !== value.preview.previewId ||
        !recoveryResourcesMatch(confirmation, value.preview) ||
        !value.preview.available ||
        (value.state.operationId && value.state.status !== "idle") ||
        !backup ||
        Object.keys(request).sort().join(",") !==
          "expectedContentHash,expectedLastSeq,expectedRevision,generation" ||
        request.expectedLastSeq !== value.preview.lastSeq ||
        options.stalePreview ||
        request.expectedRevision !== backup.revision ||
        request.expectedContentHash !== backup.contentHash
      )
        throw new Error(
          "Resource recovery confirmation no longer matches the published preview.",
        );
      receipts.push(structuredClone(confirmation));
      posts.push(structuredClone(request));
      if (options.definitiveReject) {
        value.state = {
          ...value.state,
          status: "idle",
          operationId: crypto.randomUUID(),
          generation: request.generation,
          expectedLastSeq: request.expectedLastSeq,
          requiresExplicitSend: true,
          reason: "Request rejected; inspect a fresh preview.",
        };
        return report(args.workspaceId, value);
      }
      value.state = {
        ...value.state,
        status: options.loseAcknowledgement ? "unconfirmed" : "stopping",
        operationId: crypto.randomUUID(),
        generation: request.generation,
        expectedLastSeq: request.expectedLastSeq,
        requiresExplicitSend: true,
        reason: options.loseAcknowledgement
          ? "Recovery acknowledgement is unconfirmed; status only."
          : null,
      };
      report(args.workspaceId, value);
      if (options.loseAcknowledgement)
        throw new Error("Fixture acknowledgement lost; no recovery replay.");
      return structuredClone(value.state);
    },
    cloud_recovery_status: (args: { workspaceId: string }) => {
      calls.push({ operation: "status", workspaceId: args.workspaceId });
      const value = entry(args.workspaceId);
      if (
        value.state.operationId &&
        ["unconfirmed", "stopping", "reserved"].includes(value.state.status)
      ) {
        value.step++;
        const status: RecoveryPhase =
          value.step === 1
            ? "reserved"
            : options.uncertain
              ? "uncertain"
              : "restored";
        value.state = {
          ...value.state,
          status,
          attemptId: "fixture-attempt-" + args.workspaceId,
          epoch: 2,
          reason:
            status === "uncertain"
              ? "The fixture cannot confirm resource restoration; do not replay recovery."
              : null,
        };
      }
      return report(args.workspaceId, value);
    },
  };
  return {
    handlers,
    calls,
    posts,
    receipts,
    acknowledgeSend: (workspaceId: string) => {
      const value = entry(workspaceId);
      if (
        value.state.operationId &&
        value.state.requiresExplicitSend &&
        ["restored", "idle"].includes(value.state.status)
      ) {
        value.state = { ...value.state, requiresExplicitSend: false };
        return report(workspaceId, value);
      }
      return structuredClone(value.state);
    },
    metadata: (workspaceId: string) =>
      structuredClone(entry(workspaceId).state),
  };
}
