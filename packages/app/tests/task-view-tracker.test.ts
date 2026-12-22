import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CatchUp } from "../src/preload/api";
import { TaskViewTracker } from "../src/renderer/src/lib/task-view-tracker";

const CATCH_UP: CatchUp = { since: "2026-12-01T00:00:00.000Z" };

describe("TaskViewTracker", () => {
  let result: CatchUp | undefined;
  const calls: string[] = [];
  const onArrival = vi.fn();
  let tracker: TaskViewTracker;
  const marks = (): number => calls.filter((call) => call === "mark").length;
  const reads = (): number => calls.filter((call) => call === "read").length;
  const pass = (seconds: number): Promise<unknown> =>
    vi.advanceTimersByTimeAsync(seconds * 1000);

  beforeEach(() => {
    vi.useFakeTimers();
    result = undefined;
    calls.length = 0;
    onArrival.mockClear();
    tracker = new TaskViewTracker({
      getCatchUp: async () => {
        calls.push("read");
        return result;
      },
      markViewed: () => calls.push("mark"),
      onArrival,
    });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads first, marks after 10 s, then every minute, and on leaving", async () => {
    tracker.setLooking(true);
    await pass(9);
    expect(calls).toEqual(["read"]);
    await pass(1);
    expect(calls).toEqual(["read", "mark"]);
    tracker.input(false);
    await pass(60);
    expect(marks()).toBe(2);
    tracker.setLooking(false);
    expect(marks()).toBe(3);
    await pass(600);
    expect(marks()).toBe(3);
  });

  it("a glance under 10 s is not a look", async () => {
    tracker.setLooking(true);
    await pass(9);
    tracker.setLooking(false);
    await pass(60);
    expect(marks()).toBe(0);
  });

  it("stops marking two minutes after the last input, and treats the next one as a return", async () => {
    tracker.setLooking(true);
    await pass(12 * 60 * 60);
    expect(marks()).toBe(2);
    result = CATCH_UP;
    tracker.input(true);
    await pass(0);
    expect(reads()).toBe(2);
    expect(onArrival.mock.lastCall?.[0]).toMatchObject({
      catchUp: CATCH_UP,
      typed: true,
    });
    await pass(10);
    expect(marks()).toBe(3);
  });

  it("after sleep, neither the late timer nor leaving marks a task nobody looked at", async () => {
    tracker.setLooking(true);
    await pass(10);
    expect(marks()).toBe(1);
    vi.setSystemTime(Date.now() + 8 * 60 * 60 * 1000);
    await pass(60);
    tracker.setLooking(false);
    expect(marks()).toBe(1);
  });

  it("says how long the task went unlooked at, by leaving or by going quiet", async () => {
    const away = (): number => onArrival.mock.lastCall?.[0].awayMs / 60_000;
    tracker.setLooking(true);
    await pass(90);
    tracker.input(false);
    await pass(30);
    tracker.setLooking(false);
    await pass(5 * 60);
    tracker.setLooking(true);
    await pass(0);
    expect(away()).toBe(5);
    await pass(20 * 60);
    tracker.input(false);
    await pass(0);
    expect(away()).toBe(20);
  });

  it("a task that comes on screen by itself waits for the user's next input", async () => {
    result = CATCH_UP;
    tracker.setLooking(true, Date.now() - 60 * 60 * 1000);
    await pass(600);
    expect(calls).toEqual([]);
    tracker.input(false);
    await pass(0);
    expect(calls).toEqual(["read"]);
    expect(onArrival.mock.lastCall?.[0]).toMatchObject({
      catchUp: CATCH_UP,
      typed: false,
    });
  });

  it("says when the user was already typing, and drops an answer that arrives after leaving", async () => {
    result = CATCH_UP;
    tracker.setLooking(true);
    tracker.input(true);
    await pass(0);
    expect(onArrival.mock.lastCall?.[0]).toMatchObject({
      catchUp: CATCH_UP,
      typed: true,
    });
    tracker.setLooking(false);
    onArrival.mockClear();
    tracker.setLooking(true);
    tracker.setLooking(false);
    await pass(0);
    expect(onArrival).not.toHaveBeenCalled();
  });
});
