// When Merge is offered (lib/merge.ts): only the task's own open, approved
// PR, before it deploys, in a type that has a merging (`deploy`) stage.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Task, TaskTypeDefinition } from "../src/preload/api";
import { requestConfirm } from "../src/renderer/src/confirm";
import {
  autoMergeAction,
  canOfferMerge,
  mergeStageId,
  mergeTaskMutation,
  setAutoMergeMutation,
} from "../src/renderer/src/lib/merge";

vi.mock("../src/renderer/src/confirm", () => ({
  requestConfirm: vi.fn(async () => true),
}));

const development = {
  id: "development",
  label: "Development",
  stages: [
    { id: "backlog", label: "Backlog", phase: "backlog" },
    {
      id: "in-review",
      label: "In review",
      phase: "waiting",
      behavior: "review",
    },
    { id: "ship-it", label: "Ship it", phase: "waiting", behavior: "deploy" },
    { id: "done", label: "Done", phase: "done" },
  ],
} as unknown as TaskTypeDefinition;
const chat = {
  id: "chat",
  label: "Chat",
  stages: [{ id: "done", label: "Done", phase: "done" }],
} as unknown as TaskTypeDefinition;
const types = [development, chat];

type MergeTask = Pick<Task, "type" | "pr" | "environment">;
const approved = (overrides: Partial<MergeTask> = {}): MergeTask => ({
  type: "development",
  pr: { number: 7, state: "open", reviewDecision: "APPROVED" },
  ...overrides,
});

describe("mergeStageId", () => {
  it("is the type's deploy-behavior stage, whatever its id", () => {
    expect(mergeStageId({ type: "development" }, types)).toBe("ship-it");
    expect(mergeStageId({ type: "chat" }, types)).toBeUndefined();
  });
});

describe("canOfferMerge", () => {
  it("offers an approved, open PR of the task's own, or one whose base requires no review", () => {
    expect(canOfferMerge(approved(), types)).toBe(true);
    const pr = approved().pr as NonNullable<Task["pr"]>;
    expect(
      canOfferMerge(
        approved({ pr: { ...pr, reviewDecision: undefined } }),
        types,
      ),
    ).toBe(true);
  });

  it("not before a required approval, after changes requested, for drafts, merged PRs or someone else's PR", () => {
    const pr = approved().pr as NonNullable<Task["pr"]>;
    for (const other of [
      { ...pr, reviewDecision: "REVIEW_REQUIRED" as const },
      { ...pr, reviewDecision: "CHANGES_REQUESTED" as const },
      { ...pr, state: "draft" as const },
      { ...pr, state: "merged" as const },
      { ...pr, role: "reviewer" as const },
    ]) {
      expect(canOfferMerge(approved({ pr: other }), types)).toBe(false);
    }
    expect(canOfferMerge(approved({ pr: undefined }), types)).toBe(false);
  });

  it("stays offered while auto-merge is on, even after the approval is dismissed", () => {
    const pr = approved().pr as NonNullable<Task["pr"]>;
    expect(
      canOfferMerge(
        approved({
          pr: { ...pr, reviewDecision: "REVIEW_REQUIRED", autoMerge: true },
        }),
        types,
      ),
    ).toBe(true);
  });

  it("not once deploying, nor in a type with nothing that merges", () => {
    expect(
      canOfferMerge(
        approved({ environment: { id: "__production", label: "P" } }),
        types,
      ),
    ).toBe(false);
    expect(canOfferMerge(approved({ type: "chat" }), types)).toBe(false);
  });
});

describe("autoMergeAction", () => {
  type Pr = NonNullable<Task["pr"]>;
  const open = (overrides: Partial<Pr>): Pr => ({
    number: 7,
    state: "open",
    ...overrides,
  });

  it("offers Merge when ready only while GitHub blocks the open PR", () => {
    expect(autoMergeAction(open({ mergeStateStatus: "BLOCKED" }))).toBe(
      "enable",
    );
    for (const mergeStateStatus of ["CLEAN", "DIRTY", "BEHIND"] as const) {
      expect(autoMergeAction(open({ mergeStateStatus }))).toBeUndefined();
    }
    expect(autoMergeAction(open({}))).toBeUndefined();
  });

  it("offers Cancel once auto-merge is on; nothing for a PR that is not open", () => {
    expect(
      autoMergeAction(open({ autoMerge: true, mergeStateStatus: "BLOCKED" })),
    ).toBe("disable");
    expect(
      autoMergeAction(open({ state: "merged", autoMerge: true })),
    ).toBeUndefined();
    expect(autoMergeAction(undefined)).toBeUndefined();
  });
});

describe("mergeTaskMutation", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("ignores a second merge of the same task while the first is in flight", async () => {
    let answer: (options: unknown[]) => void = () => {};
    const listStageOptions = vi.fn(
      () =>
        new Promise<unknown[]>((resolve) => {
          answer = resolve;
        }),
    );
    const moveTask = vi.fn(async () => ({}));
    vi.stubGlobal("window", {
      harbormaster: { core: { listStageOptions, moveTask } },
    });
    const task = { id: "t1", type: "development", pr: approved().pr };

    const first = mergeTaskMutation(task, types);
    await mergeTaskMutation(task, types);
    answer([{ stageId: "ship-it", label: "Ship it", available: true }]);
    await first;
    expect(listStageOptions).toHaveBeenCalledTimes(1);
    expect(moveTask).toHaveBeenCalledTimes(1);
    expect(moveTask).toHaveBeenCalledWith("t1", "ship-it");

    listStageOptions.mockResolvedValueOnce([
      { stageId: "ship-it", label: "Ship it", available: true },
    ]);
    await mergeTaskMutation(task, types);
    expect(moveTask).toHaveBeenCalledTimes(2);
  });
});

describe("setAutoMergeMutation", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.mocked(requestConfirm).mockClear();
  });

  it("asks before turning auto-merge on, never before cancelling it", async () => {
    const setAutoMerge = vi.fn(async () => ({}));
    vi.stubGlobal("window", { harbormaster: { core: { setAutoMerge } } });
    const task = { id: "t1", pr: approved().pr };

    vi.mocked(requestConfirm).mockResolvedValueOnce(false);
    await setAutoMergeMutation(task, true);
    expect(setAutoMerge).not.toHaveBeenCalled();

    await setAutoMergeMutation(task, true);
    expect(setAutoMerge).toHaveBeenCalledWith("t1", true);
    expect(requestConfirm).toHaveBeenCalledTimes(2);

    await setAutoMergeMutation(task, false);
    expect(setAutoMerge).toHaveBeenLastCalledWith("t1", false);
    expect(requestConfirm).toHaveBeenCalledTimes(2);
  });
});
