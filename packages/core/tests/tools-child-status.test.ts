import { describe, expect, it } from "vitest";
import type { PresenceStatus } from "../src/contracts/harness.js";
import type { Task } from "../src/contracts/model.js";
import type { TaskTypeDefinition } from "../src/contracts/stages.js";
import {
  buildChildStatusEntry,
  countActiveTasks,
  deriveChildOutcome,
  deriveChildRunState,
  deriveWaitingOnUser,
  formatChildStatusLine,
  formatChildStatusText,
} from "../src/tools/child-status.js";

const DEVELOPMENT: TaskTypeDefinition = {
  id: "development",
  label: "Development",
  folder: "worktree",
  needs: "branch",
  builtIn: true,
  stages: [
    { id: "backlog", label: "Backlog", phase: "backlog" },
    { id: "in-progress", label: "In progress", phase: "in-progress" },
    {
      id: "in-review",
      label: "In review",
      phase: "waiting",
      behavior: "review",
    },
    {
      id: "deploying",
      label: "Deploying",
      phase: "waiting",
      behavior: "deploy",
    },
    { id: "done", label: "Done", phase: "done" },
  ],
};

function baseTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "child-1",
    kind: "task",
    state: "working",
    phase: "in-progress",
    type: "development",
    stage: "in-progress",
    title: "Fix the flaky test",
    initialPrompt: "",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    stateChangedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function presence(overrides: Partial<PresenceStatus> = {}): PresenceStatus {
  return { live: false, runningTurn: false, ...overrides };
}

describe("deriveChildRunState", () => {
  it("is queued when the launch is still queued", () => {
    const task = baseTask({ launch: { status: "queued", requestedAt: "t" } });
    expect(deriveChildRunState(task, presence({ live: false }))).toBe("queued");
  });

  it("is interrupted when the launch was marked interrupted, even if presence looks live", () => {
    const task = baseTask({
      launch: { status: "interrupted", requestedAt: "t" },
    });
    expect(
      deriveChildRunState(task, presence({ live: true, runningTurn: true })),
    ).toBe("interrupted");
  });

  it("is running when live and a turn is running", () => {
    const task = baseTask({ launch: { status: "started", requestedAt: "t" } });
    expect(
      deriveChildRunState(task, presence({ live: true, runningTurn: true })),
    ).toBe("running");
  });

  it('is "your move" when live but idle', () => {
    const task = baseTask({ launch: { status: "started", requestedAt: "t" } });
    expect(
      deriveChildRunState(task, presence({ live: true, runningTurn: false })),
    ).toBe("your move");
  });

  it("is not running when there is no live presence", () => {
    const task = baseTask({ launch: { status: "started", requestedAt: "t" } });
    expect(deriveChildRunState(task, presence({ live: false }))).toBe(
      "not running",
    );
  });
});

describe("deriveChildOutcome", () => {
  it("reads the live outcome while attached", () => {
    const status = presence({
      live: true,
      record: {
        taskId: "child-1",
        sessionPath: "/s",
        pid: 1,
        mode: "interactive",
        startedAt: "t",
        heartbeatAt: "t",
        outcome: { status: "done", note: "shipped it", at: "t" },
      },
    });
    expect(deriveChildOutcome(status)).toEqual({
      status: "done",
      note: "shipped it",
    });
  });

  it("reads the ended outcome once the process is gone", () => {
    const status = presence({
      live: false,
      record: {
        taskId: "child-1",
        sessionPath: "/s",
        pid: 1,
        mode: "headless",
        startedAt: "t",
        heartbeatAt: "t",
        ended: { status: "blocked", note: "needs creds", at: "t" },
      },
    });
    expect(deriveChildOutcome(status)).toEqual({
      status: "blocked",
      note: "needs creds",
    });
  });

  it("is undefined with no presence record at all", () => {
    expect(deriveChildOutcome(presence())).toBeUndefined();
  });
});

describe("buildChildStatusEntry / formatChildStatusLine", () => {
  it("includes type, stage (phase), PR, run state, and outcome", () => {
    const task = baseTask({
      state: "awaiting",
      phase: "waiting",
      stage: "in-review",
      pr: { number: 7, state: "open", url: "https://pr/7" },
      launch: { status: "started", requestedAt: "t" },
    });
    const status = presence({
      live: true,
      runningTurn: false,
      record: {
        taskId: "child-1",
        sessionPath: "/s",
        pid: 1,
        mode: "interactive",
        startedAt: "t",
        heartbeatAt: "t",
        outcome: { status: "done", note: "opened the PR", at: "t" },
      },
    });
    const entry = buildChildStatusEntry(task, status, 0, [DEVELOPMENT]);
    expect(entry).toEqual({
      id: "child-1",
      title: "Fix the flaky test",
      type: "development",
      typeLabel: "Development",
      stage: "In review",
      stageId: "in-review",
      phase: "waiting",
      pr: { number: 7, state: "open", url: "https://pr/7" },
      runState: "your move",
      outcome: { status: "done", note: "opened the PR" },
    });
    const line = formatChildStatusLine(entry);
    expect(line).toBe(
      '"Fix the flaky test" (child-1) · Development · In review (Waiting) · your move · PR #7 open https://pr/7 · outcome: done — opened the PR',
    );
  });

  it("formats a plain queued child with no PR/outcome", () => {
    const task = baseTask({
      launch: { status: "queued", requestedAt: "t" },
    });
    const entry = buildChildStatusEntry(task, presence(), 0, [DEVELOPMENT]);
    expect(formatChildStatusLine(entry)).toBe(
      '"Fix the flaky test" (child-1) · Development · In progress · queued',
    );
  });
});

