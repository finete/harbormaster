// Contracts for task types, stages and phases (docs/language.md C1-C12,
// N1-N13; docs/automations.md). Types only: the rename task's children build
// against these in parallel. See docs/automations.md "Contracts".

import type { ThinkingLevel } from "./model.js";

/**
 * The fixed backbone every stage sits in (docs/language.md N4). Built-in
 * behavior hangs on it: Start = leaving `backlog`, the Done question and
 * worktree cleanup = entering `done`, "someone else's court" = `waiting`.
 * Persisted as `Task.phase`; replaces `TaskState`
 * (`working` → `in-progress`, `awaiting` → `waiting`).
 */
export type TaskPhase = "backlog" | "in-progress" | "waiting" | "done";

/** Phases in board order (the All tasks view's columns). */
export const TASK_PHASES: readonly TaskPhase[] = [
  "backlog",
  "in-progress",
  "waiting",
  "done",
];

/** Display titles of the phases (All tasks columns). */
export const TASK_PHASE_TITLES: Readonly<Record<TaskPhase, string>> = {
  backlog: "Backlog",
  "in-progress": "In progress",
  waiting: "Waiting",
  done: "Done",
};

/** How a Done task ended (docs/language.md C7, N10). Only `dropped` shows a chip. */
export type TaskOutcome = "completed" | "dropped";

/** Ids of the three built-in types (users add more in their own type files). */
export type BuiltinTaskTypeId = "development" | "review" | "chat";

/** Any type id: a built-in one or a user type's `id`. */
export type TaskTypeId = string;

/** The default type for new tasks when nothing else is chosen. */
export const DEFAULT_TASK_TYPE_ID: BuiltinTaskTypeId = "development";

/**
 * Where a type's tasks run by default (docs/language.md C8). The task owns
 * its actual folder; this is only the default the composer / launch uses.
 * - `worktree`: its own branch + worktree in a repository (Development).
 * - `pr-checkout`: a worktree on an existing PR's head (Review).
 * - `in-place`: the repository's primary checkout or a folder, or a scratch
 *   directory without one (Chat).
 */
export type TaskFolderSetup = "worktree" | "pr-checkout" | "in-place";

/**
 * What a task of the type must already have (docs/language.md C8): a type
 * change is allowed when the task satisfies the new type's need (or has not
 * started); otherwise "Continue as <type>".
 * - `branch`: a repository worktree on its own branch (not a folder task).
 * - `pull-request`: a linked PR.
 * - `nothing`.
 */
export type TaskTypeNeed = "branch" | "pull-request" | "nothing";

/**
 * Built-in stage behaviors: today's awaiting kinds, re-homed onto stages
 * (`engines/stage-behaviors.ts` registry, ids unchanged so the migration is a
 * 1:1 mapping). A behavior contributes the stage's inputs, its availability
 * check, its side-effect notice and its optional on-entry action:
 * - `review`: push the branch, open or reuse the PR (author tasks).
 * - `slack`: optional Slack permalink input; no action ("Waiting on reply").
 * - `deploy`: squash-merge a still-open PR, then enter the repository's first
 *   deploy environment (or the environment-less wait).
 * - `author-response`: reviewer waiting on the PR author; no action.
 * Addons may register more behavior ids (`AddonManifest.provides.stages`).
 */
export type StageBehaviorId =
  | "review"
  | "slack"
  | "deploy"
  | "author-response"
  | (string & {});

/** One free-text input a stage takes on entry (e.g. the Slack permalink). */
export interface StageInputField {
  /** Key of the value in `StageMoveOptions.inputs` and `Task.stageInputs`. */
  id: string;
  label: string;
  placeholder?: string;
  optional: boolean;
}

/** One stage of a type, as defined in its type file (docs/automations.md "Type files"). */
export interface StageDefinition {
  /** Unique within the type; kebab-case (`in-review`). */
  id: string;
  label: string;
  phase: TaskPhase;
  description?: string;
  /** Built-in behavior (inputs, availability, on-entry action); absent = a plain stage. */
  behavior?: StageBehaviorId;
  /**
   * Kandev-style per-stage options (docs/language.md C3). Recorded and shown
   * now; `startAgent` / `prompt` / `agent` are honored by the stage-entry
   * path when set (no built-in stage sets them).
   */
  prompt?: string;
  agent?: string;
  model?: string;
  startAgent?: boolean;
}

/** Defaults a type gives new tasks (composer / launch), each overridable per task. */
export interface TaskTypeDefaults {
  agent?: string;
  model?: string;
  thinking?: ThinkingLevel;
  /** Prepended to the task prompt as the type's template (a later feature may expand it). */
  prompt?: string;
}

