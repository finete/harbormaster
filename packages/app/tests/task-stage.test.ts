import { describe, expect, it } from "vitest";
import type { Task, TaskTypeDefinition } from "../src/preload/api";
import {
  columnId,
  columnPhase,
  firstStageOfPhase,
  humanizeStageId,
  isDroppedTask,
  stageIdForPhase,
  stageLabel,
  taskPhase,
  toPhase,
} from "../src/renderer/src/lib/task-stage";

const DEVELOPMENT: TaskTypeDefinition = {
  id: "development",
  label: "Development",
  folder: "worktree",
  needs: "branch",
  builtIn: true,
  stages: [
    { id: "backlog", label: "Backlog", phase: "backlog" },
    { id: "coding", label: "Coding", phase: "in-progress" },
    { id: "in-review", label: "In review", phase: "waiting" },
    { id: "done", label: "Done", phase: "done" },
  ],
};

describe("phases", () => {
  it("reads phase, else maps the legacy state", () => {
    expect(taskPhase({ phase: "waiting" })).toBe("waiting");
    expect(taskPhase({ state: "working" })).toBe("in-progress");
    expect(taskPhase({ state: "awaiting" })).toBe("waiting");
    expect(taskPhase({ state: "done" })).toBe("done");
    expect(taskPhase({ phase: "backlog", state: "working" })).toBe("backlog");
    // An unknown value never throws or empties the board.
    expect(taskPhase({ state: "dev" })).toBe("in-progress");
    expect(toPhase("working")).toBe("in-progress");
    expect(toPhase("in-progress")).toBe("in-progress");
    expect(toPhase("nope")).toBeUndefined();
  });

  it("identifies a column by id, stage id or phase, falling back to a legacy state", () => {
    expect(columnId({ id: "approved", phase: "waiting" })).toBe("approved");
    expect(columnId({ stageId: "in-review" })).toBe("in-review");
    expect(columnId({ phase: "waiting" })).toBe("waiting");
    expect(columnId({ state: "working" })).toBe("in-progress");
    expect(columnPhase({ id: "approved", phase: "waiting" })).toBe("waiting");
    expect(columnPhase({ id: "done" })).toBe("done");
    expect(columnPhase({ state: "awaiting" })).toBe("waiting");
  });
});

describe("stages", () => {
  it("finds the first stage of a phase; a stage id equal to the phase wins", () => {
    expect(firstStageOfPhase(DEVELOPMENT, "in-progress")?.id).toBe("coding");
    expect(firstStageOfPhase(DEVELOPMENT, "backlog")?.id).toBe("backlog");
    expect(firstStageOfPhase(undefined, "waiting")).toBeUndefined();
    expect(stageIdForPhase([DEVELOPMENT], "development", "waiting")).toBe(
      "in-review",
    );
    // Unknown type: core resolves the phase id itself.
    expect(stageIdForPhase([DEVELOPMENT], "nope", "in-progress")).toBe(
      "in-progress",
    );
  });

  it("labels a stage from its type, else humanizes the id, adding the environment", () => {
    const task = (extra: Partial<Task>): Task => ({
      id: "t",
      kind: "task",
      state: "awaiting",
      title: "t",
      initialPrompt: "",
      createdAt: "",
      updatedAt: "",
      stateChangedAt: "",
      ...extra,
    });
    expect(
      stageLabel(task({ stage: "coding", phase: "in-progress" }), [
        DEVELOPMENT,
      ]),
    ).toBe("Coding");
    expect(stageLabel(task({ stage: "waiting-on-author" }))).toBe(
      "Waiting on author",
    );
    expect(
      stageLabel(
        task({
          stage: "deploying",
          environment: { id: "stg", label: "Staging" },
        }),
      ),
    ).toBe("Deploying \u00b7 Staging");
    expect(stageLabel(task({}))).toBe("Waiting");
    expect(humanizeStageId("in-review")).toBe("In review");
  });

  it("flags only Done tasks that ended dropped", () => {
    expect(
      isDroppedTask({ phase: "done", state: "done", outcome: "dropped" }),
    ).toBe(true);
    expect(
      isDroppedTask({ phase: "done", state: "done", outcome: "completed" }),
    ).toBe(false);
    expect(isDroppedTask({ phase: "done", state: "done" })).toBe(false);
    expect(
      isDroppedTask({
        phase: "in-progress",
        state: "working",
        outcome: "dropped",
      }),
    ).toBe(false);
  });
});
