// Engine: the stage-behavior registry (docs/automations.md A4): today's
// awaiting kinds, re-homed. The board has one move verb (`moveTask(taskId,
// stageId)`); *what happens* when a task enters a stage - a review (push +
// open the PR), a Slack reply, a deployment (squash-merge, enter the first
// environment), the author's response - is data a stage names through its
// `behavior`, not a verb of its own. Each behavior is a declarative record
// (id, label, inputs) plus, optionally, an `onEnter` action that runs
// before the move (a throw aborts the move and leaves the task as it was).
// Ported from pi-home's per-kind workflow-manager entry points
// (`awaitReview` / `awaitSlack` / `awaitProduction`).
//
// The registry itself is pure; `onEnter` actions reach external systems
// only through the Resource Access interfaces the Manager hands them
// (Engine → Access, per /docs/design-decisions.md "Layering").

import type {
  MergeStateStatus,
  PullRequestAccess,
  PullRequestStatus,
} from "../contracts/github.js";
import type { DeploymentStageConfig, Task } from "../contracts/model.js";
import type {
  StageBehaviorId,
  StageDefinition,
  StageInputField,
  StageOption,
  TaskEnvironment,
  TaskTypeDefinition,
} from "../contracts/stages.js";
import type {
  GitWorktreeAccess,
  RepositoryInfo,
} from "../contracts/workspace.js";
import { pullRequestBranch } from "./branch-adoption.js";
import { firstStage, PRODUCTION_STAGE } from "./deployment.js";

/** What a behavior's pure rules may know about the task's repository. */
export interface StageBehaviorEnvironment {
  /** The repository's effective deploy environments, in order (empty = no pipeline). */
  environments: readonly DeploymentStageConfig[];
}

/** Everything a behavior's `onEnter` action may use. */
export interface StageBehaviorEnterContext extends StageBehaviorEnvironment {
  task: Task;
  /** Trimmed, non-blank input values keyed by field id. */
  inputs: Readonly<Record<string, string>>;
  /** The task's repository and bound worktree; rejects when the repository is unknown. */
  resolveWorkspace(): Promise<{ repo: RepositoryInfo; worktreePath?: string }>;
  worktrees: Pick<GitWorktreeAccess, "pushBranch">;
  pullRequests: Pick<
    PullRequestAccess,
    "ensureOpen" | "status" | "squashMerge"
  >;
}

/** What an `onEnter` action learned, to be stored with the move. */
export interface StageBehaviorEnterResult {
  /** Fresh pull-request status to store as `task.pr`. */
  pullRequest?: PullRequestStatus;
  /** Merge-target fallback for `pullRequest` (the repository default branch). */
  targetBranch?: string;
}

export interface StageBehaviorAssessment {
  available: boolean;
  reason?: string;
  notice?: string;
}

/** What a task carries while it sits in a behavior's stage (replaces the awaiting record). */
export interface StageRecord {
  stageInputs?: Record<string, string>;
  environment?: TaskEnvironment;
}

export interface StageBehaviorDefinition {
  id: StageBehaviorId;
  label: string;
  description: string;
  fields: readonly StageInputField[];
  /** Pure: whether the behavior applies to `task`, and what entering it will do. */
  assess(task: Task, env: StageBehaviorEnvironment): StageBehaviorAssessment;
  /** Pure: the inputs / environment the task carries once entered. */
  recordFor(
    task: Task,
    inputs: Readonly<Record<string, string>>,
    env: StageBehaviorEnvironment,
    options?: { environmentId?: string },
  ): StageRecord;
  /** Optional side effect run before the move; a throw leaves the task unmoved. */
  onEnter?(
    context: StageBehaviorEnterContext,
  ): Promise<StageBehaviorEnterResult>;
}

/** A reviewer task works on someone else's PR: it never pushes, opens or merges one. */
function isReviewerTask(task: Task): boolean {
  return task.pr?.role === "reviewer";
}

