import { type FormEvent, type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import clsx from "clsx";
import { ArrowLeft, Loader2, Pause, Pencil, Play, Plus, RotateCw, Trash2 } from "lucide-react";
import type { ScheduleLimits } from "../lib/schedule";
import { actions, toast, useStore } from "../lib/store";
import { browserZone, minutes, pausedWords, type Preview, runWords, type Schedule, type ScheduleInput, scheduleProblem, type ScheduleRun, schedules, timeIn, type When } from "../lib/web/schedules";
import { webButton, WebPage, webPrimary } from "./WebBilling";

/** Web: tasks that Suneiro Cloud starts at set times: the list, one of them with its runs, and the form. The service works out every time and number. */

const inMinutes = (seconds: number) => {
  const count = Math.round(seconds / 60);
  return `${count} ${count === 1 ? "minute" : "minutes"}`;
};
const NONE: ScheduleLimits = {};
const useLimits = () => useStore((s) => s.scheduleLimits) ?? NONE;
const toList = () => actions.openSchedules();
const input = "w-full rounded-md border border-border bg-bg px-2.5 py-1.5 outline-none focus:border-accent max-md:min-h-10 max-md:text-base";

const Alert = ({ children }: { children: ReactNode }) => <p role="alert" className="text-danger">{children}</p>;
const Loading = () => (
  <p role="status" className="flex items-center gap-2 text-muted">
    <Loader2 size={13} className="animate-spin" /> Loading…
  </p>
);

/** Reads at once, again after `again()`, every 30 seconds while the page is looked at, and when the user comes back to it. */
function useRead<T>(read: () => Promise<T>, limits: ScheduleLimits) {
  const [value, setValue] = useState<T | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const asked = useRef(0);
  const again = useCallback(async () => {
    const mine = ++asked.current;
    try {
      const answer = await read();
      if (mine !== asked.current) return;
      setValue(answer);
      setProblem(null);
    } catch (e) {
      if (mine === asked.current) setProblem(scheduleProblem(e, limits, true));
    }
  }, [read, limits]);
  useEffect(() => {
    void again();
    const look = () => document.visibilityState === "visible" && void again();
    const timer = setInterval(look, 30_000);
    window.addEventListener("focus", look);
    return () => {
      asked.current++;
      clearInterval(timer);
      window.removeEventListener("focus", look);
    };
  }, [again]);
  return { value, problem, again };
}

export function SchedulesPage() {
  const offered = useStore((s) => s.scheduleLimits !== null);
  const known = useStore((s) => Object.keys(s.cloudFeatures).length > 0);
  const id = useStore((s) => s.openSchedule);
  /** "new", or the one that is changed. */
  const [form, setForm] = useState<"new" | Schedule | null>(null);
  useEffect(() => setForm(null), [id]);
  const done = useCallback(() => setForm(null), []);
  return (
    <WebPage title="Schedules">
      {!offered ? known ? <p className="text-muted">Schedules aren't available for your account.</p> : <Loading /> : form ? <ScheduleForm of={form === "new" ? null : form} onClose={done} /> : id ? <OneSchedule key={id} id={id} onEdit={setForm} /> : <ScheduleList onNew={() => setForm("new")} onEdit={setForm} />}
    </WebPage>
  );
}

function ScheduleList({ onNew, onEdit }: { onNew: () => void; onEdit: (schedule: Schedule) => void }) {
  const limits = useLimits();
  const { value, problem, again } = useRead(schedules.list, limits);
  const [ended, setEnded] = useState(false);
  const all = value?.schedules ?? [];
  const parts: [string | null, Schedule[]][] = [[null, all.filter((s) => s.status === "active")], ["Paused", all.filter((s) => s.status === "paused")], ...(ended ? ([["Ended", all.filter((s) => s.status === "ended")]] as [string, Schedule[]][]) : [])];
  const over = all.filter((s) => s.status === "ended").length;
  const used = value && limits.runsPerDay && value.runsToday >= limits.runsPerDay;
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-3">
        <p className="min-w-0 flex-1 basis-60 text-muted">
          {!value ? "" : used ? `All ${limits.runsPerDay} runs of today are used. The next ones start after ${new Date(value.dayEndsAt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}.` : limits.runsPerDay ? `Runs use your plan: ${value.runsToday} of ${limits.runsPerDay} today.` : value.runsToday ? `Runs use your plan: ${value.runsToday} today.` : "Runs use your plan."}
        </p>
        <button type="button" onClick={onNew} className={webPrimary}>
          <Plus size={12} /> New schedule
        </button>
      </div>
      {limits.places === 1 && all.length > 0 && <OnePlace limits={limits} />}
      {problem && (
        <div className="space-y-2">
          <Alert>{problem}</Alert>
          <button type="button" onClick={() => void again()} className={webButton}>
            <RotateCw size={12} /> Try again
          </button>
        </div>
      )}
      {!value && !problem && <Loading />}
      {value && all.length === 0 && (
        <div className="space-y-2 rounded-lg border border-border px-4 py-8 text-center">
          <p className="text-[15px] font-semibold">Nothing scheduled yet</p>
          <p className="text-muted">Let a task run at a set time, for example every weekday at 9. It starts in the cloud, also when your computer is off.</p>
        </div>
      )}
      {parts.map(
        ([title, list]) =>
          list.length > 0 && (
            <section key={title ?? ""} className="space-y-2">
              {title && <h2 className="font-semibold text-muted">{title}</h2>}
              <ul className="divide-y divide-border rounded-lg border border-border">
                {list.map((s) => (
                  <li key={s.id} data-schedule={s.id} className="space-y-2 px-4 py-3">
                    <button type="button" onClick={() => actions.openSchedules(s.id)} className="block max-w-full text-left text-[13px] font-medium wrap-anywhere hover:underline">
                      {s.name}
                    </button>
                    <Facts schedule={s} limits={limits} />
                    <Controls schedule={s} onEdit={onEdit} onChanged={again} />
                  </li>
                ))}
              </ul>
            </section>
          ),
      )}
      {over > 0 && !ended && (
        <button type="button" onClick={() => setEnded(true)} className={webButton}>
          Show ended ({over})
        </button>
      )}
    </div>
  );
}

const OnePlace = ({ limits }: { limits: ScheduleLimits }) => (
  <p className="text-muted">
    Your plan runs one task at a time. While a scheduled run works{limits.runMinutes ? `, for up to ${limits.runMinutes} minutes` : ""}, you can't start another task. If you are working, the run waits{limits.waitMinutes ? `, at most ${limits.waitMinutes} minutes` : ""}.
  </p>
);

function Facts({ schedule: s, limits }: { schedule: Schedule; limits: ScheduleLimits }) {
  const other = s.timeZone !== browserZone();
  return (
    <div className="space-y-0.5 text-muted">
      <p className="wrap-anywhere">
        {s.repository}
        {s.branch ? ` · ${s.branch}` : ""} · {s.words}
        {other ? ` (${s.timeZone})` : ""}
      </p>
      {s.status === "active" && s.nextAt && <p>Next: {timeIn(s.nextAt, s.timeZone)}</p>}
      {s.status === "paused" && <p className="text-warn">{pausedWords(s.code, limits)}</p>}
      <p>Last run: {s.lastRun ? `${timeIn(s.lastRun.startedAt ?? s.lastRun.plannedAt, s.timeZone)} · ${runWords(s.lastRun, limits)}` : "none yet"}</p>
    </div>
  );
}

function Controls({ schedule: s, onEdit, onChanged }: { schedule: Schedule; onEdit: (schedule: Schedule) => void; onChanged: () => Promise<void> }) {
  const limits = useLimits();
  const [busy, setBusy] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const run = async (what: string, go: () => Promise<string | null>) => {
    if (busy) return;
    setBusy(what);
    setProblem(null);
    try {
      const said = await go();
      if (said) toast(said, "info");
    } catch (e) {
      setProblem(scheduleProblem(e, limits));
    }
    await onChanged();
    setBusy(null);
  };
  const button = (what: string, icon: ReactNode, label: string, go: () => void) => (
    <button type="button" disabled={busy !== null} aria-label={`${label}: ${s.name}`} onClick={go} className={webButton}>
      {busy === what ? <Loader2 size={12} className="animate-spin" /> : icon} {label}
    </button>
  );
  // While the service has paused it, only the user's Resume goes on.
  const mayRun = s.status === "active" || (s.status === "paused" && s.code === "user");
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        {mayRun && button("run", <Play size={12} />, "Run now", () => void run("run", async () => ((await schedules.runNow(s.id)).status === "waiting" ? "Waiting for a free place." : "Started.")))}
        {s.status === "active" && button("pause", <Pause size={12} />, "Pause", () => void run("pause", async () => (await schedules.save(s, { paused: true }), "Paused. Nothing runs until you resume.")))}
        {s.status === "paused" && button("resume", <Play size={12} />, "Resume", () => void run("resume", async () => { const { nextAt } = await schedules.save(s, { paused: false }); return nextAt ? `Resumed. Next run: ${timeIn(nextAt, s.timeZone)}.` : "Resumed."; }))}
        {s.status !== "ended" && button("edit", <Pencil size={12} />, "Edit", () => onEdit(s))}
        {!asking && button("delete", <Trash2 size={12} />, "Delete", () => setAsking(true))}
      </div>
      {asking && (
        <div role="group" aria-label={`Delete ${s.name}`} className="flex flex-wrap items-center gap-2 rounded-md border border-border px-3 py-2">
          <p className="min-w-0 flex-1 basis-52">Delete this schedule? It won't run again. Its tasks stay.</p>
          <button type="button" disabled={busy !== null} onClick={() => void run("delete", async () => { await schedules.remove(s.id); toList(); return "Deleted."; })} className={clsx(webButton, "text-danger")}>
            {busy === "delete" && <Loader2 size={12} className="animate-spin" />} Delete schedule
          </button>
          <button type="button" disabled={busy !== null} onClick={() => setAsking(false)} className={webButton}>
            Cancel
          </button>
        </div>
      )}
      {problem && <Alert>{problem}</Alert>}
    </div>
  );
}

