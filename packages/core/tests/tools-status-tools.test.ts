// find_tasks / subtask_status through the catalog: results report the task's
// type, stage (label) and phase, never a column or an awaiting reason.

import { describe, expect, it } from "vitest";
import type { CoreCommands } from "../src/contracts/commands.js";
import type { TaskSearchResult } from "../src/contracts/messaging.js";
import type { Task } from "../src/contracts/model.js";
import type { TaskTypeDefinition } from "../src/contracts/stages.js";
import { dispatchToolCall } from "../src/tools/catalog.js";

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
    { id: "done", label: "Done", phase: "done" },
  ],
};

function task(overrides: Partial<Task>): Task {
  return {
    id: "c-1",
    kind: "task",
    state: "awaiting",
    phase: "waiting",
    type: "development",
    stage: "in-review",
    title: "Child work",
    initialPrompt: "",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    stateChangedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  } as Task;
}

const tasks = new Map<string, Task>([
  ["c-1", task({})],
  [
    "c-2",
    task({
      id: "c-2",
      title: "Abandoned",
      state: "done",
      phase: "done",
      stage: "done",
      outcome: "dropped",
    }),
  ],
]);

function fakeCommands(): CoreCommands {
  return {
    listTaskTypes: async () => [DEVELOPMENT],
    getTask: async (id: string) => tasks.get(id),
    listChildren: async () => [...tasks.values()],
    listDescendants: async () => [],
    getPresence: async () => ({ live: false, runningTurn: false }),
    findTasks: async (): Promise<TaskSearchResult[]> =>
      [...tasks.values()].map((found) => ({
        id: found.id,
        title: found.title,
        phase: found.phase,
        stage: found.stage,
        stageLabel: found.stage,
        type: found.type,
        ...(found.outcome ? { outcome: found.outcome } : {}),
        run: "not-running",
        relation: "child",
        send: "direct",
      })),
  } as unknown as CoreCommands;
}

describe("subtask_status", () => {
  it("reports each child's type, stage label and phase, and a dropped ending", async () => {
    const result = await dispatchToolCall(
      fakeCommands(),
      "subtask_status",
      {},
      {
        taskId: "parent",
      },
    );
    expect(result.text.split("\n")).toEqual([
      '"Child work" (c-1) · Development · In review (Waiting) · not running',
      '"Abandoned" (c-2) · Development · Done (dropped) · not running',
    ]);
    const { children } = result.details as {
      children: Array<Record<string, unknown>>;
    };
    expect(children[0]).toMatchObject({
      type: "development",
      stage: "In review",
      stageId: "in-review",
      phase: "waiting",
    });
    expect(children[0]).not.toHaveProperty("state");
    expect(children[0]).not.toHaveProperty("awaiting");
    expect(children[1]).toMatchObject({ phase: "done", ending: "dropped" });
  });
});

describe("find_tasks", () => {
  it("reports type, stage label and phase per match", async () => {
    const result = await dispatchToolCall(
      fakeCommands(),
      "find_tasks",
      { query: "child", includeDone: true },
      { taskId: "parent" },
    );
    expect(result.text.split("\n")).toEqual([
      '"Child work" (c-1) · Development · In review (Waiting) · not running · child · direct',
      '"Abandoned" (c-2) · Development · Done (dropped) · not running · child · direct',
    ]);
    const { results } = result.details as {
      results: Array<Record<string, unknown>>;
    };
    expect(results[0]).toMatchObject({
      type: "development",
      stage: "In review",
      phase: "waiting",
    });
    expect(results[0]).not.toHaveProperty("state");
    expect(results[1]).toMatchObject({ ending: "dropped" });
  });
});
