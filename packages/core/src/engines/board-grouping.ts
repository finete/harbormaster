// Engine: stateless board-grouping rules (docs/automations.md A14). Used by
// the Manager; no I/O, no session state: a pure projection of the task list
// into the columns of a board view (docs/language.md C4, C5):
//
// - All tasks: the four phase columns; inside a column, tasks whose stage
//   is not the phase's plain default sit under a stage heading with their
//   type tag (as Awaiting grouped by kind before), then by repository.
// - One type: one column per stage of the type; groups by repository (a
//   deploy stage: by environment, then repository).

import type { BoardColumn, BoardGroup, Task } from "../contracts/model.js";
import type { BoardView, TaskTypeDefinition } from "../contracts/stages.js";
import { TASK_PHASE_TITLES, TASK_PHASES } from "../contracts/stages.js";
import { findTaskType, typeTag } from "./task-types.js";

function repoShortName(repositoryId: string): string {
  const segments = repositoryId.split("/").filter(Boolean);
  return segments[segments.length - 1] ?? repositoryId;
}

function sortByStateChangedAt(tasks: Task[]): Task[] {
  return [...tasks].sort((a, b) =>
    a.stateChangedAt.localeCompare(b.stateChangedAt),
  );
}

/** Whether the stage is the phase's plain stage (`backlog`, `in-progress`, `done`): no heading in All tasks. */
function isPlainStage(task: Task): boolean {
  return task.stage === task.phase;
}

interface StageBucket {
  /** Sort precedence: type order, stage index, environment label. */
  order: [number, number, string];
  typeId: string;
  typeLabel: string;
  stageId: string;
  primaryLabel: string;
  key: string;
  tasks: Task[];
}

function stageBucketFor(
  task: Task,
  types: readonly TaskTypeDefinition[],
): Omit<StageBucket, "tasks"> {
  const type = findTaskType(types, task.type);
  const typeIndex = type ? types.indexOf(type) : types.length;
  const stageIndex = type
    ? type.stages.findIndex((stage) => stage.id === task.stage)
    : -1;
  const stage = stageIndex >= 0 ? type?.stages[stageIndex] : undefined;
  const stageLabel = stage?.label ?? task.stage;
  const environment = task.environment;
  return {
    order: [
      typeIndex,
      stageIndex >= 0 ? stageIndex : Number.MAX_SAFE_INTEGER,
      environment?.label ?? "",
    ],
    typeId: task.type,
    typeLabel: type ? typeTag(type) : task.type,
    stageId: task.stage,
    primaryLabel: environment
      ? `${stageLabel} · ${environment.label}`
      : stageLabel,
    key: `${task.type}/${task.stage}${environment ? `/${environment.id}` : ""}`,
  };
}

/** The columns of `view` over `tasks` (any phase, any type; the view filters). */
export function buildBoardColumns(
  tasks: readonly Task[],
  types: readonly TaskTypeDefinition[],
  view: BoardView = { kind: "all" },
): BoardColumn[] {
  if (view.kind === "type") return typeViewColumns(tasks, types, view.typeId);
  return TASK_PHASES.map((phase) => ({
    id: phase,
    phase,
    title: TASK_PHASE_TITLES[phase],
    groups: groupPhaseColumn(
      tasks.filter((task) => task.phase === phase),
      types,
    ),
  }));
}

