import type { CloudWorkspaceRequest, CoreEvent, PublishCheck, PublishCommand, PublishOutcome } from "../lib/api";
import { FILES_NOT_COMPARED } from "../lib/cloudPublish";

type Review = { revision: string; contentHash: string; uncommitted?: boolean };
type Command = PublishCommand & { workspaceId: string };
const REPOSITORY = { id: "github_1", url: "https://github.com/acme/web", label: "acme/web", visibility: "public", permissions: ["read", "publish"] };
const digest = (length: number) => crypto.randomUUID().replaceAll("-", "").repeat(2).slice(0, length);

/** A cloud that opens pull requests, for `?cloud-review` in the browser preview. `?cloud-pr-fails=commit|push|pr` lets that step fail once, `files` refuses each one as after a pause that lost files. */
export function createPublishMock({ on, fails, emit, review, chatOf }: { on: boolean; fails: string | null; emit: (event: CoreEvent) => void; review: (workspaceId: string) => Review; /** The chat of a workspace. */ chatOf: (workspaceId: string) => string }) {
  const tasks = new Map<string, string>();
  const events = new Map<string, CoreEvent[]>();
  const commands = new Map<string, Command>();
  const taskId = (workspaceId: string) => tasks.get(workspaceId) ?? (tasks.set(workspaceId, crypto.randomUUID()), tasks.get(workspaceId)!);
  let failing = fails;
  const tell = (workspaceId: string, event: CoreEvent) => {
    events.set(workspaceId, [...(events.get(workspaceId) ?? []), event]);
    emit(event);
  };
  return {
    repositories: on ? [REPOSITORY] : [],
    features: on ? { gitPublish: true } : {},
    scopes: on ? ["git:publish"] : [],
    /** What a cloud chat says when it connects. */
    task: (workspaceId: string): CoreEvent[] =>
      on ? [{ type: "cloudTask", sessionId: chatOf(workspaceId), taskId: taskId(workspaceId), repositoryId: REPOSITORY.id, publish: { branch: `suneiro/task-${taskId(workspaceId)}`, available: true }, executionExpiresAt: Date.now() + 40 * 60_000, ended: false }] : [],
    /** A turn ended there: with an open pull request there is something to send again. */
    observe: (workspaceId: string, event: CoreEvent) => void (event.type === "turnEnd" && events.has(workspaceId) && events.get(workspaceId)!.push(event)),
    handlers: {
      cloud_publish_step: async ({ workspaceId, request }: { workspaceId: string; request: CloudWorkspaceRequest; operation: string }): Promise<PublishOutcome> => {
        const state = review(workspaceId);
        const operation = request.operation as "commit" | "push" | "pr";
        if (!on || request.expectedRevision !== state.revision || request.expectedContentHash !== state.contentHash) return { outcome: "refused", code: "workspace_changed" };
        if (failing === "files") return { outcome: "refused", code: FILES_NOT_COMPARED };
        const commandId = crypto.randomUUID();
        const sessionId = chatOf(workspaceId);
        commands.set(commandId, { status: "completed", workspaceId, createdAt: new Date().toISOString(), expectedRevision: request.expectedRevision, expectedContentHash: request.expectedContentHash, ...(operation === "pr" ? { base: request.base, title: request.title, body: request.body } : {}) });
        tell(workspaceId, { type: "workspaceCommand", sessionId, commandId, operation, phase: "queued" });
        await new Promise((go) => setTimeout(go, 1_200));
        if (failing === operation) {
          failing = null;
          commands.get(commandId)!.code = "workspace_failed";
          tell(workspaceId, { type: "workspaceCommand", sessionId, commandId, operation, phase: "done", error: { code: "workspace_failed" } });
          return { outcome: "failed", code: "workspace_failed" };
        }
        if (operation === "commit") Object.assign(state, { revision: digest(40), contentHash: digest(64), uncommitted: false });
        const result = { revision: state.revision, contentHash: state.contentHash, ...(operation === "pr" ? { number: 7, url: `${REPOSITORY.url}/pull/7` } : {}) };
        tell(workspaceId, { type: "workspaceCommand", sessionId, commandId, operation, phase: "done", result });
        return { outcome: "done", result };
      },
      cloud_publish_check: ({ workspaceId }: { workspaceId: string }): PublishCheck => ({ events: structuredClone(events.get(workspaceId) ?? []) }),
      cloud_publish_command: ({ commandId }: { commandId: string }): PublishCommand => {
        const command = commands.get(commandId);
        if (!command) throw new Error("Unknown preview command.");
        const { workspaceId: _workspace, ...answer } = command;
        return answer;
      },
    },
  };
}