function OneSchedule({ id, onEdit }: { id: string; onEdit: (schedule: Schedule) => void }) {
  const limits = useLimits();
  const read = useCallback(() => schedules.one(id), [id]);
  const { value, problem, again } = useRead(read, limits);
  /** Older runs than those of the first page. */
  const [more, setMore] = useState<{ runs: ScheduleRun[]; cursor: string | null } | null>(null);
  const [reading, setReading] = useState(false);
  const cursor = more ? more.cursor : value?.nextCursor;
  const older = async () => {
    setReading(true);
    try {
      const page = await schedules.one(id, cursor!);
      setMore({ runs: [...(more?.runs ?? []), ...page.runs], cursor: page.nextCursor ?? null });
    } catch (e) {
      toast(scheduleProblem(e, limits, true));
    }
    setReading(false);
  };
  const runs = [...new Map([...(more?.runs ?? []), ...(value?.runs ?? [])].map((run) => [run.id, run])).values()].sort((a, b) => Date.parse(b.plannedAt) - Date.parse(a.plannedAt));
  const s = value?.schedule;
  return (
    <div className="space-y-6">
      <button type="button" onClick={toList} className={webButton}>
        <ArrowLeft size={12} /> All schedules
      </button>
      {problem && (
        <div className="space-y-2">
          <Alert>{problem}</Alert>
          <button type="button" onClick={() => void again()} className={webButton}>
            <RotateCw size={12} /> Try again
          </button>
        </div>
      )}
      {!s && !problem && <Loading />}
      {s && (
        <>
          <section className="space-y-3">
            <h2 className="text-[15px] font-semibold wrap-anywhere">{s.name}</h2>
            <Facts schedule={s} limits={limits} />
            <Controls schedule={s} onEdit={onEdit} onChanged={again} />
            <p className="text-muted">Each run: {s.run.kind === "same" ? "the same task, continued" : "a new task"}{s.until ? ` · until ${new Date(`${s.until.slice(0, 10)}T12:00:00Z`).toLocaleDateString(undefined, { dateStyle: "medium", timeZone: "UTC" })}` : ""}</p>
            <div aria-label="Task" className="selectable max-h-56 overflow-y-auto rounded-md border border-border bg-bg px-3 py-2 text-[12.5px] whitespace-pre-wrap wrap-anywhere">{s.prompt}</div>
          </section>
          <section className="space-y-2">
            <h2 className="text-[15px] font-semibold">Runs</h2>
            {runs.length === 0 ? (
              <p className="text-muted">No run yet.</p>
            ) : (
              <ul aria-label="Runs" className="divide-y divide-border rounded-lg border border-border">
                {runs.map((run) => (
                  <RunRow key={run.id} run={run} timeZone={s.timeZone} limits={limits} />
                ))}
              </ul>
            )}
            {cursor && (
              <button type="button" disabled={reading} onClick={() => void older()} className={webButton}>
                {reading && <Loader2 size={12} className="animate-spin" />} Show older runs
              </button>
            )}
            {value.month && <p className="text-muted">{value.month.runs} {value.month.runs === 1 ? "run" : "runs"}, {inMinutes(value.month.seconds)} this month. Included in your plan.</p>}
          </section>
        </>
      )}
    </div>
  );
}

