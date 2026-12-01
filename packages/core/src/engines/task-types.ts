// Engine: task types, their stages and phases (docs/language.md C2, C3, C8;
// docs/automations.md A2-A5, A15). Pure: the three built-in type
// definitions (the shipped defaults the automations runtime writes as type
// files, and the registry the manager falls back to until it loads), plus
// the lookups every caller shares: find a type or a stage, the first stage
// of a phase, the next stage, the phase of a stage, the `needs` check and
// the default type for an input.

import type { Task } from "../contracts/model.js";
import type {
  StageDefinition,
  TaskPhase,
  TaskTypeDefinition,
  TaskTypeId,
  TaskTypeNeed,
} from "../contracts/stages.js";
import {
  DEFAULT_TASK_TYPE_ID,
  TASK_PHASE_TITLES,
  TASK_PHASES,
} from "../contracts/stages.js";

const DEVELOPMENT_TYPE: TaskTypeDefinition = {
  id: "development",
  label: "Development",
  description:
    "Build a change on its own branch and worktree, through review and deploy.",
  icon: "GitBranch",
  folder: "worktree",
  needs: "branch",
  builtIn: true,
  stages: [
    { id: "backlog", label: "Backlog", phase: "backlog" },
    { id: "in-progress", label: "In progress", phase: "in-progress" },
    {
      id: "in-review",
      label: "In review",
      phase: "waiting",
      behavior: "review",
      description: "Waiting on a pull-request review",
    },
    {
      id: "waiting-on-reply",
      label: "Waiting on reply",
      phase: "waiting",
      behavior: "slack",
      description: "Waiting on a reply in a Slack thread",
    },
    {
      id: "approved",
      label: "Approved",
      phase: "waiting",
      description: "Approved; waiting to be merged",
    },
    {
      id: "deploying",
      label: "Deploying",
      phase: "waiting",
      behavior: "deploy",
      description: "Merged; waiting for the change to roll out",
    },
    { id: "done", label: "Done", phase: "done" },
  ],
};

const REVIEW_TYPE: TaskTypeDefinition = {
  id: "review",
  label: "Review",
  description: "Review someone else's pull request in its own checkout.",
  icon: "GitPullRequest",
  folder: "pr-checkout",
  needs: "pull-request",
  builtIn: true,
  stages: [
    { id: "backlog", label: "Backlog", phase: "backlog" },
    { id: "reviewing", label: "Reviewing", phase: "in-progress" },
    {
      id: "waiting-on-author",
      label: "Waiting on author",
      phase: "waiting",
      behavior: "author-response",
      description: "Reviewed; waiting on the PR author to push or reply",
    },
    { id: "done", label: "Done", phase: "done" },
  ],
};

const CHAT_TYPE: TaskTypeDefinition = {
  id: "chat",
  label: "Chat",
  description: "Talk with an agent in place, no branch needed.",
  icon: "MessageSquare",
  folder: "in-place",
  needs: "nothing",
  builtIn: true,
  stages: [
    { id: "backlog", label: "Backlog", phase: "backlog" },
    { id: "in-progress", label: "In progress", phase: "in-progress" },
    {
      id: "waiting-on-reply",
      label: "Waiting on reply",
      phase: "waiting",
      behavior: "slack",
      description: "Waiting on a reply in a Slack thread",
    },
    { id: "done", label: "Done", phase: "done" },
  ],
};

/** A fresh copy of the three built-in types (Development, Review, Chat), in that order. */
export function builtinTaskTypes(): TaskTypeDefinition[] {
  return structuredClone([DEVELOPMENT_TYPE, REVIEW_TYPE, CHAT_TYPE]);
}

/**
 * The label of a task's stage among `types`: the stage's own label; for a
 * type that no longer loads, the phase title when the stage id is a phase id
 * (the migration names plain stages after their phase), else the id itself.
 */
export function stageLabelIn(
  types: readonly TaskTypeDefinition[],
  typeId: TaskTypeId | undefined,
  stageId: string,
): string {
  const stage = findStage(findTaskType(types, typeId), stageId);
  if (stage) return stage.label;
  return Object.hasOwn(TASK_PHASE_TITLES, stageId)
    ? TASK_PHASE_TITLES[stageId as TaskPhase]
    : stageId;
}

/** The label of a type among `types`, falling back to the built-ins, then the id. */
export function typeLabelIn(
  types: readonly TaskTypeDefinition[],
  typeId: TaskTypeId,
): string {
  return (
    findTaskType(types, typeId)?.label ??
    findTaskType(builtinTaskTypes(), typeId)?.label ??
    typeId
  );
}

/** Short type tag on the All tasks view ("Dev", "Review", "Chat"; a user type: its label). */
export function typeTag(
  type: Pick<TaskTypeDefinition, "id" | "label">,
): string {
  return type.id === "development" ? "Dev" : type.label;
}

