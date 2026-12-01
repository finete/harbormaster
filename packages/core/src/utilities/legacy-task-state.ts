// Utility: the legacy task columns (`state` + `awaiting`) and their mapping
// to and from the phase / type / stage model (docs/language.md "Persisted
// state", docs/automations.md A12). Pure functions, no I/O: the access layer
// uses them for the load-time migration and the dual-write; nothing else in
// core reads the legacy fields.

import type { AwaitingKind, TaskState } from "../contracts/model.js";
import type { TaskPhase } from "../contracts/stages.js";
import { TASK_PHASES } from "../contracts/stages.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Legacy `state` ids by phase (the dual-write; `in-progress` = `working`, `waiting` = `awaiting`). */
const LEGACY_STATE_OF_PHASE: Readonly<Record<TaskPhase, TaskState>> = {
  backlog: "backlog",
  "in-progress": "working",
  waiting: "awaiting",
  done: "done",
};

const PHASE_OF_LEGACY_STATE: Readonly<Record<string, TaskPhase>> = {
  backlog: "backlog",
  working: "in-progress",
  awaiting: "waiting",
  done: "done",
};

/** The environment-less deploy wait in the legacy `awaiting.stageId` (`engines/deployment.ts` `PRODUCTION_STAGE`). */
const LEGACY_PRODUCTION_WAIT = {
  stageId: "__production",
  stageLabel: "Production deploy",
} as const;

/** The stage a legacy awaiting kind became (docs/language.md "Persisted state"). */
const STAGE_OF_LEGACY_KIND: Readonly<Record<string, string>> = {
  review: "in-review",
  slack: "waiting-on-reply",
  "author-response": "waiting-on-author",
  deploy: "deploying",
};

/** The built-in stage a retired awaiting kind became (an addon kind keeps its id). */
export function stageOfLegacyKind(kind: string): string {
  return STAGE_OF_LEGACY_KIND[kind] ?? kind;
}

/**
 * Column names that are no longer phase names, and the phase that replaced
 * each (`working` / `awaiting`, and the older `dev` / `await`): for the
 * loader's pointers and the `move` target's error (docs/automations.md A8).
 */
export const RETIRED_PHASE_NAMES: Readonly<Record<string, TaskPhase>> = {
  working: "in-progress",
  awaiting: "waiting",
  dev: "in-progress",
  await: "waiting",
};

/**
 * The type a task of the legacy model has (docs/language.md "Persisted
 * state"): a reviewer PR is a Review; a task with no repository (a folder
 * task: chat mode, an imported checkout or folder, a non-git Task-mode
 * folder; or a scratch directory) is a Chat; everything else Development.
 */
export function legacyTaskType(task: Record<string, unknown>): string {
  const pr = isRecord(task.pr) ? task.pr : undefined;
  if (pr?.role === "reviewer") return "review";
  if (typeof task.repositoryId !== "string" || !task.repositoryId) {
    return "chat";
  }
  return "development";
}

/**
 * The legacy `state` + `awaiting` a task of the new model writes for older
 * builds: `awaiting` only for the waiting phase, derived from the stage
 * (`waiting-on-reply` → slack, `waiting-on-author` → author-response, a
 * deploy `environment` → deploy, any other waiting stage, `approved`
 * included, reads as a review wait).
 */
export function legacyFieldsFor(task: {
  phase: TaskPhase;
  stage: string;
  stageInputs?: Record<string, string>;
  environment?: { id: string; label: string };
}): { state: TaskState; awaiting?: AwaitingKind } {
  const state = LEGACY_STATE_OF_PHASE[task.phase];
  if (task.phase !== "waiting") return { state };
  if (task.environment) {
    return {
      state,
      awaiting: {
        kind: "deploy",
        stageId: task.environment.id,
        stageLabel: task.environment.label,
      },
    };
  }
  if (task.stage === "deploying") {
    return { state, awaiting: { kind: "deploy", ...LEGACY_PRODUCTION_WAIT } };
  }
  if (task.stage === "waiting-on-reply") {
    const permalink = task.stageInputs?.permalink;
    return {
      state,
      awaiting: { kind: "slack", ...(permalink ? { permalink } : {}) },
    };
  }
  if (task.stage === "waiting-on-author") {
    return { state, awaiting: { kind: "author-response" } };
  }
  return { state, awaiting: { kind: "review" } };
}

