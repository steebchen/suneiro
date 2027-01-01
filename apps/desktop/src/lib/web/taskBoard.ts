import type { CloudAccount, Repo, Workspace } from "../api";

export const stages = ["Draft", "Open", "In progress", "Done"] as const;
export type Stage = typeof stages[number];
export type BoardTask = { id: string; title: string; project: string; lane: string; stage: Stage };

// Deliberately separate from chat lifecycle: completing a task never stops or archives a chat.
export function boardKey(account: CloudAccount | null) {
  return account?.connected && account.subject ? "suneiro.home:" + JSON.stringify([account.endpoint, account.subject]) : null;
}

export function readBoard(key: string, storage: Pick<Storage, "getItem"> = localStorage): BoardTask[] {
  const rows = JSON.parse(storage.getItem(key) ?? "[]");
  if (!Array.isArray(rows) || !rows.every((r) => r && typeof r.id === "string" && typeof r.title === "string" && typeof r.project === "string" && typeof r.lane === "string" && stages.includes(r.stage))) {
    throw new Error("Unreadable plan");
  }
  return rows;
}

export function visibleTasks(rows: BoardTask[], repos: Repo[]) {
  return rows.filter((row) => !row.project || repos.some((repo) => repo.id === row.project && !repo.unavailable));
}

// A draft gets its durable task ID on the first accepted message, often with Home unmounted.
export function movePlanLinks(storage: Pick<Storage, "getItem" | "setItem">, key: string, draft: Workspace, taskId: string) {
  try {
    const rows = readBoard(key, storage);
    const linked = rows.filter((row) => row.project === draft.repoId && row.lane === draft.id);
    if (!linked.length) return;
    for (const row of linked) row.lane = taskId;
    storage.setItem(key, JSON.stringify(rows));
  } catch {
    // Storage failure must never turn an accepted message into a retry.
  }
}


export function laneFor(row: BoardTask, lanes: Workspace[], stable: (id: string) => string) {
  return lanes.find((w) => stable(w.id) === row.lane && w.repoId === row.project && w.status !== "archived" && !w.schedule);
}
