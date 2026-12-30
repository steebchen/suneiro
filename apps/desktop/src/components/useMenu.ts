import { useEffect, useLayoutEffect, useRef, useState } from "react";

/**
 * A menu that a button opens, for mouse, touch and keyboard; the caller renders both, the list in a portal. `below` a button at the top it
 * closes when something scrolls. `above` one that stays where it is, as in the composer, it stays open: an answer scrolls the chat all the time.
 */
export function useMenu(side: "below" | "above") {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; right?: number; left?: number }>();
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const anchor = useRef<DOMRect | null>(null);
  const items = () => [...(list.current?.querySelectorAll<HTMLElement>("[role^=menuitem]") ?? [])];

  const place = () => {
    if (!trigger.current || !list.current) return;
    const r = trigger.current.getBoundingClientRect();
    anchor.current = r;
    const { offsetHeight: height, offsetWidth: width } = list.current;
    if (side === "above") setPos({ top: Math.max(8, r.top - height - 4), left: Math.max(8, Math.min(r.left, window.innerWidth - width - 8)) });
    else setPos({ top: Math.max(8, Math.min(r.bottom + 4, window.innerHeight - height - 8)), right: Math.max(8, Math.min(window.innerWidth - r.right, window.innerWidth - width - 8)) });
  };
  useLayoutEffect(() => {
    if (!open) return;
    place();
    const all = items();
    (all.find((item) => item.getAttribute("aria-checked") === "true") ?? all[0])?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      // A drawer can scroll the button into view before the click but deliver the scroll
      // after placement. Dismissing then strands focus on the document before Escape.
      if (e.type === "scroll" && trigger.current && e.target instanceof Element && e.target.contains(trigger.current)) {
        const rect = trigger.current.getBoundingClientRect();
        if (rect.bottom === anchor.current?.bottom && rect.right === anchor.current.right) return;
      }
      if (!trigger.current?.contains(e.target as Node) && !list.current?.contains(e.target as Node)) setOpen(false);
    };
    const resize = side === "above" ? place : () => setOpen(false);
    window.addEventListener("mousedown", outside);
    if (side === "below") window.addEventListener("scroll", outside, true);
    window.addEventListener("resize", resize);
    return () => {
      window.removeEventListener("mousedown", outside);
      window.removeEventListener("scroll", outside, true);
      window.removeEventListener("resize", resize);
    };
  }, [open]);

  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    const all = items();
    const at = all.indexOf(document.activeElement as HTMLElement);
    const next = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: all.length - 1 }[e.key];
    if (next !== undefined) all[(next + all.length) % all.length]?.focus();
    else if (e.key === "Escape" || e.key === "Tab") close();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  return {
    open,
    close,
    triggerProps: { ref: trigger, "aria-haspopup": "menu", "aria-expanded": open, onClick: () => setOpen((o) => !o) } as const,
    menuProps: { ref: list, role: "menu", onKeyDown, style: pos ?? { top: 0, left: 0 } } as const,
  };
}