/** Phase, stage, inputs and environment of a legacy `state` / `awaiting` pair. */
function newFieldsFromLegacy(
  state: string,
  awaiting: Record<string, unknown> | undefined,
  type: string,
): {
  phase: TaskPhase;
  stage: string;
  stageInputs?: Record<string, string>;
  environment?: { id: string; label: string };
} {
  const phase = PHASE_OF_LEGACY_STATE[state] as TaskPhase;
  if (phase === "backlog") return { phase, stage: "backlog" };
  if (phase === "done") return { phase, stage: "done" };
  if (phase === "in-progress") {
    return { phase, stage: type === "review" ? "reviewing" : "in-progress" };
  }
  const kind = typeof awaiting?.kind === "string" ? awaiting.kind : "review";
  const stage = STAGE_OF_LEGACY_KIND[kind] ?? kind;
  if (kind === "slack" && typeof awaiting?.permalink === "string") {
    return {
      phase,
      stage,
      ...(awaiting.permalink
        ? { stageInputs: { permalink: awaiting.permalink } }
        : {}),
    };
  }
  if (
    kind === "deploy" &&
    typeof awaiting?.stageId === "string" &&
    typeof awaiting.stageLabel === "string"
  ) {
    return {
      phase,
      stage,
      environment: { id: awaiting.stageId, label: awaiting.stageLabel },
    };
  }
  return { phase, stage };
}

function sameLegacy(
  a: { state?: unknown; awaiting?: unknown },
  b: { state: TaskState; awaiting?: AwaitingKind },
): boolean {
  return (
    a.state === b.state &&
    JSON.stringify(a.awaiting ?? null) === JSON.stringify(b.awaiting ?? null)
  );
}

/**
 * The load-time migration of docs/automations.md A12, in place over a
 * freshly parsed (unshared) task file; returns the ids of the tasks it
 * filled or re-derived. Idempotent: a second pass changes nothing.
 *
 * - A task with only the legacy `state` / `awaiting` (a file from before the
 *   rename) gets `phase` / `type` / `stage` / `stageInputs` / `environment` /
 *   `outcome` (every Done task: `completed`).
 * - A task carrying both whose legacy pair disagrees with what its new
 *   fields would write was changed by an older build on another Mac (it
 *   moves `state` / `awaiting` only): the legacy pair wins and the new
 *   fields are re-derived from it.
 * - The legacy fields are then dropped from the in-memory task: nothing in
 *   core reads them; the dual-write puts them back on the next save.
 */
export function migrateLegacyTaskFields(value: unknown): string[] {
  const migrated: string[] = [];
  if (!isRecord(value) || !Array.isArray(value.tasks)) return migrated;
  for (const task of value.tasks) {
    if (!isRecord(task)) continue;
    const id = typeof task.id === "string" ? task.id : "?";
    const legacyState = typeof task.state === "string" ? task.state : undefined;
    const awaiting = isRecord(task.awaiting) ? task.awaiting : undefined;
    const type =
      typeof task.type === "string" && task.type
        ? task.type
        : legacyTaskType(task);
    const hasNew =
      TASK_PHASES.includes(task.phase as TaskPhase) &&
      typeof task.stage === "string" &&
      task.stage.length > 0;

    // An unknown legacy id is left alone (the validator then reports the
    // corrupt file) rather than guessed at.
    const knownLegacy =
      legacyState !== undefined &&
      PHASE_OF_LEGACY_STATE[legacyState] !== undefined;
    let derive = !hasNew && knownLegacy;
    if (hasNew && knownLegacy) {
      const expected = legacyFieldsFor({
        phase: task.phase as TaskPhase,
        stage: task.stage as string,
        ...(isRecord(task.stageInputs)
          ? { stageInputs: task.stageInputs as Record<string, string> }
          : {}),
        ...(isRecord(task.environment)
          ? { environment: task.environment as { id: string; label: string } }
          : {}),
      });
      derive = !sameLegacy(task, expected);
    }
    if (derive && legacyState !== undefined) {
      const fields = newFieldsFromLegacy(legacyState, awaiting, type);
      const wasDone = task.phase === "done";
      task.phase = fields.phase;
      task.stage = fields.stage;
      delete task.stageInputs;
      delete task.environment;
      if (fields.stageInputs) task.stageInputs = fields.stageInputs;
      if (fields.environment) task.environment = fields.environment;
      if (fields.phase !== "done") delete task.outcome;
      else if (!wasDone || typeof task.outcome !== "string") {
        task.outcome = "completed";
      }
      migrated.push(id);
    }
    if (typeof task.type !== "string" || !task.type) task.type = type;
    if (task.phase === "done" && typeof task.outcome !== "string") {
      task.outcome = "completed";
    }
    delete task.state;
    delete task.awaiting;
  }
  return migrated;
}

/** The phase a legacy `state` id means (`working` → `in-progress`, `awaiting` → `waiting`); undefined for an unknown id. */
export function phaseOfLegacyState(state: string): TaskPhase | undefined {
  return PHASE_OF_LEGACY_STATE[state];
}