/** One All tasks column: plain-stage tasks by repository first, then one stage group per (type, stage[, environment]), each by repository. */
export function groupPhaseColumn(
  tasks: Task[],
  types: readonly TaskTypeDefinition[],
): BoardGroup[] {
  const plain: Task[] = [];
  const buckets = new Map<string, StageBucket>();
  for (const task of tasks) {
    if (isPlainStage(task)) {
      plain.push(task);
      continue;
    }
    const bucket = stageBucketFor(task, types);
    const existing = buckets.get(bucket.key);
    if (existing) existing.tasks.push(task);
    else buckets.set(bucket.key, { ...bucket, tasks: [task] });
  }

  const groups = groupByRepository(plain);
  const ordered = [...buckets.values()].sort(
    (a, b) =>
      a.order[0] - b.order[0] ||
      a.order[1] - b.order[1] ||
      a.order[2].localeCompare(b.order[2]) ||
      a.key.localeCompare(b.key),
  );
  for (const bucket of ordered) {
    for (const repoGroup of groupByRepository(bucket.tasks)) {
      groups.push({
        id: `${bucket.key}::${repoGroup.id}`,
        stageId: bucket.stageId,
        typeId: bucket.typeId,
        typeLabel: bucket.typeLabel,
        primaryLabel: bucket.primaryLabel,
        ...(repoGroup.repoLabel !== undefined
          ? { repoLabel: repoGroup.repoLabel }
          : {}),
        tasks: repoGroup.tasks,
      });
    }
  }
  return groups;
}

function typeViewColumns(
  tasks: readonly Task[],
  types: readonly TaskTypeDefinition[],
  typeId: string,
): BoardColumn[] {
  const type = findTaskType(types, typeId);
  if (!type) return [];
  const byStage = new Map<string, Task[]>(
    type.stages.map((stage) => [stage.id, []]),
  );
  for (const task of tasks) {
    if (task.type !== typeId) continue;
    // A task on a stage the type no longer has sits with its phase's first stage.
    const stage =
      type.stages.find((item) => item.id === task.stage) ??
      type.stages.find((item) => item.phase === task.phase) ??
      type.stages[0];
    if (stage) byStage.get(stage.id)?.push(task);
  }
  return type.stages.map((stage) => ({
    id: stage.id,
    phase: stage.phase,
    stageId: stage.id,
    title: stage.label,
    groups: groupStageColumn(byStage.get(stage.id) ?? []),
  }));
}

/** A type view's column: by environment first when tasks carry one (a deploy stage), then repository. */
function groupStageColumn(tasks: Task[]): BoardGroup[] {
  const withEnvironment = tasks.filter((task) => task.environment);
  if (withEnvironment.length === 0) return groupByRepository(tasks);
  const byEnvironment = new Map<string, { label: string; tasks: Task[] }>();
  const rest: Task[] = [];
  for (const task of tasks) {
    if (!task.environment) {
      rest.push(task);
      continue;
    }
    const existing = byEnvironment.get(task.environment.id);
    if (existing) existing.tasks.push(task);
    else
      byEnvironment.set(task.environment.id, {
        label: task.environment.label,
        tasks: [task],
      });
  }
  const groups = groupByRepository(rest);
  const environments = [...byEnvironment.entries()].sort((a, b) =>
    a[1].label.localeCompare(b[1].label),
  );
  for (const [environmentId, environment] of environments) {
    for (const repoGroup of groupByRepository(environment.tasks)) {
      groups.push({
        id: `${environmentId}::${repoGroup.id}`,
        primaryLabel: environment.label,
        ...(repoGroup.repoLabel !== undefined
          ? { repoLabel: repoGroup.repoLabel }
          : {}),
        tasks: repoGroup.tasks,
      });
    }
  }
  return groups;
}

export function groupByRepository(tasks: Task[]): BoardGroup[] {
  const byRepo = new Map<string, Task[]>();
  const scratch: Task[] = [];
  for (const task of tasks) {
    if (task.repositoryId === undefined) {
      scratch.push(task);
      continue;
    }
    const existing = byRepo.get(task.repositoryId);
    if (existing) existing.push(task);
    else byRepo.set(task.repositoryId, [task]);
  }

  const groups: BoardGroup[] = [...byRepo.entries()]
    .sort((a, b) => repoShortName(a[0]).localeCompare(repoShortName(b[0])))
    .map(([repositoryId, repoTasks]) => ({
      id: repositoryId,
      repoLabel: repoShortName(repositoryId),
      tasks: sortByStateChangedAt(repoTasks),
    }));

  if (scratch.length > 0) {
    groups.push({
      id: "scratch",
      repoLabel: "scratch",
      tasks: sortByStateChangedAt(scratch),
    });
  }
  return groups;
}
