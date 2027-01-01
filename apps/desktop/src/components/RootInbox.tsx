import { useState } from "react";
import { ArrowUpRight, ChevronDown, MessageCircleQuestion } from "lucide-react";
import { ROOT_ID } from "../lib/root";
import { readOnlyReason, useStore } from "../lib/store";
import { openQuestion, useWaiting, type Waiting } from "../lib/web/waiting";
import { QuestionCard } from "./QuestionCard";

// Only the original task receives an answer. Neither its text nor its options go to the model.
export function RootInbox() {
  const pending = useWaiting((s) => s.questions).filter((q) => q.workspaceId !== ROOT_ID);
  const [selected, select] = useState<string | null>(null);
  if (!pending.length) return null;
  return <section aria-label="Task questions" className="max-h-[45dvh] shrink-0 overflow-y-auto border-b border-border bg-orange-500/5 px-3 py-1">
    <div className="mx-auto max-w-3xl">
      {pending.map((origin) => {
        const key = JSON.stringify([origin.sessionId, origin.requestId]);
        return <InboxRow key={key} origin={origin} expanded={selected === key} toggle={() => select(selected === key ? null : key)} />;
      })}
    </div>
  </section>;
}

function InboxRow({ origin, expanded, toggle }: { origin: Waiting; expanded: boolean; toggle: () => void }) {
  const {workspaceId, sessionId, requestId, title} = origin;
  const project = useStore((s) => {
    const task = s.workspaces.find((w) => w.id === workspaceId);
    if (!task || readOnlyReason(s, workspaceId) || !s.sessions[workspaceId]?.some((v) => v.id === sessionId)) return null;
    return s.repos.find((repo) => repo.id === task.repoId)?.name;
  });
  const question = useStore((s) => s.views[sessionId]?.questions.find((q) => q.requestId === requestId));
  const permission = useStore((s) => s.views[sessionId]?.permissions.some((p) => p.requestId === requestId && !p.answer));
  if (!project || (!question && !permission)) return null;
  const direct = question && !permission && !question.schema?.["x-suneiro-root"];
  return <div className="border-b border-orange-500/20 last:border-0">
    <div className="flex items-center gap-2">
      <MessageCircleQuestion size={16} className="shrink-0 text-orange-500"/>
      <button className="min-h-12 min-w-0 flex-1 py-1 text-left" aria-expanded={direct ? expanded : undefined} onClick={direct ? toggle : () => openQuestion(origin)}>
        <span className="block truncate text-xs text-muted">{project} / {title}</span>
        <span className="flex items-center gap-1 text-sm font-medium">{direct ? "Needs your answer" : "Review in task"}{direct && <ChevronDown size={14}/>}</span>
      </button>
      <button className="min-h-10 px-2 text-xs text-muted hover:text-fg" aria-label={"Open task: " + title} onClick={() => openQuestion(origin)}><ArrowUpRight size={16}/></button>
    </div>
    {direct && expanded && <QuestionCard sessionId={sessionId} question={question} />}
  </div>;
}