function RunRow({ run, timeZone, limits }: { run: ScheduleRun; timeZone: string; limits: ScheduleLimits }) {
  const words = runWords(run, limits);
  return (
    <li data-run={run.status} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-4 py-2.5">
      <span className="shrink-0 text-muted">{timeIn(run.startedAt ?? run.plannedAt, timeZone)}</span>
      <span className="min-w-0 flex-1 basis-40 wrap-anywhere">
        {run.taskId && !run.taskGone ? (
          <button type="button" onClick={() => actions.openChat(run.taskId!, run.taskId!)} title="Open this task" className="text-left font-medium text-accent underline-offset-2 hover:underline">
            {words}
          </button>
        ) : (
          words
        )}
        {run.late && <span className="text-muted"> · late, planned for {timeIn(run.plannedAt, timeZone)}</span>}
        {run.posted && <span className="text-muted"> · Posted to Root</span>}
      </span>
      <span className="shrink-0 text-muted">{minutes(run.seconds)}</span>
    </li>
  );
}

// ---- New and edit ----

/** `kept`: a time that this form has no fields for stays as it is. */
type Kind = "once" | "every" | "daily" | "weekdays" | "cron" | "kept";
const WEEKDAYS = "1,2,3,4,5";
type Fields = { name: string; repositoryId: string; prompt: string; kind: Kind; at: string; hours: string; time: string; line: string; timeZone: string; until: string; run: "new" | "same" };