const reviewBehavior: StageBehaviorDefinition = {
  id: "review",
  label: "Review",
  description: "Waiting on a pull-request review",
  fields: [],
  assess(task) {
    if (isReviewerTask(task)) {
      return {
        available: false,
        reason:
          "it reviews someone else's PR (it never pushes or opens one); wait on its author instead",
      };
    }
    if (task.environment !== undefined) {
      return {
        available: false,
        reason: "its PR is already merged and deploying",
      };
    }
    if (task.repositoryId && !task.branch) {
      return { available: false, reason: "the task has no branch yet" };
    }
    return task.repositoryId
      ? {
          available: true,
          notice: `Pushes ${pullRequestBranch(task)} and opens (or reuses) its pull request`,
        }
      : { available: true };
  },
  recordFor: () => ({}),
  // pi-home's `awaitReview`: external preparation first (push, then open or
  // reuse the PR), so a GitHub failure leaves the task untouched. A
  // repository-less task has nothing to push and simply waits.
  async onEnter({ task, resolveWorkspace, worktrees, pullRequests }) {
    // Guard: a reviewer task never pushes or opens a PR, whoever asks.
    if (isReviewerTask(task)) {
      throw new Error(
        "A reviewer task never pushes or opens a pull request; wait on its author instead",
      );
    }
    if (!task.repositoryId) return {};
    const head = pullRequestBranch(task);
    if (!task.branch || !head) {
      throw new Error(
        `Review requires a repository-backed task with a branch: ${task.id}`,
      );
    }
    const { repo, worktreePath } = await resolveWorkspace();
    if (!repo.remoteUrl) {
      throw new Error(
        `Cannot open a pull request: ${repo.root} has no origin remote`,
      );
    }
    if (!worktreePath) {
      throw new Error(`No worktree bound for task: ${task.id}`);
    }
    await worktrees.pushBranch(worktreePath, task.branch, task.pushedBranch);
    const targetBranch = task.targetBranch ?? repo.defaultBranch;
    const pullRequest = await pullRequests.ensureOpen(
      task.repositoryId,
      head,
      worktreePath,
      task.title,
      task.initialPrompt,
      targetBranch,
    );
    return { pullRequest, targetBranch };
  },
};

const slackBehavior: StageBehaviorDefinition = {
  id: "slack",
  label: "Slack response",
  description: "Waiting on a reply in a Slack thread",
  fields: [
    {
      id: "permalink",
      label: "Slack permalink",
      placeholder: "https://…slack.com/archives/…",
      optional: true,
    },
  ],
  assess: () => ({ available: true }),
  // No Slack API access: the permalink is stored, never queried.
  recordFor: (_task, inputs) =>
    inputs.permalink ? { stageInputs: { permalink: inputs.permalink } } : {},
};

/** Why GitHub would refuse to merge PR `number` right now; undefined when it may merge. */
function mergeBlockedReason(
  number: number,
  mergeState: MergeStateStatus | undefined,
): string | undefined {
  switch (mergeState) {
    case "DIRTY":
      return `PR #${number} has merge conflicts with its base branch`;
    case "BEHIND":
      return `PR #${number} is behind its base branch; update it first`;
    case "BLOCKED":
      return `PR #${number} is blocked by branch protection (required reviews or checks)`;
    case "DRAFT":
      return `PR #${number} is a draft`;
    default:
      return undefined;
  }
}

/** The first configured environment, or the environment-less production wait. */
function entryEnvironment(
  env: StageBehaviorEnvironment,
): DeploymentStageConfig {
  return firstStage(env.environments) ?? PRODUCTION_STAGE;
}

const deployBehavior: StageBehaviorDefinition = {
  id: "deploy",
  label: "Deployment",
  description: "Merged; waiting for the change to roll out",
  fields: [],
  assess(task, env) {
    if (!task.repositoryId || !task.branch) {
      return {
        available: false,
        reason: "it needs a repository-backed task with a pull request",
      };
    }
    if (isReviewerTask(task)) {
      return {
        available: false,
        reason: "it reviews someone else's PR (it never merges one)",
      };
    }
    if (task.environment !== undefined) {
      return { available: false, reason: "it is already deploying" };
    }
    if (task.pr?.state === "closed") {
      return {
        available: false,
        reason: `PR #${task.pr.number} is closed without merging`,
      };
    }
    const entry = entryEnvironment(env);
    const where =
      entry.id === PRODUCTION_STAGE.id
        ? `(${entry.label})`
        : `(first environment: ${entry.label})`;
    if (task.pr?.state === "merged") {
      return {
        available: true,
        notice: `PR #${task.pr.number} is merged; enters the deployment pipeline ${where}`,
      };
    }
    const blocked =
      task.pr &&
      mergeBlockedReason(
        task.pr.number,
        task.pr.state === "draft" ? "DRAFT" : task.pr.mergeStateStatus,
      );
    if (blocked) return { available: false, reason: blocked };
    return {
      available: true,
      notice: task.pr
        ? `Squash-merges PR #${task.pr.number} and enters the deployment pipeline ${where}`
        : `Squash-merges the task's PR and enters the deployment pipeline ${where}`,
    };
  },
  recordFor: (_task, _inputs, env, options) => {
    const wanted = options?.environmentId;
    const environment = !wanted
      ? entryEnvironment(env)
      : wanted === PRODUCTION_STAGE.id
        ? PRODUCTION_STAGE
        : env.environments.find((item) => item.id === wanted);
    if (!environment) {
      throw new Error(`Unknown deploy environment: ${options?.environmentId}`);
    }
    return { environment: { id: environment.id, label: environment.label } };
  },
  // pi-home's `/towaitprod` (`awaitProduction`): merge a still-open PR
  // (squash), refuse anything not merged afterwards, then wait at the
  // pipeline's entry stage. The rules (version-endpoint source) take it from there.
  async onEnter({ task, resolveWorkspace, pullRequests }) {
    if (isReviewerTask(task)) {
      throw new Error("A reviewer task never merges a pull request");
    }
    const head = pullRequestBranch(task);
    if (!task.repositoryId || !head) {
      throw new Error(
        `Deployment requires a repository-backed task with a branch: ${task.id}`,
      );
    }
    const { repo } = await resolveWorkspace();
    if (!repo.remoteUrl) {
      throw new Error(
        `Cannot merge a pull request: ${repo.root} has no origin remote`,
      );
    }
    const targetBranch = task.targetBranch ?? repo.defaultBranch;
    const fresh = await pullRequests.status(task.repositoryId, head);
    const number = fresh?.number ?? task.pr?.number;
    if (number === undefined) {
      throw new Error("Task has no pull request to merge");
    }
    const open = fresh
      ? fresh.state === "OPEN"
      : task.pr?.state === "open" || task.pr?.state === "draft";
    if (open) {
      const blocked =
        fresh &&
        mergeBlockedReason(
          number,
          fresh.isDraft ? "DRAFT" : fresh.mergeStateStatus,
        );
      if (blocked) throw new Error(blocked);
      const merged = await pullRequests.squashMerge(
        task.repositoryId,
        number,
        head,
      );
      return { pullRequest: merged, targetBranch };
    }
    const merged = fresh
      ? fresh.state === "MERGED"
      : task.pr?.state === "merged";
    if (!merged) throw new Error(`Pull request #${number} is not mergeable`);
    return fresh ? { pullRequest: fresh, targetBranch } : {};
  },
};

