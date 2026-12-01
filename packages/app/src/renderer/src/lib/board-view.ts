// View model of the board's view switch and drag-and-drop (docs/automations.md
// "UI" > Board, A14; docs/language.md C4, C5, N8): which views the header
// offers, how a column's group heading reads, and what dropping a card on a
// column does. Pure, so every case is a table test (tests/board-view.test.ts).
import type {
  BoardColumn,
  BoardGroup,
  BoardView,
  Task,
  TaskPhase,
  TaskTypeDefinition,
} from "../../../preload/api";
import {
  columnId,
  columnPhase,
  humanizeStageId,
  stageIdForPhase,
  stageOf,
  taskPhase,
  taskTypeId,
  typeOf,
} from "./task-stage";

export const ALL_TASKS_LABEL = "All tasks";

/** The all-tasks view (the default). */
export const ALL_TASKS_VIEW: BoardView = { kind: "all" };

/** One entry of the header's view switch. */
export interface BoardViewChoice {
  /** Stable id: `all` or `type:<typeId>`. */
  key: string;
  label: string;
  view: BoardView;
}

/** Entries beyond this turn the segmented switch into a dropdown. */
export const MAX_SEGMENTED_VIEWS = 5;

export function boardViewKey(view: BoardView): string {
  return view.kind === "all" ? "all" : `type:${view.typeId}`;
}

export function sameBoardView(a: BoardView, b: BoardView): boolean {
  return boardViewKey(a) === boardViewKey(b);
}

/** All tasks, then one view per type (built-in first, as core lists them). */
export function boardViewChoices(
  types: readonly TaskTypeDefinition[],
): BoardViewChoice[] {
  return [
    { key: "all", label: ALL_TASKS_LABEL, view: ALL_TASKS_VIEW },
    ...types.map((type) => ({
      key: `type:${type.id}`,
      label: type.label,
      view: { kind: "type", typeId: type.id } as BoardView,
    })),
  ];
}

/** Whether the switch renders as a dropdown (more than five entries). */
export function boardViewsAsDropdown(choiceCount: number): boolean {
  return choiceCount > MAX_SEGMENTED_VIEWS;
}

/**
 * The view to show: the stored one, or All tasks when it names a type that
 * no longer loads (once the types are known; an empty list means "not
 * loaded yet", so the stored view is kept and the board does not flash).
 */
export function effectiveBoardView(
  stored: BoardView,
  types: readonly TaskTypeDefinition[],
): BoardView {
  if (stored.kind === "all") return stored;
  if (types.length === 0) return stored;
  return types.some((type) => type.id === stored.typeId)
    ? stored
    : ALL_TASKS_VIEW;
}

/** The label of a view for announcements and titles. */
export function boardViewLabel(
  view: BoardView,
  types: readonly TaskTypeDefinition[],
): string {
  if (view.kind === "all") return ALL_TASKS_LABEL;
  return typeOf(types, view.typeId)?.label ?? humanizeStageId(view.typeId);
}

/**
 * A group heading: the type tag (All tasks only), the stage name and the
 * repository. Core fills `primaryLabel` with the stage label; a group that
 * only carries its `stageId` reads as the id humanized.
 */
export interface GroupHeading {
  typeTag?: string;
  stage?: string;
  repo?: string;
}

export function groupHeading(group: BoardGroup): GroupHeading {
  const stage =
    group.primaryLabel ??
    (group.stageId !== undefined ? humanizeStageId(group.stageId) : undefined);
  return {
    ...(group.typeLabel ? { typeTag: group.typeLabel } : {}),
    ...(stage ? { stage } : {}),
    ...(group.repoLabel ? { repo: group.repoLabel } : {}),
  };
}

/**
 * Groups exchange lineage children only inside the same scope: the same
 * type and stage (stage groups in All tasks), so a child never hops across
 * a stage heading to sit under its parent.
 */
