// Model of the "Move to…" picker (MoveToDialog): which of the task's stages
// it lists, which one is preselected, and the `moveTask` call a confirm
// makes. Pure and free of React so each rule is a table test
// (tests/move-to-model.test.ts). Core's `listStageOptions` decides what each
// stage is for this task (availability, inputs, what entering it does); this
// only arranges it.
import type { StageMoveOptions, StageOption } from "../../../preload/api";

/** What a confirmed picker hands back: the stage and the options for `moveTask`. */
export interface MoveChoice {
  stageId: string;
  options: StageMoveOptions;
}

/**
 * The stages the picker lists: every stage of the task's type except the
 * Done stage, which has its own verbs (Done and Drop ask the cleanup
 * question; `moveTask` refuses it).
 */
export function pickerStages(options: readonly StageOption[]): StageOption[] {
  return options.filter((option) => option.phase !== "done");
}

/** Whether a stage can be chosen: available, and not where the task already is. */
export function isSelectable(option: StageOption): boolean {
  return option.available && option.current !== true;
}

/**
 * The stage preselected on open: the caller's preference (a drop on a stage
 * column) when it can be chosen, else core's suggested stage (the next one,
 * so `r` + Enter lands on In review), else the first stage that can be
 * chosen. `undefined` when nothing can.
 */
export function initialStageId(
  options: readonly StageOption[],
  preferred?: string,
): string | undefined {
  const stages = pickerStages(options);
  const wanted = preferred
    ? stages.find((option) => option.stageId === preferred)
    : undefined;
  if (wanted && isSelectable(wanted)) return wanted.stageId;
  const suggested = stages.find(
    (option) => option.suggested === true && isSelectable(option),
  );
  if (suggested) return suggested.stageId;
  return stages.find(isSelectable)?.stageId;
}

/**
 * The selection after the options (re)load: the user's pick if it can still
 * be chosen (they may have moved off the default while loading), else the
 * initial one.
 */
export function selectionAfterLoad(
  options: readonly StageOption[],
  current: string | undefined,
  preferred?: string,
): string | undefined {
  const pick = pickerStages(options).find(
    (option) => option.stageId === current,
  );
  if (pick && isSelectable(pick)) return current;
  return initialStageId(options, preferred);
}

/** The `moveTask` call for a confirmed pick: only the non-blank inputs are sent. */
export function buildMoveChoice(
  option: StageOption,
  inputs: Readonly<Record<string, string>>,
): MoveChoice {
  const given: Record<string, string> = {};
  for (const field of option.fields) {
    const value = inputs[field.id]?.trim();
    if (value) given[field.id] = value;
  }
  return {
    stageId: option.stageId,
    options: Object.keys(given).length > 0 ? { inputs: given } : {},
  };
}

/** "Unavailable: <reason>" line of a stage that cannot be chosen; the current stage reads "Current stage". */
export function stageStatusLine(option: StageOption): string | undefined {
  if (option.current) return "Current stage";
  if (!option.available) {
    return `Unavailable: ${option.unavailableReason ?? "not for this task"}`;
  }
  return undefined;
}
