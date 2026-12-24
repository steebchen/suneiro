import { useEffect, useState } from "react";
import clsx from "clsx";

/** "6 min left"; seconds only in the last minute. Null once it is over. */
export function timeLeft(ms: number): string | null {
  if (ms <= 0) return null;
  if (ms < 60_000) return `${Math.ceil(ms / 1000)} s left`;
  const minutes = Math.round(ms / 60_000);
  const [h, min] = [Math.floor(minutes / 60), minutes % 60];
  return `${[h && `${h} h`, min && `${min} min`].filter(Boolean).join(" ")} left`;
}

/** Web: how long the question still waits, by the time the task itself gave (`expiresAt`). Without one it says none. */
export function AnswerTime({ expiresAt, className }: { expiresAt?: number; className?: string }) {
  const read = () => (expiresAt === undefined ? null : timeLeft(expiresAt - Date.now()));
  const [left, setLeft] = useState(read);
  const [warn, setWarn] = useState(false);
  useEffect(() => {
    if (expiresAt === undefined) return;
    const update = () => {
      setLeft(read());
      setWarn(expiresAt - Date.now() < 120_000);
    };
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expiresAt]);
  // Read out once. The text on the screen changes silently.
  const [said, setSaid] = useState("");
  const known = expiresAt !== undefined;
  useEffect(() => {
    const now = read();
    if (!now) return;
    setSaid(`Waiting for your answer. ${now}.`);
    // Later it would be wrong, and what is on the screen can still be read.
    const timer = setTimeout(() => setSaid(""), 10_000);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [known]);
  return (
    <div className={className}>
      <span role="status" className="sr-only">{said}</span>
      <p data-answer-time className={clsx("text-xs", warn ? "text-warn" : "text-muted")}>
        Waiting for your answer{left && ` · ${left}`}
      </p>
    </div>
  );
}
