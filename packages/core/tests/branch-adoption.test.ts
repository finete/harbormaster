import { describe, expect, it } from "vitest";
import {
  branchToAdopt,
  pullRequestBranch,
  pushedBranchToFollow,
} from "../src/engines/branch-adoption.js";

const base = {
  taskBranch: "task/a",
  currentBranch: "task/a",
  targetBranch: "main",
  defaultBranch: "main",
};

describe("branchToAdopt", () => {
  it("keeps the same branch", () => {
    expect(branchToAdopt(base)).toBeUndefined();
  });
  it("ignores detached/unreadable", () => {
    expect(
      branchToAdopt({ ...base, currentBranch: undefined }),
    ).toBeUndefined();
    expect(branchToAdopt({ ...base, currentBranch: "" })).toBeUndefined();
  });
  it("never adopts the target branch", () => {
    expect(
      branchToAdopt({
        ...base,
        currentBranch: "release",
        targetBranch: "release",
      }),
    ).toBeUndefined();
  });
  it("never adopts the default branch", () => {
    expect(branchToAdopt({ ...base, currentBranch: "main" })).toBeUndefined();
    expect(
      branchToAdopt({
        ...base,
        currentBranch: "trunk",
        targetBranch: "release",
        defaultBranch: "trunk",
      }),
    ).toBeUndefined();
  });
  it("adopts a real new branch", () => {
    expect(branchToAdopt({ ...base, currentBranch: "other" })).toBe("other");
  });
});

describe("pushedBranchToFollow", () => {
  const pushed = {
    taskBranch: "task/a",
    remoteBranchesAtHead: ["sergey/feature"],
    targetBranch: "main",
    defaultBranch: "main",
    baseRef: undefined,
  };
  it("follows the one other origin branch at HEAD", () => {
    expect(pushedBranchToFollow(pushed)).toBe("sergey/feature");
  });
  it("follows nothing without a pushed branch", () => {
    expect(
      pushedBranchToFollow({ ...pushed, remoteBranchesAtHead: [] }),
    ).toBeUndefined();
  });
  it("follows nothing at a branch another task works on", () => {
    expect(
      pushedBranchToFollow({
        ...pushed,
        claimedBranches: new Set(["sergey/feature"]),
      }),
    ).toBeUndefined();
    // Even next to an unclaimed one: HEAD is still the other task's work.
    expect(
      pushedBranchToFollow({
        ...pushed,
        remoteBranchesAtHead: ["sergey/feature", "other"],
        claimedBranches: new Set(["sergey/feature"]),
      }),
    ).toBeUndefined();
  });
  it("prefers the task's own branch at HEAD", () => {
    expect(
      pushedBranchToFollow({
        ...pushed,
        remoteBranchesAtHead: ["task/a", "sergey/feature"],
      }),
    ).toBeUndefined();
  });
  it("never follows when HEAD is a base's tip", () => {
    for (const base of ["main", "release", "parent/work"]) {
      expect(
        pushedBranchToFollow({
          ...pushed,
          targetBranch: "release",
          baseRef: "origin/parent/work",
          remoteBranchesAtHead: [base, "sergey/feature"],
        }),
      ).toBeUndefined();
    }
  });
  it("picks none when HEAD is ambiguous", () => {
    expect(
      pushedBranchToFollow({
        ...pushed,
        remoteBranchesAtHead: ["one", "two"],
      }),
    ).toBeUndefined();
  });
});

describe("pullRequestBranch", () => {
  it("is the pushed branch when there is one, else the task's branch", () => {
    expect(pullRequestBranch({ branch: "task/a" })).toBe("task/a");
    expect(
      pullRequestBranch({ branch: "task/a", pushedBranch: "sergey/feature" }),
    ).toBe("sergey/feature");
  });
});
