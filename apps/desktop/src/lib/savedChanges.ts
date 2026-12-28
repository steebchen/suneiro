/**
 * Cloud: what the Changes panel says of the changes that Suneiro Cloud saved last, and when it shows neither them nor the files as they
 * are now. Every sentence is here, once. None promises that all of it is saved, or guesses why the files can't be shown.
 */
import type { SavedChanges } from "./api";
import { COMMIT_OFF } from "./cloudPublish";
import { timeOf } from "./taskFailure";

export const SAVED = {
  // When. Exactly one of these is shown (`savedWhen`).
  working: (time: string) => `Saved at ${time}, while the agent is working. Later changes may be missing.`,
  cut: (time: string) => `Saved at ${time}, before the agent had finished. Later changes may be missing.`,
  finished: (time: string) => `Saved at ${time}, after the agent had finished.`,
  earlier: (time: string) => `Saved at ${time}, after an earlier message. Later changes are not in it.`,
  /** Always, while the task lives. */
  notNow: "This is the last saved state. The files in the task can be newer.",
  // Why nothing can be done with them.
  agentWorks: "You can discard or commit changes once the agent has finished and the current files can be shown.",
  noLiveView: "The current files can't be shown right now, so you can't discard or commit changes here.",
  // The patch. What is between backticks is code.
  apply: (commit: string) => `To use it, run \`git apply\` with this patch in your repository, on commit \`${commit}\`.`,
  damaged: "Some characters in these changes could not be read. The patch may not apply.",
  // Nothing to show.
  unread: "The changes can't be shown right now. Try again in a moment.",
  nothingYet: "No changes are saved yet.",
  nothing: "The current files can't be shown right now, and there are no saved changes of this task.",
  noCheckpoints: "The checkpoints can't be shown right now. Try again in a moment.",
  /** An action on the files, not one of a pull request's steps. */
  unconfirmed: "Suneiro Cloud didn't confirm this. Nothing was tried again. Refresh to see the changes before you go on.",
  /** The cloud refused it, and nothing else is off. */
  notCompared: COMMIT_OFF,
};

/** The chat at one moment. */
export type Moment = { running: boolean; turnEnds: number };
/** What the cloud answered, and the chat when it was asked. */
export type Shown = SavedChanges & { asked: Moment };

/**
 * Whether the save is from the turn that runs now, from the middle of one that has ended, from after the last one, or from after an
 * earlier one. The chat goes on while the save stays as it is, so this is asked for again with every turn's start and end. In doubt it
 * is never `working`: a save of an earlier turn must not look like one of the turn that runs. So the chat must have been running when
 * the cloud was asked, too: otherwise the save can be from the middle of a turn that had ended before the one that runs now began.
 */
export function savedWhen({ duringTurn, afterLastTurn, asked }: Shown, now: Moment): "working" | "cut" | "finished" | "earlier" {
  const ended = now.turnEnds - asked.turnEnds;
  if (duringTurn) return asked.running && now.running && afterLastTurn && ended === 0 ? "working" : "cut";
  // The cloud can know a turn's end before the chat does: that end is no later turn's.
  return afterLastTurn && !now.running && ended <= (asked.running ? 1 : 0) ? "finished" : "earlier";
}
export const savedText = (saved: Shown, now: Moment) => SAVED[savedWhen(saved, now)](timeOf(new Date(saved.savedAt)));

/** Bytes that were no text have become this on their way, and Git refuses such a patch as a whole. */
export const isDamaged = (diff: string) => diff.includes("\uFFFD");
export const patchName = (taskId: string) => `suneiro-changes-${taskId.slice(0, 8)}.patch`;

/** Web: hands the text to the browser as a file, made from what is here already. */
export function downloadPatch(taskId: string, diff: string) {
  const url = URL.createObjectURL(new Blob([diff], { type: "text/x-diff" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = patchName(taskId);
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Not at once: some browsers read it only after the click.
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}
