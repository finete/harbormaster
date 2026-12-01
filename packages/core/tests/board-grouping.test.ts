import { describe, expect, it } from "vitest";
import type { Task } from "../src/contracts/model.js";
import type { TaskTypeDefinition } from "../src/contracts/stages.js";
import {
  buildBoardColumns,
  groupPhaseColumn,
} from "../src/engines/board-grouping.js";
import { builtinTaskTypes } from "../src/engines/task-types.js";

let counter = 0;
const makeTask = (overrides: Partial<Task> = {}): Task => {
  counter += 1;
  return {
    id: `task-${counter}`,
    kind: "task",
    phase: "in-progress",
    type: "development",
    stage: "in-progress",
    title: `Task ${counter}`,
    initialPrompt: "do it",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    stateChangedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
};

const types = builtinTaskTypes();

describe("groupPhaseColumn (All tasks)", () => {
  it("groups plain-stage columns by repositoryId, alphabetical by short name", () => {
    const zebra = makeTask({ repositoryId: "github.com/org/zebra" });
    const apple = makeTask({ repositoryId: "github.com/org/apple" });
    const groups = groupPhaseColumn([zebra, apple], types);

    expect(groups.map((g) => g.repoLabel)).toEqual(["apple", "zebra"]);
    expect(groups.every((g) => g.primaryLabel === undefined)).toBe(true);
    expect(groups.every((g) => g.stageId === undefined)).toBe(true);
    expect(groups[0]?.tasks).toEqual([apple]);
    expect(groups[1]?.tasks).toEqual([zebra]);
  });

  it("falls back repository-less tasks into a trailing 'scratch' group", () => {
    const scratchTask = makeTask();
    const repoTask = makeTask({ repositoryId: "github.com/org/apple" });
    const groups = groupPhaseColumn([scratchTask, repoTask], types);

    expect(groups.map((g) => g.repoLabel)).toEqual(["apple", "scratch"]);
    expect(groups[1]?.tasks).toEqual([scratchTask]);
  });

  it("orders tasks within a group by stateChangedAt ascending", () => {
    const later = makeTask({
      repositoryId: "github.com/org/repo",
      stateChangedAt: "2026-01-02T00:00:00.000Z",
    });
    const earlier = makeTask({
      repositoryId: "github.com/org/repo",
      stateChangedAt: "2026-01-01T00:00:00.000Z",
    });
    const groups = groupPhaseColumn([later, earlier], types);

    expect(groups[0]?.tasks).toEqual([earlier, later]);
  });

  it("groups the waiting column by (stage, environment) then repository, in type stage order", () => {
    const reviewA = makeTask({
      phase: "waiting",
      stage: "in-review",
      repositoryId: "github.com/org/apple",
    });
    const reviewB = makeTask({
      phase: "waiting",
      stage: "in-review",
      repositoryId: "github.com/org/banana",
    });
    const reply = makeTask({
      phase: "waiting",
      stage: "waiting-on-reply",
      stageInputs: { permalink: "https://x.slack.com/p1" },
      repositoryId: "github.com/org/apple",
    });
    const approved = makeTask({
      phase: "waiting",
      stage: "approved",
      repositoryId: "github.com/org/apple",
    });
    const staging = makeTask({
      phase: "waiting",
      stage: "deploying",
      environment: { id: "staging", label: "Staging" },
      repositoryId: "github.com/org/apple",
    });
    const prod = makeTask({
      phase: "waiting",
      stage: "deploying",
      environment: { id: "prod", label: "Production" },
      repositoryId: "github.com/org/apple",
    });

    const groups = groupPhaseColumn(
      [staging, reply, reviewB, prod, approved, reviewA],
      types,
    );

    expect(groups.map((g) => g.primaryLabel)).toEqual([
      "In review",
      "In review",
      "Waiting on reply",
      "Approved",
      "Deploying · Production",
      "Deploying · Staging",
    ]);
    expect(groups.map((g) => g.repoLabel)).toEqual([
      "apple",
      "banana",
      "apple",
      "apple",
      "apple",
      "apple",
    ]);
    expect(groups[0]).toMatchObject({
      stageId: "in-review",
      typeId: "development",
      typeLabel: "Dev",
    });
    expect(
      groups.find((g) => g.primaryLabel === "Deploying · Production")?.tasks,
    ).toEqual([prod]);
    expect(
      groups.filter((g) => g.primaryLabel === "In review").map((g) => g.tasks),
    ).toEqual([[reviewA], [reviewB]]);
  });

  it("tags each stage group with its type and orders groups by type, then stage", () => {
    const chatReply = makeTask({
      phase: "waiting",
      type: "chat",
      stage: "waiting-on-reply",
    });
    const devReply = makeTask({
      phase: "waiting",
      stage: "waiting-on-reply",
    });
    const author = makeTask({
      phase: "waiting",
      type: "review",
      stage: "waiting-on-author",
    });
    const groups = groupPhaseColumn([chatReply, author, devReply], types);

    // Built-in type order: Development, Review, Chat.
    expect(groups.map((g) => [g.typeLabel, g.primaryLabel])).toEqual([
      ["Dev", "Waiting on reply"],
      ["Review", "Waiting on author"],
      ["Chat", "Waiting on reply"],
    ]);
  });

  it("puts a non-plain stage of In progress (Reviewing) under its heading after the plain tasks", () => {
    const plain = makeTask();
    const reviewing = makeTask({ type: "review", stage: "reviewing" });
    const groups = groupPhaseColumn([reviewing, plain], types);

    expect(groups.map((g) => [g.primaryLabel, g.tasks])).toEqual([
      [undefined, [plain]],
      ["Reviewing", [reviewing]],
    ]);
  });

  it("shows a stage of a type that no longer loads under its stage id, after the known ones", () => {
    const known = makeTask({ phase: "waiting", stage: "in-review" });
    const orphan = makeTask({
      phase: "waiting",
      type: "qa",
      stage: "qa-signoff",
    });
    const groups = groupPhaseColumn([orphan, known], types);

    expect(groups.map((g) => [g.typeLabel, g.primaryLabel])).toEqual([
      ["Dev", "In review"],
      ["qa", "qa-signoff"],
    ]);
  });

  it("treats a waiting task without a repositoryId as a trailing scratch group", () => {
    const task = makeTask({ phase: "waiting", stage: "in-review" });
    expect(groupPhaseColumn([task], types)[0]?.repoLabel).toBe("scratch");
  });
});

describe("buildBoardColumns", () => {
  it("All tasks: four phase columns, each task in the column of its phase", () => {
    const backlog = makeTask({ phase: "backlog", stage: "backlog" });
    const done = makeTask({ phase: "done", stage: "done" });
    const columns = buildBoardColumns([done, backlog], types);

    expect(columns.map((c) => [c.id, c.phase, c.title])).toEqual([
      ["backlog", "backlog", "Backlog"],
      ["in-progress", "in-progress", "In progress"],
      ["waiting", "waiting", "Waiting"],
      ["done", "done", "Done"],
    ]);
    expect(columns[0]?.groups[0]?.tasks).toEqual([backlog]);
    expect(columns[3]?.groups[0]?.tasks).toEqual([done]);
    expect(columns[1]?.groups).toEqual([]);
  });

  it("defaults to All tasks", () => {
    expect(buildBoardColumns([], types).map((c) => c.id)).toEqual(
      buildBoardColumns([], types, { kind: "all" }).map((c) => c.id),
    );
  });

  it("a type's view: one column per stage, only that type's tasks", () => {
    const dev = makeTask({ phase: "waiting", stage: "in-review" });
    const chat = makeTask({ type: "chat", stage: "in-progress" });
    const columns = buildBoardColumns([dev, chat], types, {
      kind: "type",
      typeId: "development",
    });

    expect(columns.map((c) => [c.id, c.stageId, c.phase, c.title])).toEqual([
      ["backlog", "backlog", "backlog", "Backlog"],
      ["in-progress", "in-progress", "in-progress", "In progress"],
      ["in-review", "in-review", "waiting", "In review"],
      ["waiting-on-reply", "waiting-on-reply", "waiting", "Waiting on reply"],
      ["approved", "approved", "waiting", "Approved"],
      ["deploying", "deploying", "waiting", "Deploying"],
      ["done", "done", "done", "Done"],
    ]);
    expect(columns[2]?.groups.flatMap((g) => g.tasks)).toEqual([dev]);
    expect(columns.flatMap((c) => c.groups).flatMap((g) => g.tasks)).toEqual([
      dev,
    ]);
  });

  it("a type's view groups by repository, and a deploy stage by environment then repository", () => {
    const a = makeTask({
      phase: "in-progress",
      repositoryId: "github.com/org/zebra",
    });
    const b = makeTask({
      phase: "in-progress",
      repositoryId: "github.com/org/apple",
    });
    const staging = makeTask({
      phase: "waiting",
      stage: "deploying",
      environment: { id: "staging", label: "Staging" },
      repositoryId: "github.com/org/apple",
    });
    const prod = makeTask({
      phase: "waiting",
      stage: "deploying",
      environment: { id: "prod", label: "Production" },
      repositoryId: "github.com/org/apple",
    });
    const columns = buildBoardColumns([a, b, staging, prod], types, {
      kind: "type",
      typeId: "development",
    });

    expect(
      columns
        .find((c) => c.id === "in-progress")
        ?.groups.map((g) => g.repoLabel),
    ).toEqual(["apple", "zebra"]);
    const deploying = columns.find((c) => c.id === "deploying");
    expect(deploying?.groups.map((g) => [g.primaryLabel, g.repoLabel])).toEqual(
      [
        ["Production", "apple"],
        ["Staging", "apple"],
      ],
    );
  });

  it("a type's view seats a task on a stage the type no longer has in its phase's first stage", () => {
    const stale = makeTask({ phase: "waiting", stage: "gone" });
    const columns = buildBoardColumns([stale], types, {
      kind: "type",
      typeId: "development",
    });
    expect(columns.find((c) => c.id === "in-review")?.groups[0]?.tasks).toEqual(
      [stale],
    );
  });

  it("a view of an unknown type is empty; a user type gets its own stages as columns", () => {
    expect(
      buildBoardColumns([makeTask()], types, { kind: "type", typeId: "nope" }),
    ).toEqual([]);
    const custom: TaskTypeDefinition = {
      id: "qa",
      label: "QA",
      folder: "worktree",
      needs: "branch",
      builtIn: false,
      stages: [
        { id: "backlog", label: "Backlog", phase: "backlog" },
        { id: "testing", label: "Testing", phase: "in-progress" },
        { id: "signoff", label: "Sign-off", phase: "waiting" },
        { id: "done", label: "Done", phase: "done" },
      ],
    };
    const task = makeTask({ type: "qa", stage: "testing" });
    const columns = buildBoardColumns([task], [...types, custom], {
      kind: "type",
      typeId: "qa",
    });
    expect(columns.map((c) => c.title)).toEqual([
      "Backlog",
      "Testing",
      "Sign-off",
      "Done",
    ]);
    expect(columns[1]?.groups[0]?.tasks).toEqual([task]);
    // In All tasks the custom type's stage heading carries its label as the tag.
    const all = buildBoardColumns(
      [makeTask({ type: "qa", phase: "waiting", stage: "signoff" })],
      [...types, custom],
    );
    expect(all[2]?.groups[0]).toMatchObject({
      typeLabel: "QA",
      primaryLabel: "Sign-off",
    });
  });
});
