import { Asterisk, Hexagon, SquareTerminal } from "lucide-react";
import type { Catalog, Choice, ConfigOption, LoadoutEntry, ModelRef, SelectOption, Settings } from "./api";

export const AGENT_NAMES: Record<string, string> = { claude: "Claude Code", codex: "Codex", opencode: "OpenCode" };

/** Small, recognizable (non-trademark) glyph per agent. */
export function AgentIcon({ agent, size = 13 }: { agent: string; size?: number }) {
  if (agent === "claude") return <Asterisk size={size} strokeWidth={2.75} className="shrink-0 text-[#d97757]" />;
  if (agent === "codex") return <Hexagon size={size} strokeWidth={2.25} className="shrink-0 text-[#6b7cff]" />;
  return <SquareTerminal size={size} strokeWidth={2.25} className="shrink-0 text-muted" />;
}

/** Codex reports "6 Astra"; show "GPT-6 Astra". */
export function modelName(agent: string, choice: Pick<Choice, "name" | "value"> | undefined, fallback = ""): string {
  const name = choice?.name ?? fallback;
  if (agent === "codex" && /^\d/.test(name)) return `GPT-${name}`;
  // OpenCode prefixes the provider ("Z.ai/GLM-5.3"); the model part is enough.
  if (agent === "opencode" && name.includes("/")) return name.slice(name.indexOf("/") + 1);
  return name;
}

/** The line in a chat whose model was switched. */
export const modelSwitchText = ({ to, later, planOff }: { to: ModelRef; later?: boolean; planOff?: boolean }) => `Switched to ${modelName(to.agent, { name: to.name, value: to.model }, to.model) || (AGENT_NAMES[to.agent] ?? to.agent)}${later ? ", from the next message on" : ""}${planOff ? ". Plan is off" : ""}`;

const SHORT = 14;
const SPELLING: Record<string, string> = { gpt: "GPT", glm: "GLM", deepseek: "DeepSeek" };

/** A model's name for a narrow row, at most 14 characters: "claude-sonnet-5-6" is "Sonnet 5.6". */
export function shortModelName(name: string): string {
  let words = name.slice(name.lastIndexOf("/") + 1).split(/[-\s]+/).filter(Boolean);
  // What only names a release: "latest", 20261101, 2026-11-01.
  for (;;) {
    if (words.length > 1 && /^(latest|20\d{6})$/i.test(words[words.length - 1])) words = words.slice(0, -1);
    else if (words.length > 3 && /^20\d\d-\d\d-\d\d$/.test(words.slice(-3).join("-"))) words = words.slice(0, -3);
    else break;
  }
  if (/^claude$/i.test(words[0]) && words.slice(1).some((w) => /\d/.test(w))) words = words.slice(1);
  const parts: string[] = [];
  words.forEach((word, i) => {
    const before = words[i - 1];
    if (/^\d+$/.test(word) && /^\d+$/.test(before)) parts[parts.length - 1] += `.${word}`;
    else if (/^\d/.test(word) && /^(gpt|glm)$/i.test(before)) parts[parts.length - 1] += `-${word}`;
    else parts.push(word !== word.toLowerCase() ? word : (SPELLING[word] ?? word[0].toUpperCase() + word.slice(1)));
  });
  while (parts.length > 1 && [...parts.join(" ")].length > SHORT) parts.pop();
  const short = [...parts.join(" ")];
  return short.length > SHORT ? `${short.slice(0, SHORT - 1).join("")}…` : short.join("");
}

export function findModel(catalogs: Record<string, Catalog>, agent: string, value: string) {
  return catalogs[agent]?.models.find((m) => m.value === value);
}

export function effortName(catalogs: Record<string, Catalog>, agent: string, effort?: string | null) {
  if (!effort) return "Default";
  return catalogs[agent]?.efforts.find((e) => e.value === effort)?.name ?? effort;
}

/** Models offered by search: everything for Claude/Codex, only configured ones for OpenCode. */
export function searchableModels(catalogs: Record<string, Catalog>, settings: Settings): { agent: string; model: Choice }[] {
  const out: { agent: string; model: Choice }[] = [];
  for (const agent of settings.enabledAgents) {
    const models = catalogs[agent]?.models ?? [];
    for (const m of models) {
      if (agent === "opencode" && !settings.opencodeModels.includes(m.value)) continue;
      out.push({ agent, model: m });
    }
  }
  return out;
}

export const sameEntry = (a: LoadoutEntry, b: LoadoutEntry) => a.agent === b.agent && a.model === b.model;

export function flatOptions(option: ConfigOption | undefined): SelectOption[] {
  return (option?.options ?? []).flatMap((o: any) => ("options" in o ? o.options : [o]));
}

export const modelOption = (config: ConfigOption[]) => config.find((c) => c.id === "model") ?? config.find((c) => c.category === "model");
export const effortOption = (config: ConfigOption[]) => config.find((c) => c.category === "thought_level");
export const fastOption = (config: ConfigOption[]) => config.find((c) => /fast/i.test(c.id));
