import { useState } from "react";
import { Check, ChevronDown, ChevronRight, Cloud, FolderPlus, Laptop, Loader2 } from "lucide-react";
import { useStore } from "../lib/store";
import { usePlanStore } from "../lib/plans";
import { useCloudReadiness } from "../lib/cloudReadiness";
import { BrandMark } from "./BrandMark";
import { AddRepoMenu } from "./AddRepoMenu";
import { AgentSetup } from "./Settings";
import { CloudInviteHint, CloudSignInForm } from "./CloudSettings";
import { ConductorHint } from "./ConductorImport";
import { PlanRequiredHint, PlanStatus } from "./Paywall";

/**
 * First launch on the desktop: Suneiro Cloud is the main path (sign in or create an
 * account), working on this Mac is the clear second choice. Nobody has to sign in to
 * use the agents on their Mac.
 */
export function Welcome({ clients = CLOUD_CLIENTS }: { clients?: CloudClients } = {}) {
  const account = useStore((s) => s.cloudAccount);
  const connected = account?.connected ?? false;
  const current = usePlanStore((s) => s.current);
  const required = usePlanStore((s) => s.required);
  const inviteRequired = usePlanStore((s) => s.inviteRequired);
  const load = usePlanStore((s) => s.load);
  const readiness = useCloudReadiness();
  const [agents, setAgents] = useState(false);
  return (
    <div className="flex flex-1 flex-col items-center overflow-y-auto px-6 py-12" data-tauri-drag-region>
      <BrandMark size={56} className="mb-4 text-fg" />
      <div className="text-lg font-medium">Welcome to Suneiro</div>
      <p className="mt-1 max-w-md text-center text-muted">Run coding agents on your repositories: gpt-6-luna in Suneiro Cloud, or Claude Code, Codex and OpenCode on your Mac.</p>
      <div className="mt-8 grid w-full max-w-3xl gap-4 md:grid-cols-[3fr_2fr]">
        <section aria-label="Suneiro Cloud" className="flex flex-col gap-3 rounded-xl border border-accent/60 bg-elevated p-5">
          <div className="flex items-center gap-2">
            <Cloud size={16} className="text-accent" />
            <span className="font-medium">Suneiro Cloud</span>
            <span className="rounded bg-accent px-1.5 py-0.5 text-[10px] font-medium text-accent-fg">Recommended</span>
          </div>
          <ul className="space-y-1 text-xs text-muted">
            {cloudPoints(clients).map((line) => (
              <li key={line} className="flex gap-1.5">
                <Check size={12} className="mt-0.5 shrink-0 text-accent" />
                {line}
              </li>
            ))}
          </ul>
          {!account?.configured ? (
            <p className="text-xs text-muted">Suneiro Cloud is not available in this build. Work on your Mac instead.</p>
          ) : !connected ? (
            <CloudSignInForm initialMode="signUp" />
          ) : (
            <div className="space-y-3 text-xs">
              <div role="status" className="flex items-center gap-1.5 text-fg">
                <Check size={13} className="text-accent" /> Signed in{account.subject ? ` as ${account.subject}` : ""}
              </div>
              <PlanStatus current={current} required={required} load={load} />
              {inviteRequired ? (
                <CloudInviteHint />
              ) : required ? (
                <PlanRequiredHint />
              ) : readiness.ready ? (
                <AddRepoMenu
                  align="left"
                  trigger={(open) => (
                    <button onClick={open} className="flex items-center gap-2 rounded-md bg-accent px-3 py-1.5 font-medium text-accent-fg">
                      <FolderPlus size={14} /> Add a repository to start a Cloud task
                    </button>
                  )}
                />
              ) : (
                <p role="status" data-testid="cloud-reason" className="flex items-center gap-1.5 text-muted">
                  {readiness.checking && <Loader2 size={12} className="animate-spin" />}
                  {readiness.reason}
                </p>
              )}
            </div>
          )}
        </section>
        <section aria-label="Work on your Mac" className="flex flex-col gap-3 rounded-xl border border-border p-5">
          <div className="flex items-center gap-2">
            <Laptop size={16} className="text-muted" />
            <span className="font-medium">Work on your Mac</span>
          </div>
          <p className="text-xs text-muted">Use the Claude Code, Codex and OpenCode logins you already have. Each task gets its own git worktree. No Suneiro account needed.</p>
          <AddRepoMenu
            align="left"
            trigger={(open) => (
              <button onClick={open} className="flex w-fit items-center gap-2 rounded-md border border-border px-3 py-1.5 text-xs hover:bg-hover">
                <FolderPlus size={13} /> Add repository
              </button>
            )}
          />
          <button type="button" aria-expanded={agents} onClick={() => setAgents((v) => !v)} className="flex w-fit items-center gap-1 text-xs text-muted hover:text-fg">
            {agents ? <ChevronDown size={12} /> : <ChevronRight size={12} />} Agents on this Mac
          </button>
          {agents && <AgentSetup compact />}
        </section>
      </div>
      <ConductorHint className="mt-6 w-full max-w-3xl" />
    </div>
  );
}
/**
 * Other places a Cloud task can be followed from. Off until each is live, so onboarding
 * only promises what works today; turn one on with its build flag when it ships.
 */
export type CloudClients = { web: boolean; iphone: boolean };
export const CLOUD_CLIENTS: CloudClients = {
  web: import.meta.env?.VITE_SUNEIRO_WEB_LIVE === "1",
  iphone: import.meta.env?.VITE_SUNEIRO_IPHONE_LIVE === "1",
};

/** The Cloud card's points, true for this build. */
export function cloudPoints(clients: CloudClients): string[] {
  const elsewhere = [clients.web && "the web", clients.iphone && "your iPhone"].filter(Boolean) as string[];
  const follow = elsewhere.length ? `Follow them and send the next message from this Mac, ${elsewhere.join(" or ")}` : "Follow them and send the next message from this Mac";
  return ["Tasks run in Suneiro Cloud and keep going when your Mac sleeps", follow, "Needs a Suneiro account and a Cloud plan"];
}
