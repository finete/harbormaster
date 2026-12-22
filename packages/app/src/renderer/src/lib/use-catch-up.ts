import {
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import type { CatchUp, Task } from "../../../preload/api";
import { presenceNow } from "../core-client";
import { catchUpLines, isTyping } from "./catch-up-lines";
import { useConfigValues } from "./config-values";
import { isOutsideKeyScope } from "./keyboard-guard";
import { TaskViewTracker } from "./task-view-tracker";
import { lastWindowInputAt } from "./window-input";

export interface HeldCatchUp {
  catchUp: CatchUp;
  /** When the user came back (ms). */
  at: number;
  open: boolean;
}

/** How long a card left open survives a quick look elsewhere; after that its text is old. */
const KEEP_OPEN_MS = 10 * 60_000;

/** Tracks looking at one task and holds the catch-up it earned (docs/catch-me-up.md). */
export function useCatchUp(input: {
  task: Task | undefined;
  taskId: string;
  /** On screen, with its panes in place. */
  active: boolean;
  hostRef: RefObject<HTMLElement | null>;
}): {
  held: HeldCatchUp | undefined;
  close(): void;
  reopen(): void;
  drop(): void;
} {
  const { task, taskId, active, hostRef } = input;
  const enabled = useConfigValues()?.values["catchUp.enabled"] === true;
  const [held, setHeld] = useState<HeldCatchUp>();
  const taskRef = useRef(task);
  taskRef.current = task;

  const [tracker] = useState(
    () =>
      new TaskViewTracker({
        getCatchUp: () => window.harbormaster.core.getCatchUp(taskId),
        markViewed: () => markViewed(taskId),
        onArrival: (catchUp, typed) => {
          const now = Date.now();
          if (catchUp && hasContent(catchUp, taskRef.current)) {
            setHeld({ catchUp, at: now, open: !typed });
            return;
          }
          setHeld((current) =>
            current && now - current.at < KEEP_OPEN_MS ? current : undefined,
          );
        },
      }),
  );

  const close = useCallback(() => {
    setHeld((current) => current && { ...current, open: false });
    markViewed(taskId);
  }, [taskId]);
  const reopen = useCallback(
    () => setHeld((current) => current && { ...current, open: true }),
    [],
  );

  const drop = useCallback(() => setHeld(undefined), []);

  useEffect(() => {
    if (!active || !enabled) return;
    const onFocus = (): void => tracker.setLooking(true);
    const onBlur = (): void => tracker.setLooking(false);
    const onPointer = (): void => tracker.input(false);
    const onKeyDown = (event: KeyboardEvent): void =>
      tracker.input(
        isTyping(event) && !isOutsideKeyScope(event.target, hostRef.current),
      );
    if (document.hasFocus()) tracker.setLooking(true, lastWindowInputAt());
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    window.addEventListener("pointermove", onPointer, true);
    window.addEventListener("pointerdown", onPointer, true);
    window.addEventListener("wheel", onPointer, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("pointermove", onPointer, true);
      window.removeEventListener("pointerdown", onPointer, true);
      window.removeEventListener("wheel", onPointer, true);
      window.removeEventListener("keydown", onKeyDown, true);
      tracker.setLooking(false);
    };
  }, [active, enabled, tracker, hostRef]);

  useEffect(() => {
    if (active && enabled) return;
    setHeld((current) => (current?.open && enabled ? current : undefined));
  }, [active, enabled]);

  return { held, close, reopen, drop };
}

function markViewed(taskId: string): void {
  void window.harbormaster.core.markTaskViewed(taskId).catch(() => {});
}

function hasContent(catchUp: CatchUp, task: Task | undefined): boolean {
  if (!task) return catchUp.about !== undefined;
  const presence = presenceNow(task.id);
  return (
    catchUpLines({ catchUp, task, presence, waitingOnParent: false }).length > 0
  );
}
