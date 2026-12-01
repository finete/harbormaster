// Engine: the read-only shapes automations and sources see (`task`, `repo`
// in CEL) and the config checks that go with them. Pure.

import type {
  AutomationRepoView,
  AutomationTaskView,
} from "../../contracts/automations.js";
import type {
  DeploymentPipeline,
  DeploymentStageConfig,
  GlobalConfig,
  Task,
  TaskState,
} from "../../contracts/model.js";
import type { TaskPhase } from "../../contracts/stages.js";

const LEGACY_PHASES: Record<string, TaskPhase> = {
  backlog: "backlog",
  working: "in-progress",
  awaiting: "waiting",
  done: "done",
};

/**
 * The task's phase. `Task.phase` is the source of truth; a task that has not
 * been through the load-time migration yet (only the legacy `state`) is read
 * through the same mapping.
 */
export function taskPhaseOf(task: Task): TaskPhase {
  return task.phase ?? LEGACY_PHASES[task.state] ?? "backlog";
}

/** The legacy `TaskState` of a phase (the audit log's `from.state`, written for older readers). */
export function legacyStateOf(phase: TaskPhase): TaskState {
  switch (phase) {
    case "in-progress":
      return "working";
    case "waiting":
      return "awaiting";
    default:
      return phase;
  }
}

/** The retired awaiting kind of a waiting stage (the audit log's `from.awaitingKind`). */
export function legacyAwaitingKindOf(stage: string): string {
  switch (stage) {
    case "in-review":
    case "approved":
      return "review";
    case "waiting-on-reply":
      return "slack";
    case "deploying":
      return "deploy";
    case "waiting-on-author":
      return "author-response";
    default:
      return stage;
  }
}

/** The task's type id: stored, or derived the way the migration derives it. */
export function taskTypeOf(task: Task): string {
  if (task.type) return task.type;
  if (task.pr?.role === "reviewer") return "review";
  if (task.folderPath && !task.repositoryId) return "chat";
  return "development";
}

/** The task's stage id: stored, or derived from the legacy state/awaiting pair. */
export function taskStageOf(task: Task): string {
  if (task.stage) return task.stage;
  const type = taskTypeOf(task);
  switch (task.state) {
    case "backlog":
      return "backlog";
    case "working":
      return type === "review" ? "reviewing" : "in-progress";
    case "done":
      return "done";
    default:
      switch (task.awaiting?.kind) {
        case "slack":
          return "waiting-on-reply";
        case "author-response":
          return "waiting-on-author";
        case "deploy":
          return "deploying";
        case undefined:
        case "review":
          return "in-review";
        default:
          return String((task.awaiting as { kind: string }).kind);
      }
  }
}

/** The stage inputs: stored, or the legacy Slack permalink of a task the migration has not reached. */
function taskStageInputsOf(task: Task): Record<string, string> {
  if (task.stageInputs) return task.stageInputs;
  const awaiting = task.awaiting;
  return awaiting?.kind === "slack" && awaiting.permalink
    ? { permalink: awaiting.permalink }
    : {};
}

/** The deploy environment: stored, or the legacy deploy record of a task the migration has not reached. */
function taskEnvironmentOf(task: Task): AutomationTaskView["environment"] {
  if (task.environment) return { ...task.environment };
  const awaiting = task.awaiting;
  return task.state === "awaiting" && awaiting?.kind === "deploy"
    ? { id: awaiting.stageId, label: awaiting.stageLabel }
    : null;
}

/** A task as automations see it: absent fields are `null` so CEL never trips on a missing key. */
export function toAutomationTaskView(task: Task): AutomationTaskView {
  const pr = task.pr
    ? {
        reviewDecision: null,
        changesRequestedOnHead: null,
        humanFeedbackOnHead: null,
        reviewRequested: null,
        reviewSubmitted: null,
        headRefOid: null,
        mergeCommit: null,
        url: null,
        ...task.pr,
        role: task.pr.role ?? "author",
      }
    : null;
  return {
    id: task.id,
    title: task.title,
    kind: task.kind,
    phase: taskPhaseOf(task),
    type: taskTypeOf(task),
    stage: taskStageOf(task),
    stageInputs: { ...taskStageInputsOf(task) },
    environment: taskEnvironmentOf(task),
    // A Done task from before endings existed was completed (docs/language.md "Persisted state").
    outcome:
      task.outcome ?? (taskPhaseOf(task) === "done" ? "completed" : null),
    branch: task.branch ?? null,
    repository: task.repositoryId ?? null,
    pr: pr as AutomationTaskView["pr"],
    parentTaskId: task.parentTaskId ?? null,
    createdAt: task.createdAt,
    phaseChangedAt: task.stateChangedAt,
  };
}

/**
 * The environments of a repository's pipeline (`deployment.environments`;
 * `stages` is the pre-rename key the config still carries for one release).
 */
export function pipelineEnvironments(
  pipeline: DeploymentPipeline | undefined,
): DeploymentStageConfig[] {
  if (!pipeline) return [];
  const raw = pipeline as DeploymentPipeline & {
    environments?: DeploymentStageConfig[];
  };
  return raw.environments ?? raw.stages ?? [];
}

/**
 * A repository's pipeline as automations see it: an environment whose hook
 * names no registered source degrades to a manual gate (reported once by
 * `automationConfigProblems`) instead of failing every tick.
 */
export function effectivePipeline(
  pipeline: DeploymentPipeline | undefined,
  knownSources: ReadonlySet<string>,
): DeploymentPipeline | undefined {
  if (!pipeline) return undefined;
  const environments = pipelineEnvironments(pipeline).map((environment) => {
    if (!environment.hook || knownSources.has(environment.hook)) {
      return environment;
    }
    const { hook: _unknown, options: _options, ...manual } = environment;
    return manual;
  });
  // Both keys, equal: a build that still reads `stages` keeps working.
  return {
    ...pipeline,
    stages: environments,
    environments,
  } as DeploymentPipeline;
}

/** Every configured repository as automations see it. */
export function repositoryViews(
  config: GlobalConfig,
  knownSources: ReadonlySet<string>,
): AutomationRepoView[] {
  return Object.entries(config.repositories ?? {}).map(([id, entry]) =>
    toAutomationRepoView(id, entry.deployment, knownSources),
  );
}

export function toAutomationRepoView(
  id: string,
  pipeline: DeploymentPipeline | undefined,
  knownSources: ReadonlySet<string>,
): AutomationRepoView {
  const effective = effectivePipeline(pipeline, knownSources);
  return {
    id,
    deployment: {
      environments: pipelineEnvironments(effective).map((environment) => ({
        id: environment.id,
        label: environment.label,
        ...(environment.hook ? { hook: environment.hook } : {}),
        options: environment.options ?? {},
      })),
    },
  };
}

/** Human-readable problems with the automation parts of a loaded config. */
export function automationConfigProblems(
  config: GlobalConfig,
  knownSources: ReadonlySet<string>,
): string[] {
  const problems: string[] = [];
  for (const [repositoryId, repository] of Object.entries(
    config.repositories ?? {},
  )) {
    for (const environment of pipelineEnvironments(repository.deployment)) {
      if (environment.hook && !knownSources.has(environment.hook)) {
        problems.push(
          `Config repositories.${repositoryId} environment ${environment.id} uses unregistered hook "${environment.hook}" (treated as a manual environment)`,
        );
      }
    }
  }
  return problems;
}
