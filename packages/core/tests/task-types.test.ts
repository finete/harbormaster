import { describe, expect, it } from "vitest";
import type { Task } from "../src/contracts/model.js";
import type { TaskTypeDefinition } from "../src/contracts/stages.js";
import {
  assertAllowedTransition,
  assertMayReturnToInProgress,
  isAllowedTransition,
} from "../src/engines/task-transitions.js";
import {
  builtinTaskTypes,
  defaultTypeFor,
  doneStage,
  findStage,
  findTaskType,
  firstStageOfPhase,
  initialStage,
  nextStage,
  phaseOfStage,
  stageForTypeChange,
  taskNeedFacts,
  typeTag,
  unmetNeed,
} from "../src/engines/task-types.js";

const types = builtinTaskTypes();
const development = findTaskType(types, "development") as TaskTypeDefinition;
const review = findTaskType(types, "review") as TaskTypeDefinition;
const chat = findTaskType(types, "chat") as TaskTypeDefinition;

describe("built-in task types (docs/language.md 'Built-in types')", () => {
  it("are Development, Review and Chat, in that order, flagged built-in", () => {
    expect(types.map((type) => [type.id, type.label, type.builtIn])).toEqual([
      ["development", "Development", true],
      ["review", "Review", true],
      ["chat", "Chat", true],
    ]);
  });

  it("default folder setup and needs", () => {
    expect(types.map((type) => [type.id, type.folder, type.needs])).toEqual([
      ["development", "worktree", "branch"],
      ["review", "pr-checkout", "pull-request"],
      ["chat", "in-place", "nothing"],
    ]);
  });

  it("stages, their phases and behaviors", () => {
    const flat = (type: TaskTypeDefinition) =>
      type.stages.map((stage) => [
        stage.id,
        stage.label,
        stage.phase,
        stage.behavior,
      ]);
    expect(flat(development)).toEqual([
      ["backlog", "Backlog", "backlog", undefined],
      ["in-progress", "In progress", "in-progress", undefined],
      ["in-review", "In review", "waiting", "review"],
      ["waiting-on-reply", "Waiting on reply", "waiting", "slack"],
      ["approved", "Approved", "waiting", undefined],
      ["deploying", "Deploying", "waiting", "deploy"],
      ["done", "Done", "done", undefined],
    ]);
    expect(flat(review)).toEqual([
      ["backlog", "Backlog", "backlog", undefined],
      ["reviewing", "Reviewing", "in-progress", undefined],
      ["waiting-on-author", "Waiting on author", "waiting", "author-response"],
      ["done", "Done", "done", undefined],
    ]);
    expect(flat(chat)).toEqual([
      ["backlog", "Backlog", "backlog", undefined],
      ["in-progress", "In progress", "in-progress", undefined],
      ["waiting-on-reply", "Waiting on reply", "waiting", "slack"],
      ["done", "Done", "done", undefined],
    ]);
  });

  it("each satisfies the type-file rules: unique stage ids, backlog / in-progress / done present, exactly one done stage", () => {
    for (const type of types) {
      const ids = type.stages.map((stage) => stage.id);
      expect(new Set(ids).size).toBe(ids.length);
      for (const phase of ["backlog", "in-progress"] as const) {
        expect(firstStageOfPhase(type, phase)).toBeDefined();
      }
      expect(
        type.stages.filter((stage) => stage.phase === "done"),
      ).toHaveLength(1);
    }
  });

  it("builtinTaskTypes hands out fresh copies (editing one never changes the defaults)", () => {
    const first = builtinTaskTypes();
    first[0]?.stages.pop();
    expect(builtinTaskTypes()[0]?.stages).toHaveLength(7);
  });

  it("type tags: Dev, Review, Chat; a user type is its label", () => {
    expect(types.map(typeTag)).toEqual(["Dev", "Review", "Chat"]);
    expect(typeTag({ id: "qa", label: "QA" })).toBe("QA");
  });
});

