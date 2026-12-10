// The task filter field shared by the sidebar and the board: a search icon,
// a clear button while there is text, and Esc that clears the text first
// and leaves the field on a second press.
import { Search, X } from "lucide-react";
import type { JSX, RefObject } from "react";
import { cn } from "../lib/utils";

export function FilterInput({
  value,
  onChange,
  inputRef,
  testId,
  className,
  escapeGuard,
  blurOnEnter = false,
}: {
  value: string;
  onChange: (value: string) => void;
  inputRef: RefObject<HTMLInputElement>;
  /** `data-testid` of the field; the clear button gets `<testId>-clear`. */
  testId: string;
  className?: string;
  /** True while Esc belongs to something else (it just cancelled a drag). */
  escapeGuard?: () => boolean;
  /** Enter leaves the field (back to the surrounding keys). */
  blurOnEnter?: boolean;
}): JSX.Element {
  return (
    <div className={cn("relative", className)}>
      <Search
        className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
        aria-hidden
      />
      <input
        ref={inputRef}
        type="text"
        data-testid={testId}
        aria-label="Filter tasks"
        placeholder="Filter tasks…"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && blurOnEnter) {
            event.preventDefault();
            event.currentTarget.blur();
            return;
          }
          if (event.key !== "Escape" || escapeGuard?.()) return;
          event.preventDefault();
          if (value) onChange("");
          else event.currentTarget.blur();
        }}
        spellCheck={false}
        className="h-8 w-full rounded-lg border border-input bg-background pl-8 pr-7 text-[13px] text-foreground transition-colors duration-[120ms] ease-out placeholder:text-muted-foreground/70 focus-visible:border-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      />
      {value && (
        <button
          type="button"
          data-testid={`${testId}-clear`}
          aria-label="Clear filter"
          title="Clear (Esc)"
          onClick={() => {
            onChange("");
            inputRef.current?.focus();
          }}
          className="absolute right-1.5 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <X className="h-3 w-3" aria-hidden />
        </button>
      )}
    </div>
  );
}
