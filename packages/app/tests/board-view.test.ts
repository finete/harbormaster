import { describe, expect, it } from "vitest";
import type { BoardColumn, Task, TaskTypeDefinition } from "../src/preload/api";
import {
  boardViewChoices,
  boardViewKey,
  boardViewLabel,
  boardViewsAsDropdown,
  dropPreviewLabel,
  effectiveBoardView,
  groupHeading,
  groupScope,
  landingGroupId,
  resolveDrop,
} from "../src/renderer/src/lib/board-view";
import { canMoveTo, canStart } from "../src/renderer/src/lib/task-mutations";

const T0 = "2025-01-01T00:00:00.000Z";

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: "t1",
    kind: "task",
    state: "working",
    phase: "in-progress",
    type: "development",
    stage: "in-progress",
    title: "t1",
    initialPrompt: "",
    createdAt: T0,
    updatedAt: T0,
    stateChangedAt: T0,
    ...overrides,
  };
}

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
    { id: "approved", label: "Approved", phase: "waiting" },
    { id: "done", label: "Done", phase: "done" },
  ],
};
const CHAT: TaskTypeDefinition = {
  id: "chat",
  label: "Chat",
  folder: "in-place",
  needs: "nothing",
  builtIn: true,
  stages: [
    { id: "backlog", label: "Backlog", phase: "backlog" },
    { id: "in-progress", label: "In progress", phase: "in-progress" },
    { id: "done", label: "Done", phase: "done" },
  ],
};
const TYPES = [DEVELOPMENT, CHAT];

function phaseColumn(id: string, title: string): BoardColumn {
  return {
    state: "working",
    id,
    phase: id as BoardColumn["phase"],
    title,
    groups: [],
  };
}
function stageColumn(stageId: string, phase: string): BoardColumn {
  return {
    state: "working",
    id: stageId,
    stageId,
    phase: phase as BoardColumn["phase"],
    title: stageId,
    groups: [],
  };
}

describe("view switch", () => {
  it("lists All tasks, then one view per type in the order core gives", () => {
    expect(
      boardViewChoices(TYPES).map((choice) => [choice.key, choice.label]),
    ).toEqual([
      ["all", "All tasks"],
      ["type:development", "Development"],
      ["type:chat", "Chat"],
    ]);
  });

  it("is segmented up to five entries and a dropdown past that", () => {
    expect(boardViewsAsDropdown(4)).toBe(false);
    expect(boardViewsAsDropdown(5)).toBe(false);
    expect(boardViewsAsDropdown(6)).toBe(true);
  });

  it("falls back to All tasks when the stored type no longer loads", () => {
    const stored = { kind: "type", typeId: "gone" } as const;
    expect(effectiveBoardView(stored, TYPES)).toEqual({ kind: "all" });
    // Types not loaded yet: keep the stored view instead of flashing All tasks.
    expect(effectiveBoardView(stored, [])).toEqual(stored);
    expect(effectiveBoardView({ kind: "type", typeId: "chat" }, TYPES)).toEqual(
      { kind: "type", typeId: "chat" },
    );
  });

  it("keys and labels views", () => {
    expect(boardViewKey({ kind: "all" })).toBe("all");
    expect(boardViewKey({ kind: "type", typeId: "chat" })).toBe("type:chat");
    expect(boardViewLabel({ kind: "type", typeId: "chat" }, TYPES)).toBe(
      "Chat",
    );
    expect(boardViewLabel({ kind: "type", typeId: "qa-flow" }, [])).toBe(
      "Qa flow",
    );
  });
});

describe("group headings", () => {
  it("shows the type tag, the stage and the repository", () => {
    expect(
      groupHeading({
        id: "in-review::repo",
        stageId: "in-review",
        typeLabel: "Dev",
        primaryLabel: "In review",
        repoLabel: "repo",
        tasks: [],
      }),
    ).toEqual({ typeTag: "Dev", stage: "In review", repo: "repo" });
  });

  it("reads a group that only has its stage id as the id humanized, and a type view's group as just the repository", () => {
    expect(
      groupHeading({
        id: "x",
        stageId: "waiting-on-reply",
        repoLabel: "scratch",
        tasks: [],
      }),
    ).toEqual({ stage: "Waiting on reply", repo: "scratch" });
    expect(groupHeading({ id: "r", repoLabel: "repo", tasks: [] })).toEqual({
      repo: "repo",
    });
  });

  it("scopes lineage hoisting by type and stage", () => {
    expect(
      groupScope({
        id: "a",
        stageId: "in-review",
        typeId: "development",
        tasks: [],
      }),
    ).toBe("development:in-review");
    expect(groupScope({ id: "a", primaryLabel: "Review", tasks: [] })).toBe(
      "Review",
    );
  });
});

