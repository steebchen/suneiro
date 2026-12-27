import { useSyncExternalStore } from "react";
import { IS_WEB } from "./platform";

/** Tailwind's `md`: from this width on, the web's sidebar stands beside the content. */
const WIDE = "(min-width: 48rem)";
const media = () => (IS_WEB && typeof window !== "undefined" ? window.matchMedia?.(WIDE) : undefined);
const subscribe = (changed: () => void) => {
  const query = media();
  query?.addEventListener("change", changed);
  return () => query?.removeEventListener("change", changed);
};
const narrow = () => media()?.matches === false;

/** Web below the `md` width, where the sidebar is a drawer. Always `false` on the Mac. */
export const useNarrow = () => useSyncExternalStore(subscribe, narrow, narrow);
