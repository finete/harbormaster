import { Settings2, X } from "lucide-react";
import type { JSX, RefObject } from "react";
import { useEffect, useRef } from "react";
import type { Task } from "../../../preload/api";
import { useMessagingStates, usePresenceMap } from "../core-client";
import {
  catchUpKey,
  catchUpLines,
  catchUpSubtitle,
  shortenPullRequestUrls,
} from "../lib/catch-up-lines";
import { parseInline } from "../lib/inbox-markdown";
import { isOutsideKeyScope, isTypingTarget } from "../lib/keyboard-guard";
import { deriveMessagingChips } from "../lib/task-messaging-chips";
import type { HeldCatchUp } from "../lib/use-catch-up";
import { cn } from "../lib/utils";
import { InlineMarkdown } from "./InlineMarkdown";
import { Button } from "./ui/button";

/**
 * "What was this about?" over the middle of a task's panes
 * (docs/catch-me-up.md). An overlay: resizing the terminal instead would
 * make a fullscreen agent redraw. The keyboard belongs to the terminal
 * under it, never to the card.
 */
export function CatchUpCard({
  held,
  task,
  hostRef,
  onClose,
  onNothingToSay,
  onOpenSettings,
}: {
  held: HeldCatchUp;
  task: Task;
  /** The panes the card covers; keys aimed elsewhere leave it alone. */
  hostRef: RefObject<HTMLElement | null>;
  onClose(): void;
  /** Its only line went away (the agent stopped asking). */
  onNothingToSay(): void;
  onOpenSettings(): void;
}): JSX.Element | null {
  const presence = usePresenceMap()[task.id];
  const messaging = useMessagingStates().get(task.id);
  const cardRef = useRef<HTMLElement>(null);
  const lines = catchUpLines({
    catchUp: held.catchUp,
    task,
    presence,
    waitingOnParent: deriveMessagingChips(messaging, Date.now())
      .suppressAttention,
  });
  const showing = lines.length > 0;

  useEffect(() => {
    if (!showing) {
      onNothingToSay();
      return;
    }
    focusTerminal(hostRef.current);
    const onKeyDown = (event: KeyboardEvent): void => {
      if (isOutsideKeyScope(event.target, hostRef.current)) return;
      const focusInCard =
        event.target instanceof Node &&
        cardRef.current?.contains(event.target) === true;
      const action = catchUpKey(event, focusInCard);
      if (action === "ignore") return;
      if (action === "close") {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [showing, hostRef, onClose, onNothingToSay]);

  if (!showing) return null;
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: only keeps a click from taking focus off the terminal.
    <div
      className="absolute inset-x-0 bottom-0 top-7 z-20 flex items-center justify-center p-4"
      data-testid="catch-up"
      onMouseDown={(event) => event.preventDefault()}
    >
      <button
        type="button"
        tabIndex={-1}
        aria-label="Close catch-up"
        className="absolute inset-0 cursor-default bg-background/70"
        data-testid="catch-up-backdrop"
        onClick={onClose}
      />
      <section
        ref={cardRef}
        aria-label="Catch-up"
        className="relative flex max-h-full w-full max-w-[520px] flex-col rounded-lg border border-border bg-card"
        data-testid="catch-up-card"
      >
        <div className="flex items-start gap-2 pb-3 pl-4 pr-2 pt-3">
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-semibold">{task.title}</h3>
            <p
              className="mt-0.5 text-[13px] text-muted-foreground"
              data-testid="catch-up-subtitle"
            >
              {catchUpSubtitle(
                held.catchUp,
                held.at,
                presence?.runningTurn === true,
              )}
            </p>
          </div>
          <Button
            size="sm"
            variant="ghost"
            className="w-7 p-0"
            aria-label="Close"
            data-testid="catch-up-close"
            onClick={onClose}
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
        <dl className="grid min-h-0 grid-cols-[76px_minmax(0,1fr)] gap-3 overflow-y-auto px-4 pb-4 text-sm">
          {lines.map((line) => (
            <div key={line.label} className="contents">
              <dt
                className={cn(
                  "text-[13px]",
                  line.label === "Needs you"
                    ? "text-status-needsYou"
                    : "text-muted-foreground",
                )}
              >
                {line.label}
              </dt>
              <dd
                className="break-words"
                data-testid={`catch-up-${line.label.toLowerCase().replace(" ", "-")}`}
              >
                <InlineMarkdown
                  tokens={parseInline(shortenPullRequestUrls(line.text))}
                />
              </dd>
            </div>
          ))}
        </dl>
        <div className="flex items-center justify-between gap-2 border-t border-border py-1.5 pl-2 pr-4">
          <Button
            size="sm"
            variant="ghost"
            data-testid="catch-up-settings"
            onClick={onOpenSettings}
          >
            <Settings2 className="h-3.5 w-3.5" />
            Catch-up settings
          </Button>
          <span className="text-[13px] text-muted-foreground">
            Esc or start typing to close
          </span>
        </div>
      </section>
    </div>
  );
}

/** A task opened from the sidebar leaves focus on its row, where typing goes nowhere. */
function focusTerminal(host: HTMLElement | null): void {
  const focused = document.activeElement;
  if (isTypingTarget(focused) || focused?.closest('[role="dialog"]')) return;
  const terminal =
    host?.querySelector<HTMLElement>(".active-group .xterm-helper-textarea") ??
    host?.querySelector<HTMLElement>(".xterm-helper-textarea");
  if (terminal) terminal.focus();
  else if (focused instanceof HTMLElement) focused.blur();
}
