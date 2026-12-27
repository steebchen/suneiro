import { type RefObject, useLayoutEffect, useRef, useState } from "react";
import { ShieldQuestion } from "lucide-react";

/** Characters in the order they are stored: a browser would draw `cat \u05d0 > \u05d1` the other way round. */
export const asStored = { direction: "ltr", unicodeBidi: "bidi-override" } as const;

type Part = {
  ref: RefObject<any>;
  /** The user asked for all of it. */
  whole: boolean;
};

/** What an agent asks before it does something: its question, then what it wants to do. Says so when not all of that is in view. */
export function PermissionBox({ question, title, what, hidden, of, part, after, children }: {
  question: string;
  /** What the agent calls it. */
  title: string | null;
  /** "command" */
  what: string;
  /** Some of it isn't drawn until the user asks for all of it. */
  hidden?: boolean;
  /** Measured again when it changes. */
  of: unknown;
  part: (props: Part) => React.ReactNode;
  after?: React.ReactNode;
  /** the answers */
  children: React.ReactNode;
}) {
  const [whole, setWhole] = useState(false);
  const [cut, setCut] = useState(false);
  const [more, setMore] = useState(false);
  const asked = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const shown = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const parts = [body.current!, shown.current!];
    const isCut = (el: HTMLElement) => el.scrollHeight > el.clientHeight + 1;
    const measure = () => {
      setCut(parts.some(isCut));
      setMore(isCut(asked.current!));
    };
    measure();
    const sizes = new ResizeObserver(measure);
    for (const el of [...parts, asked.current!]) sizes.observe(el);
    return () => sizes.disconnect();
  }, [whole, of]);
  return (
    <div role="group" aria-label="Permission request" className="mb-2 rounded-lg border border-warn/50 bg-elevated p-3 shadow-sm max-md:flex max-md:min-h-0 max-md:flex-col max-md:overflow-y-auto">
      <div ref={body} className="max-h-[50dvh] overflow-y-auto max-md:min-h-24 max-md:overflow-y-auto">
        {/* Its own box: however long it is, the rest stays in view. */}
        <div ref={asked} data-question tabIndex={more ? 0 : undefined} className="mb-2 max-h-[20dvh] overflow-y-auto">
          <div className="flex items-start gap-2 text-[13px]">
            <ShieldQuestion size={14} aria-hidden className="mt-0.5 shrink-0 text-warn" />
            <p role="alert" className="selectable min-w-0 flex-1 font-medium whitespace-pre-wrap wrap-anywhere">{question}</p>
          </div>
          {title && <p className="selectable mt-2 text-xs whitespace-pre-wrap wrap-anywhere text-muted">The agent calls it: {title}</p>}
        </div>
        {more && <p className="mb-2 text-xs text-warn">Scroll to see all of the question.</p>}
        {part({ ref: shown, whole })}
        {after}
      </div>
      {(cut || (hidden && !whole)) && (
        <p className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-warn">
          {whole ? (
            `Scroll to see all of the ${what}.`
          ) : (
            <>
              Not all of the {what} is visible here.
              <button type="button" onClick={() => setWhole(true)} className="rounded border border-border px-2 py-1 text-fg hover:bg-hover">
                Show the whole {what}
              </button>
            </>
          )}
        </p>
      )}
      {children}
    </div>
  );
}