export function groupScope(group: BoardGroup): string {
  if (group.stageId !== undefined) {
    return `${group.typeId ?? ""}:${group.stageId}`;
  }
  return group.primaryLabel ?? "";
}

/** What dropping a card on a column does. */
export type DropAction =
  | { kind: "none" }
  /** The Done question (same as the Done button / `x`). */
  | { kind: "done" }
  /** Reopen a Done task as a new work cycle. */
  | { kind: "reopen" }
  /** `moveTask(taskId, stageId)`. */
  | { kind: "move"; stageId: string }
  /** The Move to… picker with `stageId` preselected (the stage takes input or acts on entry). */
  | { kind: "moveTo"; stageId: string };

/**
 * Resolves a drop (docs/automations.md "UI"): a stage column in a type's
 * view moves to that stage; a phase column in All tasks moves to the type's
 * first stage of the phase; the Done column asks the Done question; a Done
 * task dropped into In progress is reopened. A waiting stage that has a
 * behavior (push + PR, merge, a Slack permalink) opens the picker with it
 * preselected, because entering it does something the user should see.
 */
export function resolveDrop(input: {
  view: BoardView;
  column: Pick<BoardColumn, "id" | "phase" | "stageId"> & { state?: string };
  task: Task;
  types: readonly TaskTypeDefinition[];
}): DropAction {
  const { view, column, task, types } = input;
  const currentPhase = taskPhase(task);
  const targetPhase = columnPhase(column);
  const typeId = taskTypeId(task);

  let targetStageId: string;
  if (view.kind === "type") {
    // A type's view only lists that type's tasks; a card of another type
    // (a stale drag) has no such stage.
    if (typeId !== view.typeId) return { kind: "none" };
    targetStageId = column.stageId ?? columnId(column);
    if (task.stage !== undefined && task.stage === targetStageId) {
      return { kind: "none" };
    }
  } else {
    if (currentPhase === targetPhase) return { kind: "none" };
    targetStageId = stageIdForPhase(types, task.type, targetPhase);
  }

  if (targetPhase === "done") {
    return currentPhase === "done" ? { kind: "none" } : { kind: "done" };
  }
  if (currentPhase === "done" && targetPhase === "in-progress") {
    return { kind: "reopen" };
  }
  if (targetPhase === "waiting") {
    const stage = stageOf(typeOf(types, task.type), targetStageId);
    // Unknown stage (types not loaded): ask rather than guess.
    if (!stage || stage.behavior) {
      return { kind: "moveTo", stageId: targetStageId };
    }
  }
  return { kind: "move", stageId: targetStageId };
}

/** Copy for the drop-placement preview: what releasing on this column will do. */
export function dropPreviewLabel(
  column: Pick<BoardColumn, "id" | "phase" | "stageId" | "title"> & {
    state?: string;
  },
): string {
  const phase: TaskPhase = columnPhase(column);
  if (phase === "done") return "Drop to mark done (cleans up the worktree)";
  return `Drop to move to ${column.title}`;
}

/**
 * The group a dropped card will land in, so the placement preview sits
 * there: its parent's group (lineage hoisting, lib/task-lineage.ts), else
 * the group of its repository (scratch: no repository) — in All tasks the
 * one under the stage the drop resolves to (`dropStageId`), when known.
 * `undefined` when no such group exists yet (the preview then sits at the
 * column's end).
 */
export function landingGroupId(
  groups: readonly BoardGroup[],
  dragTask: Pick<Task, "parentTaskId" | "repositoryId">,
  dropStageId?: string,
): string | undefined {
  if (dragTask.parentTaskId) {
    const parentGroup = groups.find((group) =>
      group.tasks.some((task) => task.id === dragTask.parentTaskId),
    );
    if (parentGroup) return parentGroup.id;
  }
  return groups.find(
    (group) =>
      (dropStageId === undefined ||
        group.stageId === undefined ||
        group.stageId === dropStageId) &&
      group.tasks.some((task) => task.repositoryId === dragTask.repositoryId),
  )?.id;
}
