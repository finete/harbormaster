import { Check, Shapes } from "lucide-react";
import type { JSX } from "react";
import type { Task } from "../../../preload/api";
import { useTaskTypes } from "../core-client";
import { changeTaskTypeMutation } from "../lib/task-mutations";
import { taskTypeId } from "../lib/task-stage";
import { Button } from "./ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";

/**
 * "Change type…" in the workspace header: lists the task's possible types.
 * Picking one asks core to change it; a refusal (the task lacks what the
 * type needs) turns into the "Continue as <type>" question
 * (`changeTaskTypeMutation`). The current type is shown checked and is not
 * a choice.
 */
export function ChangeTypeMenu({
  task,
  disabled,
}: {
  task: Task;
  disabled?: boolean;
}): JSX.Element | null {
  const types = useTaskTypes();
  const current = taskTypeId(task);
  if (types.length < 2) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          size="sm"
          variant="ghost"
          disabled={disabled}
          data-testid={`change-type-button-${task.id}`}
          title="Change this task's type; if it lacks what the type needs you can Continue as that type"
          onClick={(event) => event.stopPropagation()}
        >
          <Shapes className="h-3.5 w-3.5" />
          Change type…
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" data-testid="change-type-menu">
        {types.map((type) => (
          <DropdownMenuItem
            key={type.id}
            disabled={type.id === current}
            data-testid={`change-type-option-${type.id}`}
            onSelect={() => void changeTaskTypeMutation(task, type, types)}
          >
            {type.label}
            {type.id === current && (
              <Check className="ml-auto h-3.5 w-3.5" aria-hidden />
            )}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