function kindOf(when: When): Kind {
  if (when.kind !== "daily") return when.kind;
  return !when.days || when.days.length === 7 ? "daily" : [...when.days].sort().join() === WEEKDAYS ? "weekdays" : "kept";
}
function fieldsOf(of: Schedule | null, repositoryId: string): Fields {
  const when = of?.when;
  return {
    name: of?.name ?? "", repositoryId: of?.repositoryId ?? repositoryId, prompt: of?.prompt ?? "", kind: when ? kindOf(when) : "weekdays",
    at: when?.kind === "once" ? when.at : "", hours: when?.kind === "every" ? String(when.hours) : "3", time: when?.kind === "daily" ? when.time : when?.kind === "every" && when.from ? when.from : "09:00",
    line: when?.kind === "cron" ? when.line : "", timeZone: of?.timeZone ?? browserZone(), until: of?.until?.slice(0, 10) ?? "", run: of?.run.kind ?? "new",
  };
}
/** Null: something is still missing. */
function whenOf(f: Fields, of: Schedule | null): When | null {
  if (f.kind === "kept") return of!.when;
  if (f.kind === "once") return f.at ? { kind: "once", at: f.at.slice(0, 16) } : null;
  if (f.kind === "cron") return f.line.trim() ? { kind: "cron", line: f.line.trim() } : null;
  if (!f.time) return null;
  if (f.kind === "every") return Number(f.hours) >= 1 ? { kind: "every", hours: Math.round(Number(f.hours)), from: f.time } : null;
  return { kind: "daily", time: f.time, ...(f.kind === "weekdays" ? { days: [1, 2, 3, 4, 5] } : {}) };
}
function inputOf(f: Fields, when: When): ScheduleInput {
  return { ...(f.name.trim() ? { name: f.name.trim() } : {}), repositoryId: f.repositoryId, prompt: f.prompt.trim(), when, timeZone: f.timeZone, until: f.kind === "once" ? null : f.until || null, run: { kind: f.run } };
}
const zones = () => {
  const all: string[] = (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.("timeZone") ?? [];
  return [...new Set([browserZone(), "UTC", ...all])];
};

function Field({ label, children }: { label: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="block font-medium">{label}</label>
      {children(id)}
    </div>
  );
}

function ScheduleForm({ of, onClose }: { of: Schedule | null; onClose: () => void }) {
  const limits = useLimits();
  const repos = useStore((s) => s.repos);
  const open = repos.filter((r) => !r.unavailable);
  const [f, setF] = useState(() => fieldsOf(of, open[0]?.id ?? ""));
  const [preview, setPreview] = useState<Preview | null>(null);
  const [wrong, setWrong] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (more: Partial<Fields>) => (setF((before) => ({ ...before, ...more })), setProblem(null));
  const when = whenOf(f, of);
  const asked = JSON.stringify([when, f.timeZone, f.until]);
  useEffect(() => {
    setWrong(null);
    setPreview(null);
    const [time, timeZone, until] = JSON.parse(asked) as [When | null, string, string];
    if (!time) return;
    let last = true;
    const timer = setTimeout(() => {
      schedules.preview(time, timeZone, time.kind === "once" ? null : until).then((answer) => last && setPreview(answer), (e) => last && setWrong(scheduleProblem(e, limits)));
    }, 300);
    return () => {
      last = false;
      clearTimeout(timer);
    };
  }, [asked, limits]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !when || !f.prompt.trim() || !f.repositoryId) return;
    setBusy(true);
    setProblem(null);
    const now = inputOf(f, when);
    try {
      if (of) {
        // Only what the user changed: what this form doesn't show, such as the model, stays.
        const was = fieldsOf(of, "");
        const before = inputOf(was, whenOf(was, of) ?? of.when);
        const changed = Object.fromEntries(Object.entries(now).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(before[key as keyof ScheduleInput])));
        if (Object.keys(changed).length) await schedules.save(of, changed);
        toast("Saved.", "info");
      } else {
        const { until, ...rest } = now;
        const made = await schedules.create({ ...rest, ...(until ? { until } : {}) });
        toast(made.nextAt ? `Schedule created. First run: ${timeIn(made.nextAt, made.timeZone)}.` : "Schedule created.", "info");
        actions.openSchedules(made.id);
      }
      onClose();
    } catch (error) {
      setProblem(scheduleProblem(error, limits));
      setBusy(false);
    }
  };

  return (
    <form onSubmit={(e) => void submit(e)} aria-label={of ? "Edit schedule" : "New schedule"} className="space-y-5">
      <h2 className="text-[15px] font-semibold">{of ? "Edit schedule" : "New schedule"}</h2>
      <Field label="Repository (its default branch)">
        {(id) => (
          <select id={id} value={f.repositoryId} onChange={(e) => set({ repositoryId: e.target.value })} className={input}>
            {of && !open.some((r) => r.id === of.repositoryId) && <option value={of.repositoryId}>{of.repository}</option>}
            {open.map((r) => (
              <option key={r.id} value={r.id}>{r.name}</option>
            ))}
          </select>
        )}
      </Field>
      <Field label="What should it do?">
        {(id) => <textarea id={id} rows={5} required value={f.prompt} onChange={(e) => set({ prompt: e.target.value })} placeholder="Check the failing CI runs on the default branch. Say which test fails and why. Don't change code." className={input} />}
      </Field>
      <div className="grid gap-5 md:grid-cols-2">
        <Field label="When">
          {(id) => (
            <select id={id} value={f.kind} onChange={(e) => set({ kind: e.target.value as Kind })} className={input}>
              <option value="once">Once</option>
              <option value="every">Every few hours</option>
              <option value="daily">Every day</option>
              <option value="weekdays">Weekdays</option>
              <option value="cron">Cron</option>
              {of && kindOf(of.when) === "kept" && <option value="kept">As now: {of.words}</option>}
            </select>
          )}
        </Field>
        {f.kind === "once" && <Field label="Date and time">{(id) => <input id={id} type="datetime-local" value={f.at} onChange={(e) => set({ at: e.target.value })} className={input} />}</Field>}
        {f.kind === "every" && <Field label="Hours between two runs">{(id) => <input id={id} type="number" min={1} max={720} value={f.hours} onChange={(e) => set({ hours: e.target.value })} className={input} />}</Field>}
        {["every", "daily", "weekdays"].includes(f.kind) && <Field label={f.kind === "every" ? "Starting at" : "Time"}>{(id) => <input id={id} type="time" value={f.time} onChange={(e) => set({ time: e.target.value })} className={input} />}</Field>}
        {f.kind === "cron" && <Field label="Cron line">{(id) => <input id={id} value={f.line} onChange={(e) => set({ line: e.target.value })} placeholder="0 9 * * 1-5" spellCheck={false} className={clsx(input, "font-mono")} />}</Field>}
        <Field label="Time zone">
          {(id) => (
            <select id={id} value={f.timeZone} onChange={(e) => set({ timeZone: e.target.value })} className={input}>
              {[...new Set([f.timeZone, ...zones()])].map((name) => (
                <option key={name} value={name}>{name}</option>
              ))}
            </select>
          )}
        </Field>
        {f.kind !== "once" && <Field label="Until (empty: no end)">{(id) => <input id={id} type="date" value={f.until} onChange={(e) => set({ until: e.target.value })} className={input} />}</Field>}
      </div>
      <p role="status" data-preview className={wrong ? "text-danger" : "text-muted"}>
        {wrong ?? (preview ? `Next runs: ${preview.next.map((n) => timeIn(n, f.timeZone)).join(" · ")}` : when ? "Next runs: …" : "Choose a time.")}
      </p>
      <fieldset className="space-y-2">
        <legend className="mb-1.5 font-medium">Each run</legend>
        {([["new", "A new task"], ["same", "The same task, continued"]] as const).map(([value, label]) => (
          <label key={value} className="flex items-center gap-2 max-md:min-h-10">
            <input type="radio" name="run" checked={f.run === value} onChange={() => set({ run: value })} /> {label}
          </label>
        ))}
        {f.run === "same" && <p className="text-muted">Its first run makes the task. It keeps its files and its conversation, doesn't get new code by itself, and gets slower over time.</p>}
      </fieldset>
      <Field label="Name (optional)">{(id) => <input id={id} value={f.name} onChange={(e) => set({ name: e.target.value })} maxLength={80} className={input} />}</Field>
      <p className="text-muted">
        Each run starts by itself{limits.runMinutes ? `, uses your plan and works for at most ${limits.runMinutes} minutes` : " and uses your plan"}. It runs also when you are signed out, until you pause or delete it{limits.awayDays ? `, or until you haven't opened Suneiro for ${limits.awayDays} days` : ""}.
      </p>
      {limits.places === 1 && <OnePlace limits={limits} />}
      {problem && <Alert>{problem}</Alert>}
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={busy || !when || !f.prompt.trim() || !f.repositoryId} className={clsx(webPrimary, "disabled:opacity-50")}>
          {busy && <Loader2 size={12} className="animate-spin" />} {of ? "Save" : "Create schedule"}
        </button>
        <button type="button" onClick={onClose} disabled={busy} className={webButton}>
          Cancel
        </button>
      </div>
    </form>
  );
}