/**
 * Reviewer tasks: the review is submitted, now the PR author has to push or
 * reply (the default `reviewer-author-activity` rule returns the task to
 * Working when they do). No side effect.
 */
const authorResponseBehavior: StageBehaviorDefinition = {
  id: "author-response",
  label: "Author response",
  description: "Reviewed; waiting on the PR author to push or reply",
  fields: [],
  assess(task) {
    if (!task.pr) {
      return {
        available: false,
        reason: "it needs a pull request to review",
      };
    }
    if (!isReviewerTask(task)) {
      return {
        available: false,
        reason: "only a reviewer task (someone else's PR) waits on its author",
      };
    }
    return { available: true };
  },
  recordFor: () => ({}),
};

/** Built-in stage behaviors (A4), keyed by the ids stage definitions name. */
export const builtinStageBehaviors: readonly StageBehaviorDefinition[] =
  Object.freeze([
    reviewBehavior,
    slackBehavior,
    deployBehavior,
    authorResponseBehavior,
  ]);

export function findStageBehavior(
  id: string | undefined,
  registry: readonly StageBehaviorDefinition[] = builtinStageBehaviors,
): StageBehaviorDefinition | undefined {
  return id === undefined
    ? undefined
    : registry.find((behavior) => behavior.id === id);
}

/** Trim inputs to the behavior's declared fields, dropping blanks. */
export function normalizeStageInputs(
  behavior: StageBehaviorDefinition | undefined,
  inputs: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const field of behavior?.fields ?? []) {
    const value = inputs?.[field.id]?.trim();
    if (value) normalized[field.id] = value;
  }
  return normalized;
}

/**
 * A stage as a "Move to…" picker shows it for `task` (docs/automations.md
 * A4): the stage's own label and phase, its behavior's inputs, availability
 * and side-effect notice. A plain stage (no behavior) is always available.
 */
export function describeStageOption(
  type: TaskTypeDefinition,
  stage: StageDefinition,
  task: Task | undefined,
  env: StageBehaviorEnvironment,
  registry: readonly StageBehaviorDefinition[] = builtinStageBehaviors,
): StageOption {
  const behavior = findStageBehavior(stage.behavior, registry);
  const assessment: StageBehaviorAssessment =
    task && behavior ? behavior.assess(task, env) : { available: true };
  return {
    typeId: type.id,
    stageId: stage.id,
    label: stage.label,
    phase: stage.phase,
    ...(stage.description
      ? { description: stage.description }
      : behavior
        ? { description: behavior.description }
        : {}),
    fields: (behavior?.fields ?? []).map((field) => ({ ...field })),
    ...(behavior?.id === "deploy"
      ? {
          environments: [
            ...new Set([
              ...env.environments.map((item) => item.id),
              PRODUCTION_STAGE.id,
            ]),
          ],
        }
      : {}),
    available: assessment.available,
    ...(assessment.reason ? { unavailableReason: assessment.reason } : {}),
    ...(assessment.notice ? { notice: assessment.notice } : {}),
  };
}