describe("resolveDrop in All tasks (phase columns)", () => {
  const view = { kind: "all" } as const;
  const drop = (t: Task, column: BoardColumn) =>
    resolveDrop({ view, column, task: t, types: TYPES });

  it("does nothing on the task's own phase column", () => {
    expect(drop(task(), phaseColumn("in-progress", "In progress"))).toEqual({
      kind: "none",
    });
  });

  it("moves Backlog → In progress to the type's first in-progress stage (Start)", () => {
    expect(
      drop(
        task({ phase: "backlog", state: "backlog", stage: "backlog" }),
        phaseColumn("in-progress", "In progress"),
      ),
    ).toEqual({ kind: "move", stageId: "in-progress" });
  });

  it("drops on Waiting into the type's first waiting stage, asking first when it acts on entry", () => {
    // development's first waiting stage is `in-review` (behavior: review).
    expect(drop(task(), phaseColumn("waiting", "Waiting"))).toEqual({
      kind: "moveTo",
      stageId: "in-review",
    });
  });

  it("moves straight to a waiting stage that has no behavior", () => {
    const plain: TaskTypeDefinition = {
      ...DEVELOPMENT,
      id: "plain",
      stages: [
        { id: "backlog", label: "Backlog", phase: "backlog" },
        { id: "in-progress", label: "In progress", phase: "in-progress" },
        { id: "parked", label: "Parked", phase: "waiting" },
        { id: "done", label: "Done", phase: "done" },
      ],
    };
    expect(
      resolveDrop({
        view,
        column: phaseColumn("waiting", "Waiting"),
        task: task({ type: "plain" }),
        types: [plain],
      }),
    ).toEqual({ kind: "move", stageId: "parked" });
  });

  it("asks rather than guesses when the types are not loaded", () => {
    expect(
      resolveDrop({
        view,
        column: phaseColumn("waiting", "Waiting"),
        task: task(),
        types: [],
      }),
    ).toEqual({ kind: "moveTo", stageId: "waiting" });
  });

  it("drops on Done through the Done question", () => {
    expect(drop(task(), phaseColumn("done", "Done"))).toEqual({
      kind: "done",
    });
    expect(
      drop(
        task({ phase: "done", state: "done", stage: "done" }),
        phaseColumn("done", "Done"),
      ),
    ).toEqual({ kind: "none" });
  });

  it("reopens a Done task dropped on In progress", () => {
    expect(
      drop(
        task({ phase: "done", state: "done", stage: "done" }),
        phaseColumn("in-progress", "In progress"),
      ),
    ).toEqual({ kind: "reopen" });
  });

  it("reads a legacy task (state only) as its phase", () => {
    const legacy = { ...task(), phase: undefined, stage: undefined } as Task;
    expect(drop(legacy, phaseColumn("in-progress", "In progress"))).toEqual({
      kind: "none",
    });
  });
});

describe("resolveDrop in a type's view (stage columns)", () => {
  const view = { kind: "type", typeId: "development" } as const;
  const drop = (t: Task, column: BoardColumn) =>
    resolveDrop({ view, column, task: t, types: TYPES });

  it("moves to the stage column's own stage, even between two stages of one phase", () => {
    const inReview = task({
      phase: "waiting",
      state: "awaiting",
      stage: "in-review",
    });
    expect(drop(inReview, stageColumn("approved", "waiting"))).toEqual({
      kind: "move",
      stageId: "approved",
    });
    expect(drop(inReview, stageColumn("in-review", "waiting"))).toEqual({
      kind: "none",
    });
  });

  it("asks first for a stage with behavior", () => {
    expect(drop(task(), stageColumn("in-review", "waiting"))).toEqual({
      kind: "moveTo",
      stageId: "in-review",
    });
  });

  it("sends the done stage through the Done question", () => {
    expect(drop(task(), stageColumn("done", "done"))).toEqual({ kind: "done" });
  });

  it("ignores a card of another type", () => {
    expect(
      drop(task({ type: "chat" }), stageColumn("approved", "waiting")),
    ).toEqual({ kind: "none" });
  });
});

describe("drop preview copy", () => {
  it("says what releasing will do", () => {
    expect(dropPreviewLabel(phaseColumn("done", "Done"))).toBe(
      "Drop to mark done (cleans up the worktree)",
    );
    expect(dropPreviewLabel(phaseColumn("waiting", "Waiting"))).toBe(
      "Drop to move to Waiting",
    );
    expect(dropPreviewLabel(stageColumn("approved", "waiting"))).toBe(
      "Drop to move to approved",
    );
  });
});

describe("verb availability", () => {
  it("Start in Backlog, Move to… in In progress and Waiting", () => {
    expect(canStart(task({ phase: "backlog" }))).toBe(true);
    expect(canStart(task())).toBe(false);
    expect(canMoveTo(task())).toBe(true);
    expect(canMoveTo(task({ phase: "waiting" }))).toBe(true);
    expect(canMoveTo(task({ phase: "backlog" }))).toBe(false);
    expect(canMoveTo(task({ phase: "done" }))).toBe(false);
  });
});

describe("landingGroupId", () => {
  const repoTask = (id: string, repositoryId?: string): Task =>
    task({ id, ...(repositoryId ? { repositoryId } : {}) });
  const groups = [
    {
      id: "in-review::scratch",
      stageId: "in-review",
      tasks: [repoTask("a")],
    },
    {
      id: "approved::scratch",
      stageId: "approved",
      tasks: [repoTask("b")],
    },
    {
      id: "approved::repo",
      stageId: "approved",
      tasks: [repoTask("c", "github.com/o/repo")],
    },
  ];

  it("picks the repository's group under the stage the drop resolves to", () => {
    expect(landingGroupId(groups, repoTask("x"), "approved")).toBe(
      "approved::scratch",
    );
    expect(
      landingGroupId(groups, repoTask("x", "github.com/o/repo"), "approved"),
    ).toBe("approved::repo");
    expect(landingGroupId(groups, repoTask("x"), "in-review")).toBe(
      "in-review::scratch",
    );
  });

  it("is a type view's plain repository group when groups carry no stage", () => {
    expect(
      landingGroupId(
        [{ id: "scratch", tasks: [repoTask("a")] }],
        repoTask("x"),
      ),
    ).toBe("scratch");
  });

  it("prefers the parent's group (lineage hoisting), and is undefined without a group", () => {
    expect(
      landingGroupId(
        groups,
        { parentTaskId: "c", repositoryId: undefined },
        "approved",
      ),
    ).toBe("approved::repo");
    expect(
      landingGroupId(groups, repoTask("x", "github.com/o/none"), "approved"),
    ).toBeUndefined();
  });
});
