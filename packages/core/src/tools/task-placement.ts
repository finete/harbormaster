// Where a task sits in its type's flow, as agents read it (docs/language.md
// N3, N4, N13): type, stage (label) and phase, plus the Done ending when the
// task was dropped. Pure: `catalog.ts` fetches the task and the type
// definitions through the command API and hands plain values in. Replaces the
// old "board column (plus the awaiting reason)" wording.

import type { Task } from "../contracts/model.js";
import {
  TASK_PHASE_TITLES,
  type TaskOutcome,
  type TaskPhase,
  type TaskTypeDefinition,
  type TaskTypeId,
} from "../contracts/stages.js";

/** A task's placement: ids for machines, labels for the text agents read. */
export interface TaskPlacement {
  /** The task's type id (`development`, `review`, `chat`, a user type). */
  type: TaskTypeId;
  /** The type's label when it is loaded, else the id. */
  typeLabel: string;
  /** The stage id within the type. */
  stageId: string;
  /** The stage's label ("In review"); the stage id when the type no longer loads (docs/automations.md A2). */
  stage: string;
  phase: TaskPhase;
  /** Deploy environment label while in a deploy stage. */
  environment?: string;
  /** How the task ended; only on a Done task. */
  ending?: TaskOutcome;
}

/** Labels of the built-in types, for a task whose type files did not load. */
const BUILTIN_TYPE_LABELS: Readonly<Record<string, string>> = {
  development: "Development",
  review: "Review",
  chat: "Chat",
};

/** The fields of a `Task` a placement reads. */
export type PlacedTask = Pick<
  Task,
  "type" | "stage" | "phase" | "environment" | "outcome"
>;

/**
 * The placement of `task` among the loaded `types`. A task that names a type
 * (or stage) that does not load keeps its stored ids and shows the stage id
 * as its label; fields a not-yet-migrated task lacks fall back to the
 * Development type and the phase title.
 */
export function describePlacement(
  task: PlacedTask,
  types: readonly TaskTypeDefinition[] = [],
): TaskPlacement {
  const typeId = task.type ?? "development";
  const definition = types.find((candidate) => candidate.id === typeId);
  const phase = task.phase ?? "backlog";
  const stageId = task.stage ?? phase;
  const stageDefinition = definition?.stages.find(
    (candidate) => candidate.id === stageId,
  );
  return {
    type: typeId,
    typeLabel:
      definition?.label ??
      (Object.hasOwn(BUILTIN_TYPE_LABELS, typeId)
        ? BUILTIN_TYPE_LABELS[typeId]
        : undefined) ??
      typeId,
    stageId,
    stage:
      stageDefinition?.label ??
      (Object.hasOwn(TASK_PHASE_TITLES, stageId)
        ? TASK_PHASE_TITLES[stageId as TaskPhase]
        : stageId),
    phase,
    ...(task.environment ? { environment: task.environment.label } : {}),
    ...(phase === "done" ? { ending: task.outcome ?? "completed" } : {}),
  };
}

/**
 * `<Type> · <stage> (<Phase>)`: "Development · In review (Waiting)". The
 * phase is left out when the stage carries its name ("Backlog", "Done"); a
 * dropped task reads "Done (dropped)"; a deploy stage names its environment
 * ("Deploying: staging (Waiting)").
 */
export function formatPlacement(placement: TaskPlacement): string {
  const stage = placement.environment
    ? `${placement.stage}: ${placement.environment}`
    : placement.stage;
  const phaseTitle = TASK_PHASE_TITLES[placement.phase];
  const where = stage === phaseTitle ? stage : `${stage} (${phaseTitle})`;
  const ending = placement.ending === "dropped" ? " (dropped)" : "";
  return `${placement.typeLabel} · ${where}${ending}`;
}

/** The structured placement fields tool `details` carry (`type`, `stage`, `phase`, `ending`). */
export function placementDetails(placement: TaskPlacement): {
  type: TaskTypeId;
  stage: string;
  stageId: string;
  phase: TaskPhase;
  environment?: string;
  ending?: TaskOutcome;
} {
  return {
    type: placement.type,
    stage: placement.stage,
    stageId: placement.stageId,
    phase: placement.phase,
    ...(placement.environment ? { environment: placement.environment } : {}),
    ...(placement.ending ? { ending: placement.ending } : {}),
  };
}
