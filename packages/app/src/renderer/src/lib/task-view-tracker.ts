import type { CatchUp } from "../../../preload/api";

export const MARK_AFTER_MS = 10_000;
export const MARK_EVERY_MS = 60_000;
export const INPUT_FRESH_MS = 2 * 60_000;

export interface TaskViewTrackerDeps {
  getCatchUp(): Promise<CatchUp | undefined>;
  markViewed(): void;
  onArrival(arrival: {
    catchUp: CatchUp | undefined;
    /** The user was already typing when the answer came. */
    typed: boolean;
    /** Since this task was last looked at in this window. */
    awayMs: number;
  }): void;
}

/** When a task counts as looked at (docs/catch-me-up.md D2, D3). */
export class TaskViewTracker {
  private looking = false;
  private visit = 0;
  private seen = false;
  private typed = false;
  private lastInputAt = 0;
  private lastLookedAt = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly deps: TaskViewTrackerDeps) {}

  /** `inputAt`: the window's last input; a stale one means nobody is there yet. */
  setLooking(looking: boolean, inputAt = Date.now()): void {
    if (looking === this.looking) return;
    this.looking = looking;
    if (looking) {
      this.lastInputAt = inputAt;
      if (this.inputIsFresh()) void this.arrive();
      return;
    }
    if (this.inputIsFresh()) {
      this.lastLookedAt = Date.now();
      if (this.seen) this.deps.markViewed();
    }
    this.endVisit();
  }

  input(typing: boolean): void {
    if (!this.looking) return;
    const returned = !this.inputIsFresh();
    this.lastInputAt = Date.now();
    if (returned) void this.arrive();
    else this.lastLookedAt = Date.now();
    if (typing) this.typed = true;
  }

  private async arrive(): Promise<void> {
    this.endVisit();
    const visit = this.visit;
    const awayMs = Date.now() - this.lastLookedAt;
    this.lastLookedAt = Date.now();
    const catchUp = await this.deps.getCatchUp().catch(() => undefined);
    if (visit !== this.visit) return;
    this.deps.onArrival({ catchUp, typed: this.typed, awayMs });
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