describe("child placement (type, stage, phase, ending)", () => {
  it("shows the type's label, the stage label and its phase; a deploy stage names its environment", () => {
    const task = baseTask({
      phase: "waiting",
      stage: "deploying",
      environment: { id: "staging", label: "staging" },
    });
    const entry = buildChildStatusEntry(task, presence(), 0, [DEVELOPMENT]);
    expect(entry).toMatchObject({
      type: "development",
      stage: "Deploying",
      stageId: "deploying",
      phase: "waiting",
      environment: "staging",
    });
    expect(formatChildStatusLine(entry)).toContain(
      "Development · Deploying: staging (Waiting) · ",
    );
  });

  it("reports the ending of a Done task and shows only a dropped one in the text", () => {
    const completed = buildChildStatusEntry(
      baseTask({ phase: "done", stage: "done", outcome: "completed" }),
      presence(),
      0,
      [DEVELOPMENT],
    );
    expect(completed.ending).toBe("completed");
    expect(formatChildStatusLine(completed)).toContain(
      " · Development · Done · ",
    );
    const dropped = buildChildStatusEntry(
      baseTask({ phase: "done", stage: "done", outcome: "dropped" }),
      presence(),
      0,
      [DEVELOPMENT],
    );
    expect(dropped.ending).toBe("dropped");
    expect(formatChildStatusLine(dropped)).toContain(
      " · Development · Done (dropped) · ",
    );
  });

  it("never says column or awaiting, and falls back to the stage id when the type no longer loads", () => {
    const entry = buildChildStatusEntry(
      baseTask({ type: "mine", stage: "qa", phase: "waiting" }),
      presence(),
    );
    expect(entry).toMatchObject({
      type: "mine",
      stage: "qa",
      phase: "waiting",
    });
    const line = formatChildStatusLine(entry);
    expect(line).toContain(" · mine · qa (Waiting) · ");
    expect(line).not.toMatch(/column|awaiting/i);
  });
});

describe("tasks below a child", () => {
  it("counts only active (not Done) tasks below, (Backlog and Waiting included) and shows the count on the line", () => {
    expect(
      countActiveTasks([
        { phase: "in-progress" },
        { phase: "done" },
        { phase: "waiting" },
      ]),
    ).toBe(2);
    const task = baseTask({ launch: { status: "queued", requestedAt: "t" } });
    const entry = buildChildStatusEntry(task, presence(), 2);
    expect(entry.activeBelow).toBe(2);
    expect(formatChildStatusLine(entry)).toBe(
      '"Fix the flaky test" (child-1) · Development · In progress · queued · 2 tasks below not done yet',
    );
    expect(
      formatChildStatusLine(buildChildStatusEntry(task, presence(), 1)),
    ).toMatch(/ · 1 task below not done yet$/);
  });

  it("shows nothing when no task below is active", () => {
    const entry = buildChildStatusEntry(baseTask(), presence(), 0);
    expect("activeBelow" in entry).toBe(false);
    expect(formatChildStatusLine(entry)).not.toContain("below");
  });
});

function liveWithRecord(
  record: Partial<NonNullable<PresenceStatus["record"]>>,
  runningTurn = false,
): PresenceStatus {
  return presence({
    live: true,
    runningTurn,
    record: {
      taskId: "child-1",
      sessionPath: "/s",
      pid: 1,
      mode: "interactive",
      startedAt: "t",
      heartbeatAt: "t",
      ...record,
    },
  });
}

describe("waiting on the user", () => {
  const asking = {
    status: {
      state: "blocked" as const,
      message: " Which database should I use? ",
      at: "2026-01-01T00:00:10.000Z",
    },
  };

  it("shows the open question of a live, idle, blocked child", () => {
    const task = baseTask({ launch: { status: "started", requestedAt: "t" } });
    const entry = buildChildStatusEntry(task, liveWithRecord(asking));
    expect(entry.waitingOnUser).toEqual({
      question: "Which database should I use?",
      at: "2026-01-01T00:00:10.000Z",
    });
    expect(formatChildStatusLine(entry)).toBe(
      '"Fix the flaky test" (child-1) · Development · In progress · your move · waiting on the user: Which database should I use?',
    );
  });

  it("is absent while the child is running a turn", () => {
    expect(deriveWaitingOnUser(liveWithRecord(asking, true))).toBeUndefined();
  });

  it("is absent when the child is idle or has no message", () => {
    expect(
      deriveWaitingOnUser(
        liveWithRecord({ status: { state: "idle", at: "t" } }),
      ),
    ).toBeUndefined();
    expect(
      deriveWaitingOnUser(
        liveWithRecord({ status: { state: "blocked", at: "t" } }),
      ),
    ).toBeUndefined();
  });

  it("is absent when the child is no longer live", () => {
    const status = presence({
      live: false,
      record: liveWithRecord(asking).record,
    });
    expect(deriveWaitingOnUser(status)).toBeUndefined();
  });

  it("is absent once a newer outcome was reported", () => {
    const reported = liveWithRecord({
      ...asking,
      outcome: { status: "done", note: "ok", at: "2026-01-01T00:00:20.000Z" },
    });
    expect(deriveWaitingOnUser(reported)).toBeUndefined();
    const entry = buildChildStatusEntry(baseTask(), reported);
    expect(entry).not.toHaveProperty("waitingOnUser");
  });
});

describe("formatChildStatusText", () => {
  it('returns "No child tasks." for an empty list', () => {
    expect(formatChildStatusText([])).toBe("No child tasks.");
  });

  it("joins multiple entries with newlines", () => {
    const task = baseTask({ launch: { status: "queued", requestedAt: "t" } });
    const entry = buildChildStatusEntry(task, presence());
    expect(formatChildStatusText([entry, entry])).toBe(
      `${formatChildStatusLine(entry)}\n${formatChildStatusLine(entry)}`,
    );
  });
});
