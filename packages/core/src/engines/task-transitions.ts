// Engine: stateless board-transition rules over phases (docs/automations.md
// A5: allowed phase transitions are today's state transitions renamed).
// Shared by the Manager and the automations runtime; no I/O, no session
// state: pure business rule, which is exactly what makes it an Engine
// rather than Manager logic.

import type { TaskPhase } from "../contracts/stages.js";

const ALLOWED_TRANSITIONS: Record<TaskPhase, readonly TaskPhase[]> = {
  backlog: ["in-progress", "done"], // done from backlog = discarding a parked idea
  "in-progress": ["backlog", "waiting", "done"],
  waiting: ["in-progress", "done"],
  done: ["in-progress"],
};

export function isAllowedTransition(from: TaskPhase, to: TaskPhase): boolean {
  if (from === to) return true;
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export function assertAllowedTransition(from: TaskPhase, to: TaskPhase): void {
  if (!isAllowedTransition(from, to)) {
    throw new Error(`Cannot move a task from "${from}" to "${to}"`);
  }
}

/**
 * pi-home's `developmentDisposition`: merged work deploying is historical:
 * sending it back to In progress would re-enter the pipeline at its first
 * environment on the next refresh (the merged PR is still merged).
 * Continuing it requires a follow-up task. `deploying` = the task is in a
 * stage with the `deploy` behavior (it carries a deploy `environment`).
 */
export function assertMayReturnToInProgress(
  from: TaskPhase,
  deploying: boolean,
  to: TaskPhase,
): void {
  if (from === "waiting" && deploying && to === "in-progress") {
    throw new Error(
      "A task that is deploying cannot return to In progress (its PR is already merged); create a follow-up task instead",
    );
  }
}
