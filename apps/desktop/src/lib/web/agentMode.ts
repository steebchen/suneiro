import type { ConfigOption } from "../api";

/** The agents' own modes in which they change files and run commands without asking: Codex (old and new name) and Claude. */
const NEVER_ASKS = new Set(["full-access", "agent-full-access", "bypassPermissions"]);

/**
 * Web: what the mode button says. Suneiro Cloud sets no mode for a task that doesn't plan, so only the mode the
 * agent reports can prove that it works without asking. Without that, or before the task exists, it may ask.
 */
export function cloudMode(plan: boolean, config: ConfigOption[]): { label: string; title: string } {
  if (plan) return { label: "Plan", title: "Plan: the agent plans first and asks before making changes. Shift+Tab to turn Plan off." };
  const mode = config.find((c) => c.id === "mode") ?? config.find((c) => c.category === "mode");
  return NEVER_ASKS.has(String(mode?.currentValue))
    ? { label: "Auto", title: "Auto: the agent edits files and runs commands without asking. Shift+Tab to turn Plan on." }
    : { label: "May ask", title: "The agent may ask you before it changes files or runs commands. Shift+Tab to turn Plan on." };
}
