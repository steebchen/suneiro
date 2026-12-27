/** On the page while something is dragged over it (web only): disabled controls let the pointer through (styles.css). */
const MARK = "data-dragging";

/** Input types the browser types a dropped text into. */
const TEXT_INPUTS = new Set(["text", "search", "url", "tel", "email", "password"]);

/** Whether the browser itself puts a dropped link or text here: a field that can be typed in. `target` may be a text node. */
function takesText(target: EventTarget | null): boolean {
  const node = target as Node | null;
  const el = (node?.nodeType === 1 ? node : node?.parentElement) as HTMLElement | null | undefined;
  if (!el) return false;
  if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
    const field = el as HTMLInputElement;
    return !field.disabled && !field.readOnly && (el.tagName === "TEXTAREA" || TEXT_INPUTS.has(field.type));
  }
  return !!el.isContentEditable;
}

/**
 * Web: nothing dragged over the page and let go is the browser's. It would open a file, and in Safari and Firefox a
 * link (Firefox also a text that is an address), in place of the app, losing attached pictures and waiting follow-ups.
 * Where nothing below took the drag, the pointer says that nothing can be dropped and the drop does nothing. A link or
 * text let go in a field that takes text stays the browser's, which puts it in; a file never does (the text box takes
 * it itself). A place that took the drag keeps its own pointer. Not in the Mac app, where Tauri delivers file drops as
 * paths.
 */
export function guardDrops(target: Window): () => void {
  const guard = (e: DragEvent) => {
    const data = e.dataTransfer;
    if (!data || (!data.types.includes("Files") && takesText(e.target))) return;
    if (e.type === "dragover" && !e.defaultPrevented) data.dropEffect = "none";
    e.preventDefault();
  };
  // Firefox gives the page no real drag event at a disabled control or inside one (Send in an empty box), so the guard
  // never runs there and the browser opens what was let go. While something is dragged over the page, the page carries
  // `data-dragging` and disabled controls let the pointer through to the box behind them (styles.css). Only then: a
  // disabled control that takes the pointer shows its hover text. Set by every dragenter and dragover; removed when the
  // drag is let go, ends, leaves the window or is cancelled (the browser leaves the element under the pointer with nothing
  // to go to), when the tab is left or the window loses focus, and when the mouse moves, which no browser reports during
  // a drag. Nested elements' enter and leave never remove it: the next one is always named.
  const root = target.document.documentElement;
  const mark = () => root.setAttribute(MARK, "");
  const unmark = () => root.removeAttribute(MARK);
  const leave = (e: DragEvent) => { if (!e.relatedTarget) unmark(); };
  const hidden = () => { if (target.document.visibilityState === "hidden") unmark(); };
  const marks: [string, EventListener][] = [
    ["dragenter", mark], ["dragover", mark], ["dragleave", leave as EventListener], ["drop", unmark], ["dragend", unmark],
    ["blur", unmark], ["pointermove", unmark], ["mousemove", unmark],
  ];
  target.addEventListener("dragover", guard);
  target.addEventListener("drop", guard);
  for (const [type, listener] of marks) target.addEventListener(type, listener, true);
  target.document.addEventListener("visibilitychange", hidden);
  return () => {
    target.removeEventListener("dragover", guard);
    target.removeEventListener("drop", guard);
    for (const [type, listener] of marks) target.removeEventListener(type, listener, true);
    target.document.removeEventListener("visibilitychange", hidden);
    unmark();
  };
}
