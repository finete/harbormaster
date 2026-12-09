import { describe, expect, it, vi } from "vitest";
import type { Task } from "../src/contracts/model.js";
import {
  builtinStageBehaviors,
  describeStageOption,
  findStageBehavior,
  normalizeStageInputs,
  type StageBehaviorEnterContext,
} from "../src/engines/stage-behaviors.js";
import { builtinTaskTypes, findStage } from "../src/engines/task-types.js";

const task = (overrides: Partial<Task> = {}): Task => ({
  id: "t1",
  kind: "task",
  phase: "in-progress",
  type: "development",
  stage: "in-progress",
  title: "Add widget",
  initialPrompt: "do it",
  repositoryId: "github.com/acme/app",
  branch: "add-widget",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  stateChangedAt: "2026-01-01T00:00:00.000Z",
  ...overrides,
});
const reviewer = (overrides: Partial<Task> = {}) =>
  task({
    type: "review",
    stage: "reviewing",
    pr: { number: 3, state: "open", role: "reviewer" },
    ...overrides,
  });
const noEnvironments = { environments: [] };
const behavior = (id: string) => {
  const found = findStageBehavior(id);
  if (!found) throw new Error(`no behavior ${id}`);
  return found;
};

describe("stage behaviors are today's awaiting kinds", () => {
  it("registers review, slack, deploy and author-response, and looks them up by id", () => {
    expect(builtinStageBehaviors.map((item) => item.id)).toEqual([
      "review",
      "slack",
      "deploy",
      "author-response",
    ]);
    expect(findStageBehavior("deploy")?.id).toBe("deploy");
    expect(findStageBehavior("nope")).toBeUndefined();
    expect(findStageBehavior(undefined)).toBeUndefined();
  });

  it("review: unavailable to a reviewer task, to a deploying task and to a branchless one", () => {
    const review = behavior("review");
    expect(review.assess(reviewer(), noEnvironments)).toMatchObject({
      available: false,
      reason: expect.stringContaining("someone else's PR"),
    });
    expect(
      review.assess(
        task({
          phase: "waiting",
          stage: "deploying",
          environment: { id: "x", label: "X" },
        }),
        noEnvironments,
      ),
    ).toMatchObject({
      available: false,
      reason: expect.stringContaining("deploying"),
    });
    expect(
      review.assess(task({ branch: undefined }), noEnvironments),
    ).toMatchObject({
      available: false,
    });
    expect(review.assess(task(), noEnvironments)).toEqual({
      available: true,
      notice: "Pushes add-widget and opens (or reuses) its pull request",
    });
    // A repository-less task just waits.
    expect(
      review.assess(
        task({ repositoryId: undefined, branch: undefined }),
        noEnvironments,
      ),
    ).toEqual({ available: true });
  });

  it("review.onEnter: a repository-less task has nothing to push; a reviewer task is refused whoever asks", async () => {
    const review = behavior("review");
    const push = vi.fn();
    const ensureOpen = vi.fn();
    const context = (current: Task): StageBehaviorEnterContext => ({
      task: current,
      inputs: {},
      ...noEnvironments,
      resolveWorkspace: async () => {
        throw new Error("no workspace for a repository-less task");
      },
      worktrees: { pushBranch: push },
      pullRequests: { ensureOpen, status: vi.fn(), squashMerge: vi.fn() },
    });
    expect(
      await review.onEnter?.(
        context(task({ repositoryId: undefined, branch: undefined })),
      ),
    ).toEqual({});
    await expect(review.onEnter?.(context(reviewer()))).rejects.toThrow(
      /never pushes or opens/,
    );
    expect(push).not.toHaveBeenCalled();
    expect(ensureOpen).not.toHaveBeenCalled();
  });

  it("slack: always available; its record is the optional permalink input", () => {
    const slack = behavior("slack");
    expect(slack.assess(task(), noEnvironments)).toEqual({ available: true });
    expect(slack.fields).toEqual([
      expect.objectContaining({ id: "permalink", optional: true }),
    ]);
    expect(
      slack.recordFor(
        task(),
        { permalink: "https://x.slack.com/a" },
        noEnvironments,
      ),
    ).toEqual({
      stageInputs: { permalink: "https://x.slack.com/a" },
    });
    expect(slack.recordFor(task(), {}, noEnvironments)).toEqual({});
    expect(slack.onEnter).toBeUndefined();
  });

  it("deploy: needs a repository-backed author task; names the entry environment in its notice", () => {
    const deploy = behavior("deploy");
    expect(
      deploy.assess(task({ repositoryId: undefined }), noEnvironments),
    ).toMatchObject({ available: false });
    expect(deploy.assess(reviewer(), noEnvironments)).toMatchObject({
      available: false,
      reason: expect.stringContaining("never merges"),
    });
    expect(
      deploy.assess(
        task({ pr: { number: 5, state: "closed" } }),
        noEnvironments,
      ),
    ).toMatchObject({
      available: false,
      reason: "PR #5 is closed without merging",
    });
    expect(
      deploy.assess(
        task({
          phase: "waiting",
          stage: "deploying",
          environment: { id: "p", label: "P" },
        }),
        noEnvironments,
      ),
    ).toMatchObject({ available: false, reason: "it is already deploying" });
    expect(
      deploy.assess(task({ pr: { number: 5, state: "open" } }), {
        environments: [{ id: "pre", label: "Preprod" }],
      }).notice,
    ).toBe(
      "Squash-merges PR #5 and enters the deployment pipeline (first environment: Preprod)",
    );
    expect(
      deploy.assess(
        task({ pr: { number: 5, state: "merged" } }),
        noEnvironments,
      ).notice,
    ).toBe(
      "PR #5 is merged; enters the deployment pipeline (Production deploy)",
    );
  });

  it("deploy: unavailable while GitHub reports the open PR conflicted, behind or blocked, or the PR is a draft", () => {
    const deploy = behavior("deploy");
    const withState = (
      mergeStateStatus: NonNullable<Task["pr"]>["mergeStateStatus"],
    ) =>
      deploy.assess(
        task({ pr: { number: 5, state: "open", mergeStateStatus } }),
        noEnvironments,
      );
    expect(withState("DIRTY")).toEqual({
      available: false,
      reason: "PR #5 has merge conflicts with its base branch",
    });
    expect(withState("BEHIND")).toEqual({
      available: false,
      reason: "PR #5 is behind its base branch; update it first",
    });
    expect(withState("BLOCKED")).toEqual({
      available: false,
      reason:
        "PR #5 is blocked by branch protection (required reviews or checks)",
    });
    for (const mergeable of ["CLEAN", "UNSTABLE", "HAS_HOOKS", "UNKNOWN"]) {
      expect(withState(mergeable as never).available).toBe(true);
    }
    expect(
      deploy.assess(
        task({ pr: { number: 5, state: "draft" } }),
        noEnvironments,
      ),
    ).toEqual({ available: false, reason: "PR #5 is a draft" });
  });

  it("deploy.recordFor: the first environment by default, a named one on request, the environment-less wait without a pipeline", () => {
    const deploy = behavior("deploy");
    const environments = [
      { id: "pre", label: "Preprod" },
      { id: "prod", label: "Production" },
    ];
    expect(deploy.recordFor(task(), {}, { environments })).toEqual({
      environment: { id: "pre", label: "Preprod" },
    });
    expect(
      deploy.recordFor(task(), {}, { environments }, { environmentId: "prod" }),
    ).toEqual({ environment: { id: "prod", label: "Production" } });
    expect(deploy.recordFor(task(), {}, noEnvironments)).toEqual({
      environment: { id: "__production", label: "Production deploy" },
    });
    // The environment-less wait is always enterable by name (a rule that
    // parks a task there when the pipeline is configured later).
    expect(
      deploy.recordFor(
        task(),
        {},
        { environments },
        { environmentId: "__production" },
      ),
    ).toEqual({
      environment: { id: "__production", label: "Production deploy" },
    });
    expect(() =>
      deploy.recordFor(task(), {}, { environments }, { environmentId: "nope" }),
    ).toThrow("Unknown deploy environment: nope");
  });

  it("deploy.onEnter: squash-merges an open PR, never merges a merged one, refuses an unmergeable one", async () => {
    const deploy = behavior("deploy");
    const merged = { number: 5, state: "MERGED" } as never;
    const squashMerge = vi.fn(async () => merged);
    const status = vi.fn();
    const context = (current: Task): StageBehaviorEnterContext => ({
      task: current,
      inputs: {},
      ...noEnvironments,
      resolveWorkspace: async () => ({
        repo: {
          id: "github.com/acme/app",
          root: "/r",
          remoteUrl: "git@x",
          defaultBranch: "main",
        } as never,
      }),
      worktrees: { pushBranch: vi.fn() },
      pullRequests: { ensureOpen: vi.fn(), status, squashMerge },
    });
    status.mockResolvedValueOnce({ number: 5, state: "OPEN" });
    expect(await deploy.onEnter?.(context(task()))).toEqual({
      pullRequest: merged,
      targetBranch: "main",
    });
    expect(squashMerge).toHaveBeenCalledWith(
      "github.com/acme/app",
      5,
      "add-widget",
    );

    squashMerge.mockClear();
    status.mockResolvedValueOnce({ number: 5, state: "MERGED" });
    expect(await deploy.onEnter?.(context(task()))).toMatchObject({
      pullRequest: { number: 5, state: "MERGED" },
    });
    expect(squashMerge).not.toHaveBeenCalled();

    status.mockResolvedValueOnce({ number: 5, state: "CLOSED" });
    await expect(deploy.onEnter?.(context(task()))).rejects.toThrow(
      "Pull request #5 is not mergeable",
    );
    status.mockResolvedValueOnce({
      number: 5,
      state: "OPEN",
      mergeStateStatus: "DIRTY",
    });
    await expect(deploy.onEnter?.(context(task()))).rejects.toThrow(
      "PR #5 has merge conflicts with its base branch",
    );
    status.mockResolvedValueOnce({ number: 5, state: "OPEN", isDraft: true });
    await expect(deploy.onEnter?.(context(task()))).rejects.toThrow(
      "PR #5 is a draft",
    );
    expect(squashMerge).not.toHaveBeenCalled();
    status.mockResolvedValueOnce(undefined);
    await expect(deploy.onEnter?.(context(task()))).rejects.toThrow(
      "Task has no pull request to merge",
    );
    await expect(deploy.onEnter?.(context(reviewer()))).rejects.toThrow(
      "never merges",
    );
  });

  it("review and deploy act on the pushed branch when the work went to origin under another name", async () => {
    const pushed = task({ pushedBranch: "sergey/widget" });
    const push = vi.fn();
    const open = { number: 9, state: "OPEN" } as never;
    const ensureOpen = vi.fn(async () => open);
    const status = vi.fn(async () => open);
    const squashMerge = vi.fn(async () => open);
    const context: StageBehaviorEnterContext = {
      task: pushed,
      inputs: {},
      ...noEnvironments,
      resolveWorkspace: async () => ({
        repo: {
          id: "github.com/acme/app",
          root: "/r",
          remoteUrl: "git@x",
          defaultBranch: "main",
        } as never,
        worktreePath: "/w",
      }),
      worktrees: { pushBranch: push },
      pullRequests: { ensureOpen, status, squashMerge },
    };
    expect(behavior("review").assess(pushed, noEnvironments).notice).toBe(
      "Pushes sergey/widget and opens (or reuses) its pull request",
    );

    await behavior("review").onEnter?.(context);
    await behavior("deploy").onEnter?.(context);

    expect(push).toHaveBeenCalledWith("/w", "add-widget", "sergey/widget");
    expect(ensureOpen.mock.calls[0]?.[1]).toBe("sergey/widget");
    expect(status).toHaveBeenCalledWith("github.com/acme/app", "sergey/widget");
    expect(squashMerge).toHaveBeenCalledWith(
      "github.com/acme/app",
      9,
      "sergey/widget",
    );
  });

  it("author-response: only a reviewer task with a PR", () => {
    const wait = behavior("author-response");
    expect(wait.assess(reviewer(), noEnvironments)).toEqual({
      available: true,
    });
    expect(
      wait.assess(task({ pr: { number: 3, state: "open" } }), noEnvironments),
    ).toMatchObject({ available: false });
    expect(wait.assess(task(), noEnvironments)).toMatchObject({
      available: false,
      reason: "it needs a pull request to review",
    });
    expect(wait.recordFor(reviewer(), {}, noEnvironments)).toEqual({});
  });

  it("normalizeStageInputs keeps only the declared fields, trimmed, dropping blanks", () => {
    const slack = behavior("slack");
    expect(
      normalizeStageInputs(slack, { permalink: "  https://x  ", other: "no" }),
    ).toEqual({ permalink: "https://x" });
    expect(normalizeStageInputs(slack, { permalink: "   " })).toEqual({});
    expect(normalizeStageInputs(undefined, { permalink: "x" })).toEqual({});
    expect(normalizeStageInputs(slack, undefined)).toEqual({});
  });
});

