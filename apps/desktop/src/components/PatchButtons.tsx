import { Copy, Download } from "lucide-react";
import { IS_WEB } from "../lib/platform";
import { downloadPatch } from "../lib/savedChanges";
import { toast } from "../lib/store";

const SMALL = "flex items-center gap-1 rounded-md border border-border px-2 py-1 text-fg hover:bg-hover max-md:min-h-10";

/** Takes a cloud task's changes along as a patch, exactly as they are. */
export function PatchButtons({ taskId, diff }: { taskId: string; diff: string }) {
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(diff);
      toast("Copied", "info");
    } catch {
      toast("Couldn't copy");
    }
  };
  return (
    <div className="flex flex-wrap gap-2 pt-1">
      <button onClick={() => void copy()} className={SMALL}><Copy size={12} /> Copy patch</button>
      {IS_WEB && <button onClick={() => downloadPatch(taskId, diff)} className={SMALL}><Download size={12} /> Download patch</button>}
    </div>
  );
}