/**
 * One type of work (docs/language.md C2, N2), as loaded from
 * `automations/types/<id>.yaml` (built-in files are written from
 * `engines/task-types.ts` defaults). Ordered stages; every type has at least
 * one stage in `backlog`, `in-progress` and `done`, exactly one in `done`.
 */
export interface TaskTypeDefinition {
  id: TaskTypeId;
  label: string;
  description?: string;
  /** Lucide icon name for menus/tiles; absent = a generic one. */
  icon?: string;
  folder: TaskFolderSetup;
  needs: TaskTypeNeed;
  defaults?: TaskTypeDefaults;
  stages: StageDefinition[];
  /** One of the three shipped types (still editable, C11). */
  builtIn: boolean;
}

/** A task's deploy environment while it sits in a `deploy`-behavior stage. */
export interface TaskEnvironment {
  /** `deployment.environments[].id`; `__production` = the environment-less wait. */
  id: string;
  label: string;
}

/**
 * One stage as a "Move to…" picker shows it for a specific task
 * (`listStageOptions`): resolved inputs, availability and side-effect notice.
 * Replaces `AwaitingKindOption`.
 */
export interface StageOption {
  typeId: TaskTypeId;
  stageId: string;
  label: string;
  phase: TaskPhase;
  description?: string;
  fields: StageInputField[];
  /** A deploy stage: the environment ids `StageMoveOptions.environmentId` accepts (absent: the stage takes none). */
  environments?: string[];
  /** Whether `moveTask(taskId, stageId)` can currently succeed. */
  available: boolean;
  unavailableReason?: string;
  /** What entering it will do for this task (e.g. "Squash-merges PR #12 …"). */
  notice?: string;
  /** The stage the picker preselects (the next stage after the current one). */
  suggested?: boolean;
  /** The task's current stage. */
  current?: boolean;
}

/** Options of `moveTask(taskId, stageId, options)`. */
export interface StageMoveOptions {
  /** Values for the stage's `StageInputField`s; blank values are ignored. */
  inputs?: Record<string, string>;
  /** For a `deploy` stage: the environment to enter (default: the first). */
  environmentId?: string;
  /**
   * Run the stage behavior's on-entry action (push/open PR, merge). Default
   * true for user moves; automations pass `enter` from their `move` action
   * (default false, as today's `move` with `enter`).
   */
  enter?: boolean;
}

/** Options of `changeTaskType` (docs/language.md C8). */
export interface ChangeTaskTypeOptions {
  /** Stage to land in; default: the new type's first stage in the task's current phase. */
  stageId?: string;
}

/** Why a type change is refused (the UI then offers "Continue as <type>"). */
export interface ChangeTaskTypeRefusal {
  refused: true;
  /** e.g. "Development needs a git branch; this task runs in place." */
  reason: string;
  /** Always true for a `needs` mismatch: `continueAsType` is the way. */
  canContinueAs: boolean;
}

/** Built-in views of the board (docs/language.md C4, C5, N8). */
export type BoardView =
  /** All tasks: columns = the four phases, groups = stage (with type) then repository. */
  | { kind: "all" }
  /** One type: columns = its stages, groups = repository (deploy: environment). */
  | { kind: "type"; typeId: TaskTypeId };

/**
 * Stage/type commands. `CoreCommands` extends this (these replaced
 * `startTask` / `moveTask(taskId, state)` / `toAwait` / `listAwaitingKinds`).
 * Every frontend uses only these verbs: Start = `moveTask` to the type's
 * first in-progress stage; Done / Drop = `toDone` with an outcome.
 */
export interface StageCommandsContract {
  /** Every loaded type (built-in first, then user types by label). */
  listTaskTypes(): Promise<TaskTypeDefinition[]>;
  /** The task's type's stages as a Move to… picker shows them. */
  listStageOptions(taskId: string): Promise<StageOption[]>;
  /** Move to a stage of the task's own type (Start, back, forward; not into `done`: use `toDone`). */
  moveTask(
    taskId: string,
    stageId: string,
    options?: StageMoveOptions,
  ): Promise<import("./model.js").Task>;
  /**
   * Change the task's type when it already has what the new type needs or
   * has not started; otherwise returns a refusal and changes nothing.
   */
  changeTaskType(
    taskId: string,
    typeId: TaskTypeId,
    options?: ChangeTaskTypeOptions,
  ): Promise<import("./model.js").Task | ChangeTaskTypeRefusal>;
  /**
   * "Continue as <type>": a new task of `typeId` (default folder of that
   * type, same repository/folder, title "<title>") whose first session forks
   * the source task's latest session; `launchedFromTaskId` = the source. The
   * source task is left as it is. Returns the new task (not started: the
   * caller starts/open it like any new task).
   */
  continueAsType(
    taskId: string,
    typeId: TaskTypeId,
  ): Promise<import("./model.js").Task>;
}
