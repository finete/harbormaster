// What a task workspace shows before its first pane exists (TaskWorkspace):
// nothing yet, the Resume empty state, or the first pane itself. Pure, so
// the empty-state-vs-pane cases (a Done task, the resume in flight, a
// restore racing the board store) are pinned by a table test.

import type { TaskPhase } from "../../../preload/api";

/**
 * - `wait`: show nothing yet (binding not read, or read for a state the
 *   task has since left).
 * - `resume`: a Done task with nothing to run in: the Resume empty state,
 *   kept while a resume is landing.
 * - `create`: create the first pane in `cwd` (a plain shell without one).
 */
export type FirstPane = "wait" | "resume" | "create";

export function firstPane(input: {
  /** The task's state on the board; `undefined` until the board has the task. */
  taskState: TaskPhase | undefined;
  /** The task state the binding was read for; `null` until the first read lands. */
  readFor: TaskPhase | undefined | null;
  /** The worktree that read found, if any. */
  cwd: string | undefined;
}): FirstPane {
  const { taskState, readFor, cwd } = input;
  if (readFor === null) return "wait";
  // A workspace restored at launch can read its binding before the board
  // store fills: a Done task read as "no state" must not get a shell.
  const fresh = taskState !== undefined && readFor === taskState;
  if (fresh) return !cwd && taskState === "done" ? "resume" : "create";
  // Resumed (the board says Working) but the new worktree isn't read yet:
  // keep the Resume empty state, never a shell from the Done read.
  return !cwd && readFor === "done" ? "resume" : "wait";
}

/**
 * Whether the workspace should read the binding again on the next board
 * change: a task already working (In progress or Waiting) was read with no
 * worktree. Core's Start writes the task's new phase before its binding, so
 * a read between the two finds none; the phase does not change again, and
 * the board push Start sends once the binding exists is the only signal
 * left. Without that read the task keeps its plain shell and its agent
 * never starts. A task whose worktree was removed matches too and simply
 * keeps reading.
 */
export function awaitsWorktree(input: {
  taskState: TaskPhase | undefined;
  readFor: TaskPhase | undefined | null;
  cwd: string | undefined;
}): boolean {
  const { taskState, readFor, cwd } = input;
  return (
    !cwd &&
    readFor === taskState &&
    (taskState === "in-progress" || taskState === "waiting")
  );
}
