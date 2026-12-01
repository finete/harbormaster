import type { JSX, KeyboardEvent } from "react";
import { useEffect, useRef, useState } from "react";
import type { StageOption } from "../../../preload/api";
import {
  buildMoveChoice,
  isSelectable,
  type MoveChoice,
  pickerStages,
  selectionAfterLoad,
  stageStatusLine,
} from "../lib/move-to-model";
import { TASK_PHASE_TITLES } from "../lib/task-stage";
import { cn } from "../lib/utils";
import { Button } from "./ui/button";
import { Dialog, DialogFooter } from "./ui/dialog";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

export type { MoveChoice };

/**
 * The "Move to…" picker: the one entry point to the `moveTask` verb, shared
 * by the workspace header's Move to… button, the board's `r` key and a drop
 * on a stage that does something on entry. The stages (and, per task,
 * whether each applies, which inputs it takes and what entering it will do)
 * come from core (`listStageOptions`) — nothing here knows what any stage
 * does; it only renders core's labels, inputs and notices. Core's suggested
 * stage (the next one) is preselected, so Enter right away confirms it
 * (`r`, Enter reaches In review). An Enter pressed before the stages have
 * loaded is held and applied once they do. Cancel aborts with nothing moved.
 */
export function MoveToDialog({
  taskId,
  preselect,
  onCancel,
  onConfirm,
}: {
  /** Open for this task; `null` = closed. */
  taskId: string | null;
  /** A stage to preselect instead of core's suggestion (a drop on its column). */
  preselect?: string;
  onCancel: () => void;
  onConfirm: (choice: MoveChoice) => void;
}): JSX.Element {
  const [stages, setStages] = useState<StageOption[] | null>(null);
  const [selected, setSelected] = useState<string | undefined>(undefined);
  const [inputs, setInputs] = useState<Record<string, string>>({});
  // An Enter that arrived before the stages did: applied when they load.
  const confirmOnLoad = useRef(false);
  // Dialog focuses the first focusable element on open: this wrapper
  // (tabIndex -1), so Enter confirms the preselected stage even before the
  // stages have loaded — never the Cancel button.
  const bodyRef = useRef<HTMLDivElement | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `onConfirm` is only read for a held Enter right after the load, and a stale one is the same call for this open dialog.
  useEffect(() => {
    setStages(null);
    setSelected(undefined);
    setInputs({});
    confirmOnLoad.current = false;
    if (!taskId) return;
    let cancelled = false;
    void window.harbormaster.core
      .listStageOptions(taskId)
      .then((all) => {
        if (cancelled) return;
        setStages(all);
        const pick = selectionAfterLoad(all, undefined, preselect);
        setSelected(pick);
        if (confirmOnLoad.current) {
          confirmOnLoad.current = false;
          const option = all.find((stage) => stage.stageId === pick);
          if (option && isSelectable(option)) {
            onConfirm(buildMoveChoice(option, {}));
          }
        }
      })
      .catch(() => {
        if (!cancelled) setStages([]);
      });
    return () => {
      cancelled = true;
    };
  }, [taskId, preselect]);

  // Once the stages render, hand focus to the selected radio (arrow keys
  // then switch stages), unless the user already focused something else.
  useEffect(() => {
    if (!stages || document.activeElement !== bodyRef.current) return;
    bodyRef.current
      ?.querySelector<HTMLInputElement>('input[type="radio"]:checked')
      ?.focus();
  }, [stages]);

  const listed = stages ? pickerStages(stages) : [];
  const selectedStage = listed.find((stage) => stage.stageId === selected);
  const canConfirm = selectedStage ? isSelectable(selectedStage) : false;

  function handleConfirm(): void {
    if (stages === null) {
      confirmOnLoad.current = true;
      return;
    }
    if (!selectedStage || !isSelectable(selectedStage)) return;
    onConfirm(buildMoveChoice(selectedStage, inputs));
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key !== "Enter" || event.defaultPrevented) return;
    // A focused button handles Enter itself (Cancel must stay Cancel).
    if ((event.target as HTMLElement).tagName === "BUTTON") return;
    event.preventDefault();
    handleConfirm();
  }

  return (
    <Dialog
      open={taskId !== null}
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
      title="Move to…"
      testId="move-to-picker"
    >
      {/* biome-ignore lint/a11y/noStaticElementInteractions: Enter-to-confirm boundary for the whole picker; the controls inside are the interactive elements. */}
      <div
        ref={bodyRef}
        tabIndex={-1}
        className="outline-none"
        onKeyDown={onKeyDown}
      >
        <fieldset
          className="flex flex-col gap-2"
          data-testid="move-to-picker-stages"
          aria-busy={stages === null}
        >
          {listed.map((stage) => {
            const status = stageStatusLine(stage);
            const choosable = isSelectable(stage);
            return (
              <label
                key={stage.stageId}
                className={cn(
                  // Radio card (design system "Cards"): hairline, selected =
                  // border-primary, hover = border-foreground/20.
                  "flex cursor-pointer items-start gap-2.5 rounded-lg border border-border bg-card px-3 py-2 text-sm transition-colors duration-[120ms] ease-out hover:border-foreground/20",
                  selected === stage.stageId &&
                    "border-primary hover:border-primary",
                  !choosable && "cursor-not-allowed opacity-50",
                )}
                title={stage.unavailableReason}
              >
                <input
                  type="radio"
                  name="move-to-stage"
                  className="mt-1 accent-primary"
                  value={stage.stageId}
                  checked={selected === stage.stageId}
                  disabled={!choosable}
                  onChange={() => setSelected(stage.stageId)}
                  data-testid={`move-to-picker-stage-${stage.stageId}`}
                />
                <span className="flex flex-col">
                  <span>
                    {stage.label}
                    <span className="ml-1.5 text-[11px] text-muted-foreground">
                      {TASK_PHASE_TITLES[stage.phase]}
                    </span>
                  </span>
                  <span className="text-[13px] text-muted-foreground">
                    {status ?? stage.description}
                  </span>
                </span>
              </label>
            );
          })}
          {stages === null && (
            <span className="text-xs text-muted-foreground">Loading…</span>
          )}
        </fieldset>

        {selectedStage?.notice && (
          <p
            className="mt-3 rounded-lg border border-border bg-muted px-3 py-2 text-[13px] text-muted-foreground"
            data-testid="move-to-picker-notice"
          >
            {selectedStage.notice}
          </p>
        )}

        {selectedStage?.fields.map((field) => (
          <div key={field.id} className="mt-3 flex flex-col gap-1">
            <Label htmlFor={`move-to-field-${field.id}`}>
              {field.label}
              {field.optional ? " (optional)" : ""}
            </Label>
            <Input
              id={`move-to-field-${field.id}`}
              data-testid={`move-to-picker-field-${field.id}`}
              value={inputs[field.id] ?? ""}
              onChange={(event) =>
                setInputs((previous) => ({
                  ...previous,
                  [field.id]: event.target.value,
                }))
              }
              placeholder={field.placeholder}
            />
          </div>
        ))}
      </div>

      <DialogFooter>
        <Button
          variant="ghost"
          size="sm"
          onClick={onCancel}
          data-testid="move-to-picker-cancel"
        >
          Cancel
        </Button>
        <Button
          size="sm"
          disabled={stages !== null && !canConfirm}
          onClick={handleConfirm}
          data-testid="move-to-picker-confirm"
        >
          Move
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
