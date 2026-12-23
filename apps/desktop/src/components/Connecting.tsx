/** Web: Suneiro Cloud hasn't answered yet, so it isn't known what to show. */
export function Connecting() {
  return (
    <div className="flex h-full items-center justify-center px-6 text-center">
      <p role="status" className="text-muted">
        Connecting to Suneiro Cloud…
      </p>
    </div>
  );
}
