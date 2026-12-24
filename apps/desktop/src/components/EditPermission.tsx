import clsx from "clsx";
import type { DiffLine } from "../lib/diff";
import type { EditPermission as Request, FileChange } from "../lib/editPermission";
import { asStored, PermissionBox } from "./PermissionBox";

/** Lines drawn before the user asks for all of them. */
const FIRST_LINES = 400;
const KIND: Record<FileChange["kind"], string> = { whole: "Whole file", edit: "Change", delete: "Delete", unknown: "Change" };
const SIGN: Record<DiffLine["type"], string> = { add: "+", del: "−", ctx: "", gap: "" };
const count = (file: FileChange, type: DiffLine["type"]) => file.lines?.filter((line) => line.type === type).length ?? 0;

/** What an agent asks before it writes files: its question, then every change. */
export function EditPermission({ request, children }: { request: Request; /** the answers */ children: React.ReactNode }) {
  const { files, more } = request;
  const total = files.reduce((sum, file) => sum + (file.lines?.length ?? 0), 0);
  return (
    <PermissionBox
      question={request.question}
      title={request.title}
      what="change"
      hidden={total > FIRST_LINES}
      of={request}
      part={({ ref, whole }) => {
        let left = whole ? Infinity : FIRST_LINES;
        return (
          <div
            ref={ref}
            data-change
            role="region"
            aria-label={files.length > 1 ? `Changes to ${files.length} files` : "Change"}
            tabIndex={0}
            className={clsx("selectable rounded-md border border-border bg-bg text-[12px]", !whole && "max-h-72 overflow-y-auto")}
          >
            {files.map((file, i) => {
              const lines = file.lines?.slice(0, left) ?? null;
              left -= lines?.length ?? 0;
              return <File key={i} file={file} lines={lines} />;
            })}
            {files.length === 0 && <p className="px-3 py-2 text-warn">This request doesn't say what will be written.</p>}
          </div>
        );
      }}
      after={
        more.length > 0 && (
          <dl data-more className="mt-2 text-xs">
            {more.map(([name, value], i) => (
              <div key={i} className="mt-1">
                <dt className="inline wrap-anywhere text-muted">{name}: </dt>
                <dd style={asStored} className="selectable inline font-mono whitespace-pre-wrap wrap-anywhere">{value}</dd>
              </div>
            ))}
          </dl>
        )
      }
    >
      {children}
    </PermissionBox>
  );
}

/** `lines`: those of its lines that are drawn. */
function File({ file, lines }: { file: FileChange; lines: DiffLine[] | null }) {
  const [add, del] = [count(file, "add"), count(file, "del")];
  return (
    <section className="border-border not-first:border-t">
      <p className="flex flex-wrap items-baseline gap-x-2 border-b border-border bg-elevated px-3 py-1.5 text-[11.5px]">
        <span className="shrink-0 text-muted">{KIND[file.kind]}</span>
        <span style={asStored} className="min-w-0 font-mono wrap-anywhere">{file.path}</span>
        {file.to && (
          <>
            <span className="shrink-0 text-muted">moved to</span>
            <span style={asStored} className="min-w-0 font-mono wrap-anywhere">{file.to}</span>
          </>
        )}
        <span className="ml-auto shrink-0 font-mono">
          {add > 0 && <span className="text-add-fg">+{add}</span>} {del > 0 && <span className="text-del-fg">−{del}</span>}
        </span>
      </p>
      {file.lines === null && <p className="px-3 py-2 text-warn">This request doesn't say what will be written.</p>}
      {file.kind === "whole" && <p className="px-3 pt-2 text-muted">If this file already exists, its content is replaced.</p>}
      {file.lines?.length === 0 && file.kind === "whole" && <p className="px-3 py-2 text-muted">The file is empty.</p>}
      {file.lines?.length === 0 && file.kind === "edit" && <p className="px-3 py-2 text-muted">The text stays as it is.</p>}
      {!!lines?.length && (
        <div className="py-1 font-mono leading-relaxed">
          {lines.map((line, i) => (
            <div key={i} data-line={line.type} className={clsx("flex px-3", line.type === "add" && "bg-add-bg", line.type === "del" && "bg-del-bg", line.type === "gap" && "text-muted")}>
              <span className={clsx("w-4 shrink-0 select-none", line.type === "add" && "text-add-fg", line.type === "del" && "text-del-fg")}>{SIGN[line.type]}</span>
              <span data-text style={asStored} className="min-w-0 flex-1 whitespace-pre-wrap wrap-anywhere">{line.text}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
