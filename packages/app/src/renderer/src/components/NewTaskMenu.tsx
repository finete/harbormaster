import { ChevronDown, Download, History } from "lucide-react";
import type { JSX } from "react";
import { useRef } from "react";
import { openImportDialog } from "../lib/import-dialog";
import { modKeyLabel } from "../lib/platform";
import { openResumeDialog } from "../lib/resume-dialog";
import { typeHint, useTaskTypes } from "../lib/task-types";
import { TypeIcon } from "./NewTaskPickers";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { Kbd } from "./ui/kbd";
import {
  SplitButton,
  SplitButtonMain,
  SplitButtonTrigger,
} from "./ui/split-button";

/**
 * The board header's "+ New task ▾" (docs/language.md N9): click opens the
 * composer on the default type (`launch.defaultType`); the menu lists every
 * type (label + description), a separator, then Import… (docs/import.md I4) and Resume… (R4).
 */
export function NewTaskMenu({
  onNewTask,
}: {
  /** Open the composer; `typeId` is the type picked in the menu (absent = the default type). */
  onNewTask: (typeId?: string) => void;
}): JSX.Element {
  const types = useTaskTypes();
  // A type pick opens the composer only once the menu is gone: Radix traps
  // focus inside it and hands focus back to the trigger on close, either of
  // which would swallow the composer's own focus (its prompt, or a Review
  // draft's PR field).
  const picked = useRef<string | null>(null);
  return (
    <SplitButton variant="default" size="sm">
      <SplitButtonMain
        data-testid="board-new-task-button"
        onClick={() => onNewTask()}
      >
        + New task
        <Kbd>{`${modKeyLabel()}N`}</Kbd>
      </SplitButtonMain>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <SplitButtonTrigger
            aria-label="New task by type"
            title="New task by type"
            data-testid="board-new-menu-trigger"
          >
            <ChevronDown className="h-3.5 w-3.5" />
          </SplitButtonTrigger>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="min-w-[16rem]"
          data-testid="board-new-menu"
          onCloseAutoFocus={(event) => {
            const typeId = picked.current;
            if (typeId === null) return;
            picked.current = null;
            event.preventDefault();
            onNewTask(typeId);
          }}
        >
          {types.map((type) => (
            <DropdownMenuItem
              key={type.id}
              data-testid={`board-new-type-${type.id}`}
              title={typeHint(type)}
              onSelect={() => {
                picked.current = type.id;
              }}
            >
              <TypeIcon type={type} className="size-4" />
              <span className="flex min-w-0 flex-col">
                <span>{type.label}</span>
                <span className="truncate text-[11px] text-muted-foreground">
                  {typeHint(type)}
                </span>
              </span>
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            data-testid="board-new-import"
            title="Bring in sessions from Claude Code, Codex, Pi, Cursor and herdr"
            onSelect={openImportDialog}
          >
            <Download />
            Import…
          </DropdownMenuItem>
          <DropdownMenuItem
            data-testid="board-new-resume"
            title="Continue a conversation from Claude Code, Codex, Pi, Cursor or herdr"
            onSelect={openResumeDialog}
          >
            <History />
            Resume…
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </SplitButton>
  );
}
