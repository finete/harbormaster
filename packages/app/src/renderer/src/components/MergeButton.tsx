import { GitMerge, Loader2 } from "lucide-react";
import type { JSX } from "react";
import { useEffect, useState } from "react";
import type { StageOption, Task } from "../../../preload/api";
import { useTaskTypes } from "../core-client";
import { mergeOption, mergeTaskMutation } from "../lib/merge";
import { Button } from "./ui/button";
import { Kbd } from "./ui/kbd";

/**
 * Merge (`m` on the board): squash-merges the task's PR (approved, or no
 * review required) by moving it to its type's merging stage. Disabled, with core's reason as its
 * tooltip, while GitHub reports the PR conflicted, behind or blocked.
 * The parent renders it only when `canOfferMerge` holds.
 */
export function MergeButton({ task }: { task: Task }): JSX.Element {
  const types = useTaskTypes();
  const [option, setOption] = useState<StageOption | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const { id, type, updatedAt } = task;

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

  const disabled = busy || !option?.available;
  return (
    <span
      data-testid={`merge-button-wrapper-${task.id}`}
      title={
        option && !option.available
          ? option.unavailableReason
          : (option?.notice ?? "Merge the pull request (m on the board)")
      }
    >
      <Button
        size="sm"
        disabled={disabled}
        onClick={async (event) => {
          event.stopPropagation();
          if (disabled) return;
          setBusy(true);
          try {
            await mergeTaskMutation(task, types);
          } finally {
            setBusy(false);
          }
        }}
        data-testid={`merge-button-${task.id}`}
      >
        {busy ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
        ) : (
          <GitMerge className="h-3.5 w-3.5" />
        )}
        Merge
        <Kbd>m</Kbd>
      </Button>
    </span>
  );
}
