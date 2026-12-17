import { Trash2 } from "lucide-react";
import type { JSX } from "react";
import type { Task } from "../../../preload/api";
import { deleteArchivedTaskMutation } from "../lib/task-mutations";
import { cn } from "../lib/utils";

export function DeleteArchivedTaskButton({
  task,
  className,
}: {
  task: Task;
  className: string;
}): JSX.Element {
  return (
    <button
      type="button"
      aria-label={`Delete permanently: ${task.title}`}
      title="Delete permanently"
      className={cn(
        "invisible absolute flex h-5 w-5 items-center justify-center rounded text-muted-foreground hover:bg-destructive/10 hover:text-destructive focus-visible:text-destructive",
        className,
      )}
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        void deleteArchivedTaskMutation(task);
      }}
    >
      <Trash2 className="h-3.5 w-3.5" />
    </button>
  );
}
