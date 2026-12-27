import { useEffect, useState } from "react";

/** The time, for words like "in 3 days": again every `ms`, and at once when the user comes back to a window that slept. */
export function useNow(ms: number): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const look = () => setNow(Date.now());
    const timer = setInterval(look, ms);
    window.addEventListener("focus", look);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", look);
    };
  }, [ms]);
  return now;
}
