/**
 * Web: a file dragged over the page and let go is never the browser's, which would open it in place of the app and
 * lose what is typed and attached. Where nothing takes it (anywhere but the text box), the pointer says that nothing
 * can be dropped and the drop does nothing. Dropped text, drags inside the app and the text box's own handling (it
 * stops the browser first) stay as they are. Not in the Mac app, where Tauri delivers file drops as paths.
 */
export function guardFileDrops(target: Window): () => void {
  const guard = (e: DragEvent) => {
    if (!e.dataTransfer?.types.includes("Files")) return;
    if (e.type === "dragover" && !e.defaultPrevented) e.dataTransfer.dropEffect = "none";
    e.preventDefault();
  };
  target.addEventListener("dragover", guard);
  target.addEventListener("drop", guard);
  return () => {
    target.removeEventListener("dragover", guard);
    target.removeEventListener("drop", guard);
  };
}
