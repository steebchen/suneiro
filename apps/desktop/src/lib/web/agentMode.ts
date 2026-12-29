import type { ConfigOption } from "../api";

/** The agents' own modes in which they change files and run commands without asking: Codex (old and new name) and Claude. */
const NEVER_ASKS = new Set(["full-access", "agent-full-access", "bypassPermissions"]);
/** Their modes in which they may ask first. Any other mode is unknown here, and nothing is said about it. */
const MAY_ASK = new Set(["read-only", "auto", "agent", "default", "acceptEdits", "plan"]);

/** Whether a cloud task of this agent can plan, as `can_plan` in crates/core/src/cloud/draft.rs. Codex can't yet: with Plan it doesn't start, and a later switch is rejected. */
export const canPlan = (agentId: string | undefined) => agentId !== "codex";

/**
 * Web: what the composer says about the mode. Only the mode the agent reports can say whether it asks. Without one, or
 * before the task exists, it names just what the user chose, Plan or not; and nothing (null) where there is no choice.
 */
export function cloudMode(agentId: string, plan: boolean, config: ConfigOption[]): { label: string; title: string } | null {
  const choice = canPlan(agentId);
  const hint = choice ? " Shift+Tab to turn Plan on." : "";
  if (plan && choice) return { label: "Plan", title: "Plan: the agent plans first and asks before making changes. Shift+Tab to turn Plan off." };
  const mode = String((config.find((c) => c.id === "mode") ?? config.find((c) => c.category === "mode"))?.currentValue);
  if (NEVER_ASKS.has(mode)) return { label: "Auto", title: `Auto: the agent edits files and runs commands without asking.${hint}` };
  if (MAY_ASK.has(mode)) return { label: "May ask", title: `The agent may ask you before it changes files or runs commands.${hint}` };
  return choice ? { label: "Plan off", title: `Plan is off.${hint}` } : null;
}