export function findTaskType(
  types: readonly TaskTypeDefinition[],
  typeId: TaskTypeId | undefined,
): TaskTypeDefinition | undefined {
  return typeId === undefined
    ? undefined
    : types.find((type) => type.id === typeId);
}

export function findStage(
  type: TaskTypeDefinition | undefined,
  stageId: string | undefined,
): StageDefinition | undefined {
  return stageId === undefined
    ? undefined
    : type?.stages.find((stage) => stage.id === stageId);
}

/** The phase of `stageId` in `type`; undefined when the type has no such stage. */
export function phaseOfStage(
  type: TaskTypeDefinition | undefined,
  stageId: string | undefined,
): TaskPhase | undefined {
  return findStage(type, stageId)?.phase;
}

/** The first stage (in the type's order) that sits in `phase`. */
export function firstStageOfPhase(
  type: TaskTypeDefinition,
  phase: TaskPhase,
): StageDefinition | undefined {
  return type.stages.find((stage) => stage.phase === phase);
}

/** The type's single done stage (A3 guarantees exactly one). */
export function doneStage(
  type: TaskTypeDefinition,
): StageDefinition | undefined {
  return firstStageOfPhase(type, "done");
}

/**
 * The stage after `stageId` in the type's order (what "Move to…"
 * preselects), skipping the done stage (Done is its own verb). Undefined
 * when `stageId` is unknown or the last stage before done.
 */
export function nextStage(
  type: TaskTypeDefinition,
  stageId: string,
): StageDefinition | undefined {
  const index = type.stages.findIndex((stage) => stage.id === stageId);
  if (index < 0) return undefined;
  return type.stages.slice(index + 1).find((stage) => stage.phase !== "done");
}

/** What the task lacks of a type's need (docs/language.md C8) as a noun phrase ("a git branch"); undefined = satisfied. */
export function unmetNeed(
  need: TaskTypeNeed,
  facts: { hasBranch: boolean; hasPullRequest: boolean },
): string | undefined {
  if (need === "branch" && !facts.hasBranch) {
    return "a git branch";
  }
  if (need === "pull-request" && !facts.hasPullRequest) {
    return "a pull request";
  }
  return undefined;
}

/**
 * What a task has, for the `needs` check: a repository-backed task (not a
 * folder task, not a scratch task) with a worktree binding (or a branch
 * that is derived when it starts) has a branch; a linked PR is a PR.
 */
export function taskNeedFacts(
  task: Task,
  hasWorktreeBinding: boolean,
): { hasBranch: boolean; hasPullRequest: boolean } {
  return {
    hasBranch: task.repositoryId !== undefined && hasWorktreeBinding,
    hasPullRequest: task.pr !== undefined,
  };
}

/**
 * The type a new task gets when none is given (docs/language.md C10):
 * a reviewer PR → review, a task run in place (a folder, or the repository
 * checkout itself) or without any repository → chat, else development.
 */
export function defaultTypeFor(input: {
  pullRequestRole?: "author" | "reviewer" | undefined;
  hasPullRequest?: boolean;
  /** Runs in an existing folder / checkout rather than its own worktree. */
  inPlace?: boolean;
  /** Not backed by any repository or folder (a scratch directory). */
  scratch?: boolean;
}): TaskTypeId {
  if (input.hasPullRequest && input.pullRequestRole === "reviewer") {
    return "review";
  }
  if (input.inPlace || input.scratch) return "chat";
  return DEFAULT_TASK_TYPE_ID;
}

/**
 * The stage a brand-new task of `type` starts in: the first stage of
 * `in-progress` when it starts now, else of `backlog`.
 */
export function initialStage(
  type: TaskTypeDefinition,
  startNow: boolean,
): StageDefinition {
  const stage = firstStageOfPhase(type, startNow ? "in-progress" : "backlog");
  if (!stage) {
    throw new Error(
      `Task type "${type.id}" has no ${startNow ? "in-progress" : "backlog"} stage`,
    );
  }
  return stage;
}

/** Whether `phase` is one of the four known phases. */
export function isTaskPhase(value: unknown): value is TaskPhase {
  return TASK_PHASES.includes(value as TaskPhase);
}

/**
 * Where a task lands on a type change (docs/automations.md A15): `stageId`
 * when given (undefined when the type has no such stage), else the new
 * type's first stage in the task's current phase; a type with no stage in
 * that phase (only backlog, in-progress and done are required) falls back
 * to its In progress, then Backlog stage.
 */
export function stageForTypeChange(
  type: TaskTypeDefinition,
  phase: TaskPhase,
  stageId?: string,
): StageDefinition | undefined {
  if (stageId !== undefined) return findStage(type, stageId);
  return (
    firstStageOfPhase(type, phase) ??
    firstStageOfPhase(type, "in-progress") ??
    firstStageOfPhase(type, "backlog")
  );
}
