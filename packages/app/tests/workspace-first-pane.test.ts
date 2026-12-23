import { describe, expect, it } from "vitest";
import type { TaskPhase, TaskState } from "../src/preload/api";
import {
  awaitsWorktree,
  type FirstPane,
  firstPane,
} from "../src/renderer/src/lib/workspace-first-pane";

const WT = "/wt/task";

describe("firstPane", () => {
  const cases: [
    string,
    TaskState | undefined,
    TaskState | undefined | null,
    string | undefined,
    FirstPane,
  ][] = [
    ["binding not read yet", "done", null, undefined, "wait"],
    ["working task with its worktree", "working", "working", WT, "create"],
    [
      "parked backlog task: plain shell",
      "backlog",
      "backlog",
      undefined,
      "create",
    ],
    ["done task, worktree cleaned up", "done", "done", undefined, "resume"],
    ["done task whose cleanup left its worktree", "done", "done", WT, "create"],
    [
      "resume landed, new worktree not read yet",
      "working",
      "done",
      undefined,
      "resume",
    ],
    [
      "resume landed with the new worktree read",
      "working",
      "working",
      WT,
      "create",
    ],
    [
      "restore: read before the board has the task",
      undefined,
      undefined,
      undefined,
      "wait",
    ],
    [
      "restore: board filled, done task re-read pending",
      "done",
      undefined,
      undefined,
      "wait",
    ],
    [
      "restore: board filled, backlog task re-read pending",
      "backlog",
      undefined,
      undefined,
      "wait",
    ],
    [
      "state moved on while a worktree read was stale",
      "awaiting",
      "working",
      WT,
      "wait",
    ],
  ];

  it.each(cases)("%s", (_name, taskState, readFor, cwd, expected) => {
    expect(firstPane({ taskState, readFor, cwd })).toBe(expected);
  });
});

describe("awaitsWorktree", () => {
  const cases: [
    string,
    TaskPhase | undefined,
    TaskPhase | undefined | null,
    string | undefined,
    boolean,
  ][] = [
    // Start wrote the phase, its binding not yet: the read found none.
    [
      "started task read between Start's two writes",
      "in-progress",
      "in-progress",
      undefined,
      true,
    ],
    [
      "waiting task read with no worktree",
      "waiting",
      "waiting",
      undefined,
      true,
    ],
    ["working task with its worktree", "in-progress", "in-progress", WT, false],
    [
      "parked backlog task: its shell is all it gets",
      "backlog",
      "backlog",
      undefined,
      false,
    ],
    ["done task, worktree cleaned up", "done", "done", undefined, false],
    // The phase change itself triggers the next read.
    [
      "read still for the old phase",
      "in-progress",
      "backlog",
      undefined,
      false,
    ],
    ["binding not read yet", "in-progress", null, undefined, false],
  ];

  it.each(cases)("%s", (_name, taskState, readFor, cwd, expected) => {
    expect(awaitsWorktree({ taskState, readFor, cwd })).toBe(expected);
  });
});
