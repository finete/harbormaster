// Phase / stage / type helpers shared by the board, the sidebar, the inbox
// and the task verbs (docs/language.md N4, N12; docs/automations.md "UI").
// Pure and free of React/`window`, so the board view model, the Move to…
// dialog model and the chip labels are unit-testable under plain vitest.
//
// A task carries `phase` / `type` / `stage` (core's load-time migration fills
// them); the legacy `state` is dual-written beside them for older builds.
// Reading through `taskPhase` keeps a task that only has `state` (an older
// snapshot, a test fixture) working instead of falling off the board.
// The phase / type / stage rules themselves are core's pure engines,
// imported here (as task-tree.ts is) rather than copied.
import {
  TASK_PHASE_TITLES,
  TASK_PHASES,
} from "@harbormaster/core/dist/contracts/stages.js";
import {
  findStage,
  findTaskType,
  firstStageOfPhase as firstStageOfPhaseIn,
  stageLabelIn,
} from "@harbormaster/core/dist/engines/task-types.js";
import { phaseOfLegacyState } from "@harbormaster/core/dist/utilities/legacy-task-state.js";
import type {
  BoardColumn,
  StageDefinition,
  Task,
  TaskPhase,
  TaskTypeDefinition,
} from "../../../preload/api";

export { TASK_PHASE_TITLES, TASK_PHASES };

/** A Done task that ended as dropped (the only ending that shows a chip). */
export function isDroppedTask(
  task: Pick<Task, "outcome" | "phase" | "state">,
): boolean {
  return taskPhase(task) === "done" && task.outcome === "dropped";
}

/** The id of the built-in type new tasks default to. */
export const DEFAULT_TYPE_ID = "development";

/** Maps a phase id or a legacy state id to a phase; `undefined` for anything else. */
export function toPhase(value: string | undefined): TaskPhase | undefined {
  if (value === undefined) return undefined;
  if ((TASK_PHASES as readonly string[]).includes(value)) {
    return value as TaskPhase;
  }
  return phaseOfLegacyState(value);
}

/** The task's phase: `phase`, else the legacy `state` mapped (never throws on an unknown value: it reads as In progress). */
export function taskPhase(task: {
  phase?: TaskPhase | undefined;
  state?: string | undefined;
}): TaskPhase {
  return toPhase(task.phase) ?? toPhase(task.state) ?? "in-progress";
}

/** The column's id: the phase (All tasks) or the stage id (a type's view); legacy columns carry only `state`. */
export function columnId(
  column: Pick<BoardColumn, "id" | "phase" | "stageId"> & { state?: string },
): string {
  return (
    column.id ??
    column.stageId ??
    column.phase ??
    toPhase(column.state) ??
    column.state ??
    ""
  );
}

/** The phase a column belongs to: its own, else the one its id names. */
export function columnPhase(
  column: Pick<BoardColumn, "id" | "phase" | "stageId"> & { state?: string },
): TaskPhase {
  return (
    toPhase(column.phase) ??
    toPhase(column.id) ??
    toPhase(column.state) ??
    "in-progress"
  );
}

/** `in-review` → "In review" (also rule ids, `a.b-c` → "A b c"): the fallback label of an id. */
export function humanizeStageId(id: string): string {
  const spaced = id.replace(/[-_.]+/g, " ").trim();
  if (!spaced) return id;
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** The task's type id (`development` when unset). */
export function taskTypeId(task: Pick<Task, "type">): string {
  return task.type ?? DEFAULT_TYPE_ID;
}

/** The type definition a task belongs to, if loaded. */
export function typeOf(
  types: readonly TaskTypeDefinition[],
  typeId: string | undefined,
): TaskTypeDefinition | undefined {
  return findTaskType(types, typeId ?? DEFAULT_TYPE_ID);
}

/** A stage of `type` by id. */
export function stageOf(
  type: TaskTypeDefinition | undefined,
  stageId: string | undefined,
): StageDefinition | undefined {
  return findStage(type, stageId);
}

/**
 * The first stage of `phase` in a type: where a drop on a phase column
 * (All tasks) and Start land. A phase id that is itself a stage id of the
 * type wins (in the built-in types `backlog`, `in-progress` and `done` are).
 */
export function firstStageOfPhase(
  type: TaskTypeDefinition | undefined,
  phase: TaskPhase,
): StageDefinition | undefined {
  if (!type) return undefined;
  // The same resolution as core's moveTask (A7): a real stage id first.
  return findStage(type, phase) ?? firstStageOfPhaseIn(type, phase);
}

/**
 * The stage id a move into `phase` uses for a task of `typeId`: the type's
 * first stage of the phase, else the phase id itself (core resolves a phase
 * id the same way when the type is unknown to it).
 */
export function stageIdForPhase(
  types: readonly TaskTypeDefinition[],
  typeId: string | undefined,
  phase: TaskPhase,
): string {
  return firstStageOfPhase(typeOf(types, typeId), phase)?.id ?? phase;
}

/**
 * A task's stage label: the type's own label for the stage, else the id
 * humanized ("waiting-on-reply" → "Waiting on reply"). A Deploying task adds
 * its environment ("Deploying · staging").
 */
export function stageLabel(
  task: Pick<Task, "stage" | "type" | "environment" | "phase" | "state">,
  types: readonly TaskTypeDefinition[] = [],
): string {
  const phase = taskPhase(task);
  const stageId = task.stage;
  if (stageId === undefined) return TASK_PHASE_TITLES[phase];
  const known = stageLabelIn(types, taskTypeId(task), stageId);
  const label = known === stageId ? humanizeStageId(stageId) : known;
  return task.environment?.label
    ? `${label} \u00b7 ${task.environment.label}`
    : label;
}
