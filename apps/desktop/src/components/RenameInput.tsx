import { useRef, useState } from "react";
import clsx from "clsx";

/** A title being changed: Enter or leaving the field keeps it, Escape doesn't (`null`). */
export function RenameInput({ initial, onDone, className }: { initial: string; onDone: (value: string | null) => void; className?: string }) {
  const [value, setValue] = useState(initial);
  // Removing the focused field can blur it once more.
  const answered = useRef(false);
  const done = (result: string | null) => {
    if (answered.current) return;
    answered.current = true;
    onDone(result);
  };
  return (
    <input
      autoFocus
      aria-label="Title"
      enterKeyHint="done"
      value={value}
      onFocus={(e) => e.target.select()}
      onChange={(e) => setValue(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onBlur={() => done(value)}
      onKeyDown={(e) => {
        if (e.key === "Enter" && !e.nativeEvent.isComposing) done(value);
        else if (e.key === "Escape") done(null);
      }}
      className={clsx("selectable min-w-0 flex-1 rounded border border-accent bg-bg px-1 text-[13px] outline-none", className)}
    />
  );
}
