/**
 * Deterministic in-memory Phantom for web-transport tests: the subset of the
 * HTTP API the web app uses, as a `fetch` function. Requests are recorded.
 */
type Event = { schemaVersion: 1; id: string; taskId: string; seq: number; turnId: string | null; ts: string; type: string; payload: Record<string, unknown> };
type Task = Record<string, any> & { id: string; events: Event[] };
export type Recorded = { method: string; path: string; headers: Record<string, string>; body: any };

export const FAKE_KEY = "phantom-test-key";
export const FAKE_REPO = { id: "github_42", url: "https://github.com/octo/hello.git", label: "octo/hello", visibility: "public" };
export const REVISION = "b".repeat(40);

export function fakePhantom(options: { endpoint?: string; agents?: any[]; features?: Record<string, boolean> } = {}) {
  const endpoint = options.endpoint ?? "https://phantom.test";
  const requests: Recorded[] = [];
  const tasks = new Map<string, Task>();
  const repositories = [FAKE_REPO];
  let ids = 0;
  const uuid = () => `00000000-0000-4000-8000-${String(++ids).padStart(12, "0")}`;
  const now = () => new Date(Date.UTC(2026, 11, 1, 10, 0, ids)).toISOString();
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const error = (status: number, code: string, message: string) => json({ error: { code, message } }, status);
  const agents = options.agents ?? [
    { family: "claude", available: true, models: ["claude-cheap"], images: true },
    { family: "codex", available: true, models: ["gpt-cheap"], images: false },
  ];
  const publicTask = ({ events: _e, ...task }: Task) => task;
  const push = (task: Task, type: string, payload: Record<string, unknown>, turnId: string | null = null) => {
    const seq = task.events.length + 1;
    task.events.push({ schemaVersion: 1, id: `${task.id}-e${seq}`, taskId: task.id, seq, turnId, ts: now(), type, payload });
    task.lastSeq = seq;
  };
  /** Simulates the runner finishing a turn. */
  const respond = (task: Task, text: string) => {
    push(task, "status", { status: "running" }, "t");
    push(task, "acp", { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } }, "t");
    push(task, "turn_completed", { stopReason: "end_turn" }, "t");
    push(task, "status", { status: "idle" });
    task.status = "idle";
  };

  const fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const method = (init.method ?? "GET").toUpperCase();
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    const path = url.pathname + url.search;
    requests.push({ method, path, headers, body });
    if (!url.href.startsWith(endpoint)) return error(404, "not_found", "unknown host");
    if (url.pathname === "/.well-known/phantom")
      return json({ schemaVersion: 1, authentication: { mode: "bearer", web: { clientId: "suneiro-web", authorizePath: "/v1/web-auth/authorize", tokenPath: "/v1/web-auth/token", refreshPath: "/v1/web-auth/refresh", signOutPath: "/v1/web-auth/signout" } } });
    if (url.pathname === "/v1/web-auth/refresh") return error(401, "unauthorized", "No web session");
    if (headers.authorization !== `Bearer ${FAKE_KEY}`) return error(401, "unauthorized", "Unauthorized");
    if (method !== "GET" && !headers["idempotency-key"]) return error(400, "idempotency_key_required", "Valid Idempotency-Key required");
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (parts[0] !== "v1") return error(404, "not_found", "Not found");
    const [, resource, id, action, sub, subAction] = parts;
    if (resource === "capabilities")
      return json({ schemaVersion: 1, agents, repositories, features: { events: true, sse: true, questions: true, permissions: true, steering: true, imageUploads: true, recovery: true, relatedTasks: true, publicRepositories: true, ...options.features }, auth: { mode: "bearer", tenantId: "tenant-1", keyId: "key-1", capabilities: ["tasks:read", "tasks:create", "tasks:write", "repositories:write"] } });
    if (resource === "repositories" && id === "public" && method === "POST") {
      const name = String(body?.url ?? "").replace("https://github.com/", "");
      const repo = { id: `github_${100 + repositories.length}`, url: `https://github.com/${name}`, label: name, visibility: "public" };
      repositories.push(repo);
      return json({ repository: repo }, 201);
    }
    if (resource !== "tasks") return error(404, "not_found", "Not found");
    if (!id) {
      if (method === "GET") return json({ tasks: [...tasks.values()].map(publicTask) });
      if (method === "POST") {
        if (!repositories.some((r) => r.id === body?.source?.repositoryId)) return error(403, "repository_forbidden", "Repository not authorized");
        const task: Task = { id: uuid(), source: body.source, agent: body.agent, status: "queued", lastSeq: 0, createdAt: now(), updatedAt: now(), turns: [{ id: "t", prompt: body.prompt }], pendingRequests: [], configOptions: [], runtimeCapabilities: { images: true, steering: false }, events: [] };
        tasks.set(task.id, task);
        push(task, "user_message", { text: body.prompt, attachments: (body.attachments ?? []).map((a: any, i: number) => ({ id: `0b6e4a52-3f7c-4f0e-9a51-${String(i).padStart(12, "0")}`, name: a.name, mimeType: a.mimeType })) }, "t");
        respond(task, `Done: ${body.prompt}`);
        return json({ task: publicTask(task), commandId: uuid() }, 202);
      }
    }
    const task = tasks.get(id);
    if (!task) return error(404, "not_found", "Task not found");
    const snapshot = () => json({ task: publicTask(task), lastSeq: task.lastSeq, pendingRequests: task.pendingRequests });
    if (!action && method === "GET") return snapshot();
    if (action === "events") {
      const after = Number(url.searchParams.get("after") ?? 0);
      const page = task.events.filter((e) => e.seq > after);
      if (headers.accept?.includes("text/event-stream")) {
        const text = page.map((e) => `id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("") + ": keepalive\n\n";
        return new Response(new Blob([text]).stream(), { headers: { "Content-Type": "text/event-stream" } });
      }
      return json({ events: page, lastSeq: task.lastSeq, hasMore: false });
    }
    if (action === "messages" && method === "POST") {
      push(task, "user_message", { text: body.prompt, attachments: (body.attachmentIds ?? []).map((a: string) => ({ id: a })) }, "t2");
      respond(task, `Reply: ${body.prompt}`);
      return json({ task: publicTask(task), commandId: uuid() }, 202);
    }
    if (action === "attachments" && method === "POST") return json({ attachment: { id: `0b6e4a52-3f7c-4f0e-9a51-${String(++ids).padStart(12, "0")}`, mimeType: body.mimeType } }, 201);
    if (action === "cancel" && method === "POST") {
      push(task, "cancelled", { stopReason: "cancelled" }, "t");
      return json({ task: publicTask(task), commandId: uuid() });
    }
    if ((action === "questions" || action === "permissions") && subAction === "answer" && method === "POST") {
      const pending = task.pendingRequests.find((r: any) => r.id === sub);
      if (!pending) return error(404, "not_found", "Request not pending");
      if (pending.version !== body.expectedVersion) return error(409, "version_conflict", "Request changed");
      task.pendingRequests = task.pendingRequests.filter((r: any) => r.id !== sub);
      push(task, "resolved", { id: sub, kind: action === "questions" ? "question" : "permission" }, "t");
      return json({ task: publicTask(task), commandId: uuid() });
    }
    if ((action === "archive" || action === "restore") && method === "POST") {
      task.status = action === "archive" ? "archived" : "idle";
      return json({ task: publicTask(task), commandId: uuid() });
    }
    if (action === "config" && method === "PATCH") return json({ task: publicTask(task), commandId: uuid() });
    return error(404, "not_found", "Route not found");
  };

  /** Puts a question (or permission) in front of the user, as the runner would. */
  const ask = (taskId: string, kind: "question" | "permission", requestId: string) => {
    const task = tasks.get(taskId)!;
    const request =
      kind === "question"
        ? { id: requestId, kind, version: 3, message: "Pick one", schema: { type: "object", properties: { choice: { type: "string" } } }, acpRequest: { toolCallId: "tc" } }
        : { id: requestId, kind, version: 2, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }], acpRequest: { toolCall: { toolCallId: "tc", title: "Run tests" } } };
    task.pendingRequests.push(request);
    task.status = "waiting_for_input";
    push(task, kind, { request }, "t");
  };

  return { endpoint, fetch: fetch as typeof globalThis.fetch, requests, tasks, ask, repositories };
}

/** GitHub stand-in: every ref resolves to `REVISION`. */
export const fakeResolver = async (_repo: unknown, branch: string | null, pr: number | null) => ({ revision: REVISION, branch: pr ? `pr-${pr}` : (branch ?? "main"), baseBranch: "main" });
