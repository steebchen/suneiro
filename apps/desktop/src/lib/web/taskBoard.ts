import type { CloudAccount, Repo, Workspace } from "../api";

export const stages = ["Draft", "Open", "In progress", "Done"] as const;
export type Stage = typeof stages[number];
export type BoardTask = { id: string; title: string; project: string; lane: string; stage: Stage };

// Deliberately separate from chat lifecycle: completing a task never stops or archives a chat.
export function boardKey(account: CloudAccount | null) {
  return account?.connected && account.subject ? "suneiro.home:" + JSON.stringify([account.endpoint, account.subject]) : null;
}

export function readBoard(key: string): BoardTask[] {
  const rows = JSON.parse(localStorage.getItem(key) ?? "[]");
  if (!Array.isArray(rows) || !rows.every((r) => r && typeof r.id === "string" && typeof r.title === "string" && typeof r.project === "string" && typeof r.lane === "string" && stages.includes(r.stage))) {
    throw new Error("Unreadable tasks");
  }
  return rows;
}

export function visibleTasks(rows: BoardTask[], repos: Repo[]) {
  return rows.filter((row) => !row.project || repos.some((repo) => repo.id === row.project && !repo.unavailable));
}

export function laneFor(row: BoardTask, lanes: Workspace[], stable: (id: string) => string) {
  return lanes.find((w) => stable(w.id) === row.lane && w.repoId === row.project && w.status !== "archived" && !w.schedule);
}
