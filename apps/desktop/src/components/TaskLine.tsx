import clsx from "clsx";
import { MessageCircleQuestion } from "lucide-react";
import { useStore } from "../lib/store";
import { chatInView, openQuestion, useWaiting, type Waiting } from "../lib/web/waiting";

/** Web: one line about a task above every page, with one thing to do. It takes its own place, so it covers nothing. */
export function TaskLine({ says, task, action, onAction, className }: { says: string; task: string; action: string; onAction: () => void; className?: string }) {
  return (
    <div data-task-line className={clsx("flex shrink-0 items-center gap-2 border-b border-warn/50 bg-elevated px-4 py-1.5 text-xs", className)}>
      <MessageCircleQuestion size={14} aria-hidden className="shrink-0 text-warn" />
      <p role="alert" className="flex min-w-0 flex-1 gap-1 max-md:flex-col max-md:gap-0">
        <span className="shrink-0 font-medium">{says}</span>
        <span aria-hidden className="text-muted max-md:hidden">·</span>
        <span className="min-w-0 truncate text-muted">{task}</span>
      </p>
      <button type="button" onClick={onAction} className="shrink-0 rounded-md bg-accent px-2.5 py-1 font-medium text-accent-fg max-md:min-h-10">
        {action}
      </button>
    </div>
  );
}

/** Web: an agent waits for an answer that isn't on the screen. */
export function WaitingLine() {
  const { questions, panel } = useWaiting();
  const inView = useStore(chatInView);
  const elsewhere = questions.filter((q) => q.sessionId !== inView);
  // Beside the chat on a wide screen, over it on a phone.
  if (panel && elsewhere.length < questions.length)
    return (
      <>
        <Line questions={questions} className="md:hidden" />
        <Line questions={elsewhere} className="max-md:hidden" />
      </>
    );
  return <Line questions={elsewhere} />;
}

function Line({ questions, className }: { questions: Waiting[]; className?: string }) {
  if (!questions.length) return null;
  const [oldest] = questions;
  const several = questions.length > 1;
  return (
    <TaskLine
      says={several ? `${questions.length} questions are waiting for your answer` : "The agent is waiting for your answer"}
      task={several ? `Oldest: ${oldest.title}` : oldest.title}
      action="Open"
      onAction={() => openQuestion(oldest)}
      className={className}
    />
  );
}
