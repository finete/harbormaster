// When Merge is offered (lib/merge.ts): only the task's own open, approved
// PR, before it deploys, in a type that has a merging (`deploy`) stage.
import { describe, expect, it } from "vitest";
import type { Task, TaskTypeDefinition } from "../src/preload/api";
import {
  autoMergeAction,
  canOfferMerge,
  mergeStageId,
} from "../src/renderer/src/lib/merge";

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
  it("offers an approved, open PR of the task's own", () => {
    expect(canOfferMerge(approved(), types)).toBe(true);
  });

  it("not before approval, for drafts, merged PRs or someone else's PR", () => {
    const pr = approved().pr as NonNullable<Task["pr"]>;
    for (const other of [
      { ...pr, reviewDecision: "REVIEW_REQUIRED" as const },
      { ...pr, reviewDecision: undefined },
      { ...pr, state: "draft" as const },
      { ...pr, state: "merged" as const },
      { ...pr, role: "reviewer" as const },
    ]) {
      expect(canOfferMerge(approved({ pr: other }), types)).toBe(false);
    }
    expect(canOfferMerge(approved({ pr: undefined }), types)).toBe(false);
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
