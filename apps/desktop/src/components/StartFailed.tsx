/** Web: a script of the app didn't load, so there is nothing else to show. Needs nothing that could be missing too. */
export function StartFailed() {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-4 px-6 text-center">
      <p role="alert" className="text-lg font-medium">
        Suneiro couldn't start
      </p>
      <button type="button" onClick={() => location.reload()} className="rounded-md bg-accent px-3 py-2 font-medium text-accent-fg">
        Reload
      </button>
    </div>
  );
}
