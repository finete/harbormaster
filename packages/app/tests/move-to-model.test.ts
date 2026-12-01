import { describe, expect, it } from "vitest";
import type { StageOption } from "../src/preload/api";
import {
  buildMoveChoice,
  initialStageId,
  isSelectable,
  pickerStages,
  selectionAfterLoad,
  stageStatusLine,
} from "../src/renderer/src/lib/move-to-model";

function stage(
  stageId: string,
  phase: StageOption["phase"],
  extra: Partial<StageOption> = {},
): StageOption {
  return {
    typeId: "development",
    stageId,
    label: stageId,
    phase,
    fields: [],
    available: true,
    ...extra,
  };
}

const OPTIONS: StageOption[] = [
  stage("backlog", "backlog"),
  stage("in-progress", "in-progress", { current: true }),
  stage("in-review", "waiting", {
    suggested: true,
    notice: "Pushes the branch",
  }),
  stage("waiting-on-reply", "waiting", {
    fields: [{ id: "permalink", label: "Slack permalink", optional: true }],
  }),
  stage("deploying", "waiting", {
    available: false,
    unavailableReason: "No merged PR",
  }),
  stage("done", "done"),
];

describe("pickerStages", () => {
  it("lists every stage except the done one (Done and Drop have their own verbs)", () => {
    expect(pickerStages(OPTIONS).map((o) => o.stageId)).toEqual([
      "backlog",
      "in-progress",
      "in-review",
      "waiting-on-reply",
      "deploying",
    ]);
  });
});

describe("selectable stages", () => {
  it("excludes the current stage and unavailable ones", () => {
    expect(OPTIONS.filter(isSelectable).map((o) => o.stageId)).toEqual([
      "backlog",
      "in-review",
      "waiting-on-reply",
      "done",
    ]);
  });
});

describe("initialStageId", () => {
  it("preselects core's suggested stage (r + Enter reaches In review)", () => {
    expect(initialStageId(OPTIONS)).toBe("in-review");
  });

  it("prefers the stage a drop landed on when it can be chosen", () => {
    expect(initialStageId(OPTIONS, "waiting-on-reply")).toBe(
      "waiting-on-reply",
    );
  });

  it("ignores a preferred stage that is unavailable, current or unknown", () => {
    expect(initialStageId(OPTIONS, "deploying")).toBe("in-review");
    expect(initialStageId(OPTIONS, "in-progress")).toBe("in-review");
    expect(initialStageId(OPTIONS, "nope")).toBe("in-review");
  });

  it("falls back to the first stage that can be chosen when nothing is suggested", () => {
    const none = OPTIONS.map((o) => ({ ...o, suggested: false }));
    expect(initialStageId(none)).toBe("backlog");
  });

  it("skips a suggested stage that is unavailable", () => {
    const blocked = OPTIONS.map((o) =>
      o.stageId === "in-review"
        ? { ...o, available: false, unavailableReason: "x" }
        : o,
    );
    expect(initialStageId(blocked)).toBe("backlog");
  });

  it("is undefined when nothing can be chosen", () => {
    expect(
      initialStageId([stage("in-progress", "in-progress", { current: true })]),
    ).toBeUndefined();
    expect(initialStageId([])).toBeUndefined();
  });
});

describe("selectionAfterLoad", () => {
  it("keeps the user's pick when it can still be chosen, else the initial one", () => {
    expect(selectionAfterLoad(OPTIONS, "waiting-on-reply")).toBe(
      "waiting-on-reply",
    );
    expect(selectionAfterLoad(OPTIONS, "deploying")).toBe("in-review");
    expect(selectionAfterLoad(OPTIONS, undefined)).toBe("in-review");
  });
});

describe("buildMoveChoice", () => {
  it("sends only the non-blank inputs of the stage's own fields", () => {
    const option = OPTIONS[3] as StageOption;
    expect(
      buildMoveChoice(option, {
        permalink: "  https://slack/p1  ",
        other: "x",
      }),
    ).toEqual({
      stageId: "waiting-on-reply",
      options: { inputs: { permalink: "https://slack/p1" } },
    });
    expect(buildMoveChoice(option, { permalink: "   " })).toEqual({
      stageId: "waiting-on-reply",
      options: {},
    });
  });
});

describe("stageStatusLine", () => {
  it("names the current stage and an unavailable stage's reason", () => {
    expect(stageStatusLine(OPTIONS[1] as StageOption)).toBe("Current stage");
    expect(stageStatusLine(OPTIONS[4] as StageOption)).toBe(
      "Unavailable: No merged PR",
    );
    expect(stageStatusLine(OPTIONS[0] as StageOption)).toBeUndefined();
    expect(stageStatusLine(stage("x", "waiting", { available: false }))).toBe(
      "Unavailable: not for this task",
    );
  });
});
