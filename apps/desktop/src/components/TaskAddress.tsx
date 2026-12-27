import { useEffect, useRef } from "react";
import { RotateCw } from "lucide-react";
import { actions, useStore } from "../lib/store";
import { lookAgain } from "../lib/web/address";
import { CLOUD_UNREACHABLE } from "../lib/web/errorText";
import { webButton } from "./WebBilling";

/** Web: the address names a task that isn't open (yet). It never says which reason there is, nor the ID. */
export function TaskAddress() {
  const state = useStore((s) => s.wantedTask?.state);
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
      {state === "missing" ? (
        <Missing />
      ) : state === "unanswered" ? (
        <>
          <p role="alert" className="max-w-md text-lg font-medium">
            {CLOUD_UNREACHABLE}
          </p>
          <button type="button" onClick={lookAgain} className={webButton}>
            <RotateCw size={12} /> Try again
          </button>
        </>
      ) : (
        <p role="status" className="text-muted">
          Looking for this task…
        </p>
      )}
    </div>
  );
}

function Missing() {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  return (
    <>
      <h1 ref={heading} tabIndex={-1} className="max-w-md text-lg font-medium outline-none">
        We couldn't find this task
      </h1>
      <p className="max-w-md text-muted">It may have been deleted, or it belongs to another account.</p>
      <button type="button" onClick={() => actions.openHome()} className={webButton}>
        Show my tasks
      </button>
    </>
  );
}
