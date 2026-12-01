import { Check, ChevronDown } from "lucide-react";
import type { JSX } from "react";
import { type BoardViewChoice, boardViewsAsDropdown } from "../lib/board-view";
import { Button } from "./ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { Segmented } from "./ui/segmented";

/**
 * The board's view switch (docs/language.md N8): All tasks | Development |
 * Review | Chat | one per user type. Segmented up to five entries, a
 * dropdown past that. The selection is the caller's (persisted under
 * `harbormaster.board.view`).
 */
export function BoardViewSwitch({
  choices,
  selectedKey,
  onSelect,
}: {
  choices: readonly BoardViewChoice[];
  selectedKey: string;
  onSelect: (choice: BoardViewChoice) => void;
}): JSX.Element {
  const selected =
    choices.find((choice) => choice.key === selectedKey) ?? choices[0];
  if (boardViewsAsDropdown(choices.length)) {
    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            size="sm"
            variant="secondary"
            data-testid="board-view-switch"
            data-selected={selected?.key}
          >
            {selected?.label}
            <ChevronDown className="h-3.5 w-3.5" aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          {choices.map((choice) => (
            <DropdownMenuItem
              key={choice.key}
              data-testid={`board-view-${choice.key}`}
              onSelect={() => onSelect(choice)}
            >
              {choice.label}
              {choice.key === selectedKey && (
                <Check className="ml-auto h-3.5 w-3.5" aria-hidden />
              )}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }
  return (
    <Segmented
      size="sm"
      ariaLabel="Board view"
      testId="board-view-switch"
      data-selected={selected?.key}
      value={selected?.key ?? "all"}
      onValueChange={(key) => {
        const choice = choices.find((entry) => entry.key === key);
        if (choice) onSelect(choice);
      }}
      options={choices.map((choice) => ({
        value: choice.key,
        label: choice.label,
        testId: `board-view-${choice.key}`,
      }))}
    />
  );
}
