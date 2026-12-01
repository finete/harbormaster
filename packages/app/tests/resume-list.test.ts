import { describe, expect, it } from "vitest";
import type { ResumableSession } from "../src/preload/api";
import {
  filterResumable,
  isMuted,
  moveActive,
  resumeRowState,
} from "../src/renderer/src/lib/resume-list";

function row(
  id: string,
  extra: Partial<ResumableSession> = {},
): ResumableSession {
  return {
    harness: "pi",
    sessionId: id,
    sessionPath: `/s/${id}.jsonl`,
    lastActiveAt: "2026-11-24T10:00:00.000Z",
    userPrompts: 4,
    canFork: true,
    candidateId: `c-${id}`,
    folderPath: `/work/${id}`,
    folderKind: "folder",
    groupLabel: "alpha",
    taskType: "chat",
    displayTitle: `Title ${id}`,
    ...extra,
  };
}

const labelOf = (harness: string): string =>
  harness === "claude-code" ? "Claude Code" : harness;

describe("filterResumable", () => {
  const rows = [
    row("one", { displayTitle: "Fix the Billing bug" }),
    row("two", {
      harness: "claude-code",
      groupLabel: "beta",
      branch: "feat/x",
    }),
  ];
  it("keeps everything for a blank query", () => {
    expect(filterResumable(rows, "  ", labelOf)).toHaveLength(2);
  });
  it("matches title, folder, agent label and branch, case-insensitively", () => {
    expect(
      filterResumable(rows, "BILLING", labelOf).map((r) => r.sessionId),
    ).toEqual(["one"]);
    expect(
      filterResumable(rows, "work/two", labelOf).map((r) => r.sessionId),
    ).toEqual(["two"]);
    expect(
      filterResumable(rows, "claude", labelOf).map((r) => r.sessionId),
    ).toEqual(["two"]);
    expect(
      filterResumable(rows, "feat/x beta", labelOf).map((r) => r.sessionId),
    ).toEqual(["two"]);
    expect(filterResumable(rows, "nothing", labelOf)).toEqual([]);
  });
});

describe("row state", () => {
  it("on-board wins over running; tiny is muted", () => {
    const running = {
      where: "terminal" as const,
      precision: "session" as const,
      message: "m",
    };
    expect(resumeRowState(row("a"))).toBe("free");
    expect(resumeRowState(row("a", { running }))).toBe("running");
    expect(resumeRowState(row("a", { running, onBoardTaskId: "t" }))).toBe(
      "on-board",
    );
    expect(isMuted(row("a", { hidden: "tiny" }))).toBe(true);
    expect(isMuted(row("a"))).toBe(false);
  });
  it("wraps the highlighted row", () => {
    expect(moveActive(0, -1, 3)).toBe(2);
    expect(moveActive(2, 1, 3)).toBe(0);
    expect(moveActive(0, 1, 0)).toBe(0);
  });
});
