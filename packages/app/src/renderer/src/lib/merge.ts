// Merge: the one-click path to the task type's merging stage (the stage
// whose behavior is `deploy`, Deploying in the built-in Development type).
// Shared by TaskActions' Merge button and the board's `m` key. Core decides
// whether the merge can happen and why not (`listStageOptions`, from the
// PR's merge state); this only finds the stage and asks before merging.
// "Merge when ready" hands the merge to GitHub auto-merge instead.
import type {
  StageOption,
  Task,
  TaskTypeDefinition,
} from "../../../preload/api";
import { requestConfirm } from "../confirm";
import { describeThrown, pushToast } from "../toast";
import { typeOf } from "./task-stage";

/** The stage of the task's type whose entry squash-merges the PR, if it has one. */
export function mergeStageId(
  task: Pick<Task, "type">,
  types: readonly TaskTypeDefinition[],
): string | undefined {
  return typeOf(types, task.type)?.stages.find(
    (stage) => stage.behavior === "deploy",
  )?.id;
}

/**
 * Whether to offer Merge: the task's own open PR, approved (or its base
 * requires no review, where GitHub reports no decision), with a merging
 * stage to enter. While auto-merge is on it stays offered whatever the
 * review state, so Cancel auto-merge is always reachable.
 */
export function canOfferMerge(
  task: Pick<Task, "type" | "pr" | "environment">,
  types: readonly TaskTypeDefinition[],
): boolean {
  const pr = task.pr;
  return (
    pr !== undefined &&
    pr.role !== "reviewer" &&
    pr.state === "open" &&
    (pr.reviewDecision === "APPROVED" ||
      pr.reviewDecision === undefined ||
      pr.autoMerge === true) &&
    task.environment === undefined &&
    mergeStageId(task, types) !== undefined
  );
}

/**
 * What "Merge when ready" can do for the PR now: turn GitHub auto-merge on
 * (GitHub blocks it on required reviews or checks still to pass), turn it
 * off, or nothing.
 */
export function autoMergeAction(
  pr: Task["pr"],
): "enable" | "disable" | undefined {
  if (pr?.state !== "open") return undefined;
  if (pr.autoMerge) return "disable";
  return pr.mergeStateStatus === "BLOCKED" ? "enable" : undefined;
}

/** "Merge when ready" (asked first, like Merge) or Cancel auto-merge; GitHub's refusal surfaces as an error toast. */
export async function setAutoMergeMutation(
  task: Pick<Task, "id" | "pr">,
  enabled: boolean,
): Promise<void> {
  try {
    if (enabled) {
      const confirmed = await requestConfirm({
        title: `Merge PR #${task.pr?.number ?? ""} when ready?`,
        message:
          "GitHub squash-merges it once its required reviews and checks pass.",
        confirmLabel: "Merge when ready",
        enterConfirms: true,
      });
      if (!confirmed) return;
    }
    await window.harbormaster.core.setAutoMerge(task.id, enabled);
  } catch (error) {
    pushToast(describeThrown(error), "error");
  }
}

/** Core's view of entering the merging stage now (availability, reason, notice). */
export async function mergeOption(
  task: Pick<Task, "id" | "type">,
  types: readonly TaskTypeDefinition[],
): Promise<StageOption | undefined> {
  const stageId = mergeStageId(task, types);
  if (!stageId) return undefined;
  const options = await window.harbormaster.core.listStageOptions(task.id);
  return options.find((option) => option.stageId === stageId);
}

const merging = new Set<string>();

/** Ask, then squash-merge through the merging stage; a refusal or failure surfaces as an error toast. */
export async function mergeTaskMutation(
  task: Pick<Task, "id" | "type" | "pr">,
  types: readonly TaskTypeDefinition[],
): Promise<void> {
  if (merging.has(task.id)) return;
  merging.add(task.id);
  try {
    const option = await mergeOption(task, types);
    if (!option) return;
    if (!option.available) {
      pushToast(
        option.unavailableReason ?? "This pull request cannot merge now",
        "error",
      );
      return;
    }
    const confirmed = await requestConfirm({
      title: `Merge PR #${task.pr?.number ?? ""}?`,
      message: option.notice ?? `Moves the task to ${option.label}.`,
      confirmLabel: "Merge",
      enterConfirms: true,
    });
    if (!confirmed) return;
    await window.harbormaster.core.moveTask(task.id, option.stageId);
  } catch (error) {
    pushToast(describeThrown(error), "error");
  } finally {
    merging.delete(task.id);
  }
}