describe("describeStageOption", () => {
  const [development, review] = builtinTaskTypes();

  it("carries the stage's own label and phase and its behavior's inputs, availability and notice", () => {
    const stage = findStage(development, "in-review");
    if (!development || !stage) throw new Error("fixture");
    expect(
      describeStageOption(development, stage, task(), noEnvironments),
    ).toMatchObject({
      typeId: "development",
      stageId: "in-review",
      label: "In review",
      phase: "waiting",
      description: "Waiting on a pull-request review",
      available: true,
      notice: "Pushes add-widget and opens (or reuses) its pull request",
      fields: [],
    });
  });

  it("a plain stage is always available and takes no inputs; with no task every stage is available", () => {
    const approved = findStage(development, "approved");
    if (!development || !approved) throw new Error("fixture");
    expect(
      describeStageOption(development, approved, task(), noEnvironments),
    ).toMatchObject({
      available: true,
      fields: [],
    });
    const deploying = findStage(development, "deploying");
    if (!deploying) throw new Error("fixture");
    expect(
      describeStageOption(development, deploying, undefined, noEnvironments),
    ).toMatchObject({ available: true });
  });

  it("an unavailable stage says why", () => {
    const stage = findStage(review, "waiting-on-author");
    if (!review || !stage) throw new Error("fixture");
    expect(
      describeStageOption(
        review,
        stage,
        task({ pr: undefined }),
        noEnvironments,
      ),
    ).toMatchObject({
      available: false,
      unavailableReason: "it needs a pull request to review",
    });
  });
});
