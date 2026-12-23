import type { ConfigOption } from "../api";

/** The agents' own modes in which they change files and run commands without asking: Codex (old and new name) and Claude. */
const NEVER_ASKS = new Set(["full-access", "agent-full-access", "bypassPermissions"]);
/** Their modes in which they may ask first. Any other mode is unknown here, and nothing is said about it. */
const MAY_ASK = new Set(["read-only", "auto", "agent", "default", "acceptEdits", "plan"]);

/**
 * Web: what the mode button says. Only the mode the agent reports can say whether it asks. Without one, or before the
 * task exists, the button names just what the user chose: Plan or not.
 */
export function cloudMode(plan: boolean, config: ConfigOption[]): { label: string; title: string } {
  if (plan) return { label: "Plan", title: "Plan: the agent plans first and asks before making changes. Shift+Tab to turn Plan off." };
  const mode = String((config.find((c) => c.id === "mode") ?? config.find((c) => c.category === "mode"))?.currentValue);
  if (NEVER_ASKS.has(mode)) return { label: "Auto", title: "Auto: the agent edits files and runs commands without asking. Shift+Tab to turn Plan on." };
  if (MAY_ASK.has(mode)) return { label: "May ask", title: "The agent may ask you before it changes files or runs commands. Shift+Tab to turn Plan on." };
  return { label: "Plan off", title: "Plan is off. Shift+Tab to turn Plan on." };
}