describe("stage lookups", () => {
  it("finds a type and a stage; unknown ones are undefined", () => {
    expect(findTaskType(types, "review")?.label).toBe("Review");
    expect(findTaskType(types, "nope")).toBeUndefined();
    expect(findTaskType(types, undefined)).toBeUndefined();
    expect(findStage(development, "approved")?.label).toBe("Approved");
    expect(findStage(development, "nope")).toBeUndefined();
    expect(findStage(undefined, "approved")).toBeUndefined();
  });

  it("phaseOfStage", () => {
    expect(phaseOfStage(development, "deploying")).toBe("waiting");
    expect(phaseOfStage(review, "reviewing")).toBe("in-progress");
    expect(phaseOfStage(review, "in-review")).toBeUndefined();
  });

  it("firstStageOfPhase and doneStage", () => {
    expect(firstStageOfPhase(development, "waiting")?.id).toBe("in-review");
    expect(firstStageOfPhase(review, "in-progress")?.id).toBe("reviewing");
    expect(firstStageOfPhase(chat, "waiting")?.id).toBe("waiting-on-reply");
    expect(doneStage(development)?.id).toBe("done");
  });

  it("nextStage is the following stage, never the done stage", () => {
    expect(nextStage(development, "backlog")?.id).toBe("in-progress");
    expect(nextStage(development, "in-progress")?.id).toBe("in-review");
    expect(nextStage(development, "in-review")?.id).toBe("waiting-on-reply");
    expect(nextStage(development, "deploying")).toBeUndefined();
    expect(nextStage(review, "reviewing")?.id).toBe("waiting-on-author");
    expect(nextStage(review, "waiting-on-author")).toBeUndefined();
    expect(nextStage(development, "nope")).toBeUndefined();
  });

  it("initialStage: the first backlog stage, or the first in-progress stage when it starts now", () => {
    expect(initialStage(development, false).id).toBe("backlog");
    expect(initialStage(development, true).id).toBe("in-progress");
    expect(initialStage(review, true).id).toBe("reviewing");
  });

  it("stageForTypeChange keeps the phase, honors an explicit stage, and falls back to In progress then Backlog", () => {
    expect(stageForTypeChange(review, "in-progress")?.id).toBe("reviewing");
    expect(stageForTypeChange(chat, "waiting")?.id).toBe("waiting-on-reply");
    expect(stageForTypeChange(development, "waiting", "approved")?.id).toBe(
      "approved",
    );
    expect(stageForTypeChange(development, "waiting", "nope")).toBeUndefined();
    const flat: TaskTypeDefinition = {
      id: "flat",
      label: "Flat",
      folder: "in-place",
      needs: "nothing",
      builtIn: false,
      stages: [
        { id: "backlog", label: "Backlog", phase: "backlog" },
        { id: "doing", label: "Doing", phase: "in-progress" },
        { id: "done", label: "Done", phase: "done" },
      ],
    };
    // No waiting stage: a waiting task lands in In progress.
    expect(stageForTypeChange(flat, "waiting")?.id).toBe("doing");
  });
});

describe("needs (docs/language.md C8)", () => {
  it("names what is missing", () => {
    expect(
      unmetNeed("nothing", { hasBranch: false, hasPullRequest: false }),
    ).toBe(undefined);
    expect(
      unmetNeed("branch", { hasBranch: true, hasPullRequest: false }),
    ).toBe(undefined);
    expect(
      unmetNeed("branch", { hasBranch: false, hasPullRequest: true }),
    ).toBe("a git branch");
    expect(
      unmetNeed("pull-request", { hasBranch: true, hasPullRequest: false }),
    ).toBe("a pull request");
    expect(
      unmetNeed("pull-request", { hasBranch: false, hasPullRequest: true }),
    ).toBeUndefined();
  });

  it("a task has a branch when it is repository-backed with a worktree, a PR when one is linked", () => {
    const base = { repositoryId: "github.com/o/r" } as Task;
    expect(taskNeedFacts(base, true)).toEqual({
      hasBranch: true,
      hasPullRequest: false,
    });
    expect(taskNeedFacts(base, false).hasBranch).toBe(false);
    // A folder task has no repository, so no branch even with a binding.
    expect(taskNeedFacts({ folderPath: "/x" } as Task, true).hasBranch).toBe(
      false,
    );
    expect(
      taskNeedFacts({ pr: { number: 1, state: "open" } } as Task, false)
        .hasPullRequest,
    ).toBe(true);
  });
});

describe("defaultTypeFor (docs/language.md C10)", () => {
  it("reviewer PR → review; in place or scratch → chat; else development", () => {
    expect(
      defaultTypeFor({ hasPullRequest: true, pullRequestRole: "reviewer" }),
    ).toBe("review");
    expect(
      defaultTypeFor({ hasPullRequest: true, pullRequestRole: "author" }),
    ).toBe("development");
    expect(defaultTypeFor({ inPlace: true })).toBe("chat");
    expect(defaultTypeFor({ scratch: true })).toBe("chat");
    expect(defaultTypeFor({})).toBe("development");
    // A reviewer PR wins over in place.
    expect(
      defaultTypeFor({
        hasPullRequest: true,
        pullRequestRole: "reviewer",
        inPlace: true,
      }),
    ).toBe("review");
  });
});

describe("phase transitions (docs/automations.md A5: today's, renamed)", () => {
  it("allows exactly today's edges", () => {
    const edges: Array<[string, string, boolean]> = [
      ["backlog", "in-progress", true],
      ["backlog", "done", true],
      ["backlog", "waiting", false],
      ["in-progress", "backlog", true],
      ["in-progress", "waiting", true],
      ["in-progress", "done", true],
      ["waiting", "in-progress", true],
      ["waiting", "done", true],
      ["waiting", "backlog", false],
      ["done", "in-progress", true],
      ["done", "backlog", false],
      ["done", "waiting", false],
      ["waiting", "waiting", true],
    ];
    for (const [from, to, allowed] of edges) {
      expect(
        isAllowedTransition(from as never, to as never),
        `${from} → ${to}`,
      ).toBe(allowed);
    }
    expect(() => assertAllowedTransition("backlog", "waiting")).toThrow(
      'Cannot move a task from "backlog" to "waiting"',
    );
  });

  it("a deploying task never returns to In progress (merged work is historical)", () => {
    expect(() =>
      assertMayReturnToInProgress("waiting", true, "in-progress"),
    ).toThrow(/cannot return to In progress/);
    expect(() =>
      assertMayReturnToInProgress("waiting", false, "in-progress"),
    ).not.toThrow();
    expect(() =>
      assertMayReturnToInProgress("waiting", true, "done"),
    ).not.toThrow();
  });
});
