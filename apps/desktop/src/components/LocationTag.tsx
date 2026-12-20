import { Cloud, Laptop } from "lucide-react";
import clsx from "clsx";
import type { Workspace } from "../lib/api";
import { isCloudWorkspace } from "../lib/cloud";
import { LOCATION_HINT, LOCATION_LABEL } from "../lib/taskLocation";

/** Where a task runs, shown on every task row: Cloud or This Mac. */
export function LocationTag({ workspace, chip = false }: { workspace: Pick<Workspace, "path">; chip?: boolean }) {
  const location = isCloudWorkspace(workspace) ? "cloud" : "local";
  const Icon = location === "cloud" ? Cloud : Laptop;
  return (
    <span
      title={LOCATION_HINT[location]}
      className={clsx("inline-flex shrink-0 items-center gap-1", chip && "rounded border border-border px-1.5 text-[10px]", location === "cloud" ? "text-accent" : "text-muted")}
    >
      <Icon size={10} className="shrink-0" />
      {LOCATION_LABEL[location]}
    </span>
  );
}
