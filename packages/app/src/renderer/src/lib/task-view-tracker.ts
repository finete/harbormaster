// When a task counts as looked at (docs/catch-me-up.md D2, D3): on screen,
// window focused, and some input in the last two minutes. Without the input
// rule a window left in front overnight would never earn a catch-up, and a
// timer that wakes after sleep would mark the task before the user is back.
// Free of React and the DOM (tests/task-view-tracker.test.ts).
import type { CatchUp } from "../../../preload/api";

export const MARK_AFTER_MS = 10_000;
export const MARK_EVERY_MS = 60_000;
export const INPUT_FRESH_MS = 2 * 60_000;

export interface TaskViewTrackerDeps {
  getCatchUp(): Promise<CatchUp | undefined>;
  markViewed(): void;
  /** Asked on every arrival. `typed`: the user was already typing when the answer came. */
  onArrival(catchUp: CatchUp | undefined, typed: boolean): void;
}

export class TaskViewTracker {
  private looking = false;
  private visit = 0;
  private seen = false;
  private typed = false;
  private lastInputAt = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly deps: TaskViewTrackerDeps) {}

  /**
   * `inputAt`: the window's last input. A task that came on screen by itself
   * while nobody was there waits for the user's next input.
   */
  setLooking(looking: boolean, inputAt = Date.now()): void {
    if (looking === this.looking) return;
    this.looking = looking;
    if (looking) {
      this.lastInputAt = inputAt;
      if (this.inputIsFresh()) void this.arrive();
      return;
    }
    if (this.seen && this.inputIsFresh()) this.deps.markViewed();
    this.endVisit();
  }

  input(typing: boolean): void {
    if (!this.looking) return;
    const returned = !this.inputIsFresh();
    this.lastInputAt = Date.now();
    if (returned) void this.arrive();
    if (typing) this.typed = true;
  }

  /** The catch-up is read before any mark is written, or it would compare with itself. */
  private async arrive(): Promise<void> {
    this.endVisit();
    const visit = this.visit;
    const catchUp = await this.deps.getCatchUp().catch(() => undefined);
    if (visit !== this.visit) return;
    this.deps.onArrival(catchUp, this.typed);
    this.markIn(MARK_AFTER_MS);
  }

  private markIn(ms: number): void {
    this.timer = setTimeout(() => {
      if (!this.inputIsFresh()) return;
      this.seen = true;
      this.deps.markViewed();
      this.markIn(MARK_EVERY_MS);
    }, ms);
  }

  private endVisit(): void {
    this.visit++;
    this.seen = false;
    this.typed = false;
    clearTimeout(this.timer);
  }

  private inputIsFresh(): boolean {
    return Date.now() - this.lastInputAt < INPUT_FRESH_MS;
  }
}
