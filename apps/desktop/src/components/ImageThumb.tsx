import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { X } from "lucide-react";
import { api } from "../lib/api";
import { onForgetChat } from "../lib/forgetChat";

const cache = new Map<string, Promise<string>>();
// An image picked in this tab has no chat in its path; one that is still attached is read again.
onForgetChat(({ sessionIds }) => {
  for (const path of cache.keys()) if (path.startsWith("web-attachment://") || sessionIds.some((id) => path.startsWith(`phantom-attachment://${id}/`))) cache.delete(path);
});

function dataUrl(path: string) {
  let hit = cache.get(path);
  if (!hit) {
    hit = api.attachmentDataUrl(path);
    hit.catch(() => cache.delete(path));
    cache.set(path, hit);
  }
  return hit;
}

/** An attached image: a thumbnail that opens full size on click. `over`: it doesn't fit in the message, and can be removed without a mouse. */
export function ImageThumb({ path, size = 64, over = false, onRemove }: { path: string; size?: number; over?: boolean; onRemove?: () => void }) {
  const [src, setSrc] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let live = true;
    dataUrl(path)
      .then((u) => live && setSrc(u))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [path]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  return (
    <div data-over={over || undefined} className="group relative shrink-0" style={{ width: size, height: size }}>
      <button
        onClick={() => src && setOpen(true)}
        className={clsx("h-full w-full overflow-hidden rounded-md border bg-bg", over ? "border-warn" : "border-border", !src && "animate-pulse")}
        title="Open image"
      >
        {src && <img src={src} alt="" className="h-full w-full object-cover" draggable={false} />}
      </button>
      {onRemove && (
        <button
          onClick={onRemove}
          title="Remove"
          className={clsx("absolute -top-1.5 -right-1.5 rounded-full border border-border bg-elevated p-0.5 text-muted shadow-sm hover:text-fg", !over && "hidden group-hover:block")}
        >
          <X size={10} />
        </button>
      )}
      {open &&
        src &&
        createPortal(
          <div onClick={() => setOpen(false)} className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-8">
            <img src={src} alt="" className="max-h-full max-w-full rounded-md shadow-2xl" />
          </div>,
          document.body,
        )}
    </div>
  );
}
