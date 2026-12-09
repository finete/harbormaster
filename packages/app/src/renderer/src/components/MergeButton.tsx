import { ChevronDown, GitMerge, Loader2, Timer, TimerOff } from "lucide-react";
import type { JSX, MouseEvent } from "react";
import { useEffect, useState } from "react";
import type { StageOption, Task } from "../../../preload/api";
import { useTaskTypes } from "../core-client";
import {
  autoMergeAction,
  mergeOption,
  mergeTaskMutation,
  setAutoMergeMutation,
} from "../lib/merge";
import { Button } from "./ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { Kbd } from "./ui/kbd";
import {
  SplitButton,
  SplitButtonMain,
  SplitButtonTrigger,
} from "./ui/split-button";

/**
 * Merge (`m` on the board): squash-merges the task's PR (approved, or no
 * review required) by moving it to its type's merging stage. Disabled,
 * with core's reason as its tooltip, while GitHub reports the PR
 * conflicted, behind or blocked.
 * While GitHub blocks it on required reviews or checks, its menu offers
 * "Merge when ready" (GitHub auto-merge), and "Cancel auto-merge" once on.
 * The parent renders it only when `canOfferMerge` holds.
 */
export function MergeButton({ task }: { task: Task }): JSX.Element {
  const types = useTaskTypes();
  const [option, setOption] = useState<StageOption | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const { id, type, updatedAt } = task;
  const auto = autoMergeAction(task.pr);

  useEffect(() => {
    void updatedAt;
    let cancelled = false;
    void mergeOption({ id, type }, types)
      .then((next) => {
        if (!cancelled) setOption(next);
      })
      .catch(() => {
        if (!cancelled) setOption(undefined);
      });
    return () => {
      cancelled = true;
    };
  }, [id, type, updatedAt, types]);

  async function run(action: () => Promise<void>): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      await action();
    } finally {
      setBusy(false);
    }
  }

  const disabled = busy || !option?.available;
  const title =
    option && !option.available
      ? option.unavailableReason
      : (option?.notice ?? "Merge the pull request (m on the board)");
  const label = (
    <>
      {busy ? (
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
      ) : (
        <GitMerge className="h-3.5 w-3.5" />
      )}
      Merge
      <Kbd>m</Kbd>
    </>
  );
  const onMerge = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    void run(() => mergeTaskMutation(task, types));
  };

  return (
    <span data-testid={`merge-button-wrapper-${task.id}`} title={title}>
      {auto ? (
        <SplitButton variant="default" size="sm">
          <SplitButtonMain
            disabled={disabled}
            onClick={onMerge}
            data-testid={`merge-button-${task.id}`}
          >
            {label}
          </SplitButtonMain>
          <DropdownMenu>
            <DropdownMenuTrigger asChild disabled={busy}>
              <SplitButtonTrigger
                aria-label="Merge…"
                title="Merge…"
                data-testid={`merge-button-menu-trigger-${task.id}`}
              >
                <ChevronDown className="h-3.5 w-3.5" />
              </SplitButtonTrigger>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-[14rem]">
              <DropdownMenuItem
                data-testid={
                  auto === "enable" ? "merge-when-ready" : "cancel-auto-merge"
                }
                onSelect={() =>
                  void run(() =>
                    setAutoMergeMutation(task.id, auto === "enable"),
                  )
                }
              >
                {auto === "enable" ? <Timer /> : <TimerOff />}
                <span className="flex-1">
                  {auto === "enable" ? "Merge when ready" : "Cancel auto-merge"}
                </span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </SplitButton>
      ) : (
        <Button
          size="sm"
          disabled={disabled}
          onClick={onMerge}
          data-testid={`merge-button-${task.id}`}
        >
          {label}
        </Button>
      )}
    </span>
  );
}
