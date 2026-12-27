import { useEffect, useState } from "react";
import { api, type TaskLocation } from "./api";
import { readCapabilities } from "./machineStore";
import { usePlanStore } from "./plans";
import { useStore } from "./store";
import { cloudReadiness, defaultLocation, useRepoAccess, type CloudReadiness, type RepoAccess } from "./taskLocation";

/** Reads the plan once when nothing has yet (the sidebar and settings read it too). */
async function loadPlan() {
  const plans = usePlanStore.getState();
  if (plans.load !== "idle") return;
  const epoch = plans.startLoading();
  try {
    usePlanStore.getState().setFromCapabilities(await readCapabilities(), epoch);
  } catch (e) {
    usePlanStore.getState().loadFailed(e, epoch);
  }
}

/** Asks Suneiro Cloud whether it can reach a repository and remembers the answer. */
export async function checkRepoAccess(repoId: string): Promise<RepoAccess> {
  let access: RepoAccess;
  try {
    const result = ((await api.cloudRepositoryAccess(repoId)) ?? {}) as Record<string, unknown>;
    access = result.available === true && result.status === "authorized" ? { state: "authorized" } : { state: "denied", reason: "Suneiro Cloud can't reach this repository yet." };
  } catch (e) {
    // A repository without a GitHub origin can never run in Cloud; any other failure is just unknown.
    access = /origin|remote/i.test(String(e)) ? { state: "denied", reason: "Suneiro Cloud runs GitHub repositories, and this one has no GitHub origin." } : { state: "unknown" };
  }
  useRepoAccess.setState((s) => ({ access: { ...s.access, [repoId]: access } }));
  return access;
}

/** Whether this account can start a Cloud task now; for one repository when `repoId` is given. */
export function useCloudReadiness(repoId?: string): CloudReadiness {
  const connected = useStore((s) => s.cloudAccount?.connected ?? false);
  const plan = usePlanStore((s) => s.current);
  const planRequired = usePlanStore((s) => s.required);
  const inviteRequired = usePlanStore((s) => s.inviteRequired);
  const planLoad = usePlanStore((s) => s.load);
  // Re-checked whenever the cloud's catalog is re-read (e.g. after connecting a repository).
  const catalogs = useStore((s) => s.cloudCatalogs);
  const repo = useRepoAccess((s) => (repoId ? s.access[repoId] : undefined)) ?? ({ state: "checking" } as const);
  useEffect(() => {
    if (connected && planLoad === "idle") void loadPlan();
  }, [connected, planLoad]);
  useEffect(() => {
    if (repoId && connected) void checkRepoAccess(repoId);
  }, [repoId, connected, catalogs]);
  return cloudReadiness({ connected, plan, planRequired, inviteRequired, planLoad, repo: repoId ? repo : undefined });
}

/**
 * A dialog's task location: the user's pick once they make one, otherwise the default for
 * the current readiness, so a check that finishes after the dialog opens can still pick Cloud.
 * The third value says whether the user picked.
 */
export function useTaskLocation(readiness: CloudReadiness, initial: TaskLocation | null = null): [TaskLocation, (location: TaskLocation) => void, boolean] {
  // `initial` opens the dialog with a location already chosen (e.g. "start a Cloud task").
  const [picked, setPicked] = useState<TaskLocation | null>(initial);
  return [picked ?? defaultLocation(readiness), setPicked, picked !== null];
}
