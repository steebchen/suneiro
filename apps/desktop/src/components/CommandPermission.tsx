import clsx from "clsx";
import type { CommandPermission as Request } from "../lib/permission";
import { asStored, PermissionBox } from "./PermissionBox";

/** What a Cloud agent asks before it runs a command: its question, then the command. */
export function CommandPermission({ request, children }: { request: Request; /** the answers */ children: React.ReactNode }) {
  return (
    <PermissionBox
      question={request.question}
      title={request.title}
      what="command"
      of={request}
      part={({ ref, whole }) => (
        <pre
          ref={ref}
          data-command
          role="region"
          aria-label="Command"
          tabIndex={0}
          style={asStored}
          className={clsx("selectable rounded-md border border-border bg-bg px-3 py-2 font-mono text-[12px] leading-relaxed whitespace-pre-wrap wrap-anywhere", !whole && "max-h-52 overflow-y-auto")}
        >
          {request.command}
        </pre>
      )}
      after={
        request.rule && (
          <p className="mt-2 text-xs text-muted">
            Rule for commands that start with this:{" "}
            <code data-rule style={asStored} className="selectable font-mono whitespace-pre-wrap wrap-anywhere text-fg">
              {request.rule}
            </code>
          </p>
        )
      }
    >
      {children}
    </PermissionBox>
  );
}
