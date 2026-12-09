import { describe, expect, it } from "vitest";
import { tasksToArchiveBelow } from "../src/main/archive-below";

// root ─ a ─ a1 (agent elsewhere)
//      │   └ a2
//      ├ b (Done) ─ b1
//      └ c (already archived)
const tree = [
  { id: "a", parentTaskId: "root" },
  { id: "a1", parentTaskId: "a" },
  { id: "a2", parentTaskId: "a" },
  { id: "b", parentTaskId: "root" },
  { id: "b1", parentTaskId: "b" },
  { id: "c", parentTaskId: "root", archivedAt: "2026-12-01T00:00:00Z" },
];
const ids = (tasks: { id: string }[]) => tasks.map((task) => task.id);

describe("tasksToArchiveBelow", () => {
  it("archives everything not yet archived when nothing is kept", () => {
    expect(ids(tasksToArchiveBelow("root", tree, []))).toEqual([
      "a",
      "a1",
      "a2",
      "b",
      "b1",
    ]);
  });

  it("keeps a kept task and its ancestors up to the archived task, not its siblings", () => {
    expect(ids(tasksToArchiveBelow("root", tree, ["a1"]))).toEqual([
      "a2",
      "b",
      "b1",
    ]);
  });

  it("keeps a Done ancestor of a kept active task", () => {
    expect(ids(tasksToArchiveBelow("root", tree, ["b1"]))).toEqual([
      "a",
      "a1",
      "a2",
    ]);
  });
});
