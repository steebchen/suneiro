import { useLayoutEffect, useRef, useState } from "react";
import { ShieldQuestion } from "lucide-react";
import clsx from "clsx";
import type { CommandPermission as Request } from "../lib/permission";

/** Characters in the order they run: a browser would draw `cat \u05d0 > \u05d1` the other way round. */
const asItRuns = { direction: "ltr", unicodeBidi: "bidi-override" } as const;

/** What a Cloud agent asks before it runs a command: its question, then the command. Says so when not all of it is in view. */
export function CommandPermission({ request, children }: { request: Request; /** the answers */ children: React.ReactNode }) {
  const [whole, setWhole] = useState(false);
  const [cut, setCut] = useState(false);
  const [more, setMore] = useState(false);
  const question = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const command = useRef<HTMLPreElement>(null);
  useLayoutEffect(() => {
    const parts = [body.current!, command.current!];
    const isCut = (el: HTMLElement) => el.scrollHeight > el.clientHeight + 1;
    const measure = () => {
      setCut(parts.some(isCut));
      setMore(isCut(question.current!));
    };
    measure();
    const sizes = new ResizeObserver(measure);
    for (const el of [...parts, question.current!]) sizes.observe(el);
    return () => sizes.disconnect();
  }, [whole, request.command, request.question, request.title, request.rule]);
  return (
    <div role="group" aria-label="Permission request" className="mb-2 rounded-lg border border-warn/50 bg-elevated p-3 shadow-sm">
      <div ref={body} className="max-h-[50dvh] overflow-y-auto">
        {/* Its own box: however long it is, the command stays in view. */}
        <div ref={question} data-question tabIndex={more ? 0 : undefined} className="mb-2 max-h-[20dvh] overflow-y-auto">
          <div className="flex items-start gap-2 text-[13px]">
            <ShieldQuestion size={14} aria-hidden className="mt-0.5 shrink-0 text-warn" />
            <p role="alert" className="selectable min-w-0 flex-1 font-medium whitespace-pre-wrap wrap-anywhere">{request.question}</p>
          </div>
          {request.title && <p className="selectable mt-2 text-xs whitespace-pre-wrap wrap-anywhere text-muted">The agent calls it: {request.title}</p>}
        </div>
        {more && <p className="mb-2 text-xs text-warn">Scroll to see all of the question.</p>}
        <pre
          ref={command}
          data-command
          role="region"
          aria-label="Command"
          tabIndex={0}
          style={asItRuns}
          className={clsx("selectable rounded-md border border-border bg-bg px-3 py-2 font-mono text-[12px] leading-relaxed whitespace-pre-wrap wrap-anywhere", !whole && "max-h-52 overflow-y-auto")}
        >
          {request.command}
        </pre>
        {request.rule && (
          <p className="mt-2 text-xs text-muted">
            Rule for commands that start with this:{" "}
            <code data-rule style={asItRuns} className="selectable font-mono whitespace-pre-wrap wrap-anywhere text-fg">
              {request.rule}
            </code>
          </p>
        )}
      </div>
      {cut && (
        <p className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-warn">
          {whole ? (
            "Scroll to see all of the command."
          ) : (
            <>
              Not all of the command is visible here.
              <button type="button" onClick={() => setWhole(true)} className="rounded border border-border px-2 py-1 text-fg hover:bg-hover">
                Show the whole command
              </button>
            </>
          )}
        </p>
      )}
      <div className="mt-3 flex flex-wrap gap-1.5">{children}</div>
    </div>
  );
}
