/** A request the cloud took and doesn't answer. Like a browser's, it ends only when its signal does. */
export const noAnswer = (init) =>
  new Promise((_, reject) => {
    const signal = init?.signal;
    const end = () => reject(signal.reason);
    if (signal?.aborted) end();
    else signal?.addEventListener("abort", end);
  });

/** Stands in for `AbortSignal.timeout`: notes each limit, and ends them when the test says so instead of after that time. */
export function noteLimits() {
  const { timeout } = AbortSignal;
  const noted = [];
  AbortSignal.timeout = (ms) => {
    const controller = new AbortController();
    noted.push({ ms, controller });
    return controller.signal;
  };
  return {
    count: () => noted.length,
    /** The different limits so far, in seconds. */
    seconds: () => [...new Set(noted.map(({ ms }) => ms / 1000))],
    end: () => noted.forEach(({ controller }) => controller.abort(new DOMException("The operation timed out.", "TimeoutError"))),
    restore: () => void (AbortSignal.timeout = timeout),
  };
}
