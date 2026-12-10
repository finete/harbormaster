import { describe, expect, it } from "vitest";
import {
  activeTasksQuestion,
  lossKey,
} from "../src/renderer/src/lib/task-mutations";

describe("lossKey", () => {
  it("gives every loss its own segment, so no two loss combinations share a key", () => {
    const flags = [
      "discardsChanges",
      "discardsComments",
      "deletesUnmergedBranch",
    ] as const;
    const keys = new Set<string>();
    for (let mask = 0; mask < 1 << flags.length; mask++) {
      const losses = Object.fromEntries(
        flags.map((flag, bit) => [flag, Boolean(mask & (1 << bit))]),
      );
      keys.add(lossKey("done", losses));
    }
    expect(keys.size).toBe(8);
    expect(lossKey("done", {})).toBe("done");
    expect(lossKey("done", { discardsComments: true })).toBe(
      "done.discards-comments",
    );
    expect(
      lossKey("archive", {
        discardsChanges: true,
        deletesUnmergedBranch: true,
      }),
    ).toBe("archive.discards-changes.deletes-branch");
  });

  it("keys Archive's active-tasks question by what the tasks below lose together", () => {
    const tasks = [
      { id: "a", title: "A" },
      { id: "b", title: "B" },
    ];
    const key = (losses: Map<string, object>) =>
      activeTasksQuestion(tasks, "", "archiveTask", "archive", losses).question
        .key;
    expect(key(new Map())).toBe("archive.active-below");
    expect(
      key(
        new Map([
          ["a", { deletesUnmergedBranch: true }],
          ["b", { discardsChanges: true }],
        ]),
      ),
    ).toBe("archive.active-below.discards-changes.deletes-branch");
    expect(activeTasksQuestion(tasks, "", "toDone", "drop").question.key).toBe(
      "drop.active-below",
    );
  });
});
