import { isAbsolute, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { TaskSearchResult } from "../src/contracts/messaging.js";
import type { TaskTypeDefinition } from "../src/contracts/stages.js";
import {
  deriveMessageSender,
  formatTaskSearchLine,
  formatTaskSearchText,
  placeSearchResults,
  resolveAttachmentPaths,
  type TaskSearchEntry,
} from "../src/tools/task-search.js";

const CHAT: TaskTypeDefinition = {
  id: "chat",
  label: "Chat",
  folder: "in-place",
  needs: "nothing",
  builtIn: true,
  stages: [
    { id: "backlog", label: "Backlog", phase: "backlog" },
    { id: "in-progress", label: "In progress", phase: "in-progress" },
    {
      id: "waiting-on-reply",
      label: "Waiting on reply",
      phase: "waiting",
      behavior: "slack",
    },
    { id: "done", label: "Done", phase: "done" },
  ],
};

/** A find result already placed: type Chat, stage In progress. */
function result(overrides: Partial<TaskSearchEntry> = {}): TaskSearchEntry {
  return {
    id: "t-1",
    title: "Fix login",
    type: "chat",
    typeLabel: "Chat",
    stage: "In progress",
    stageId: "in-progress",
    phase: "in-progress",
    run: "running",
    relation: "child",
    ...overrides,
  };
}

describe("formatTaskSearchLine", () => {
  it("names id, title, type, stage (phase), run state and relation", () => {
    expect(formatTaskSearchLine(result())).toBe(
      '"Fix login" (t-1) · Chat · In progress · running · child',
    );
  });

  it("says whether a send would be direct or needs approval (nothing for the task itself)", () => {
    expect(formatTaskSearchLine(result({ send: "direct" }))).toBe(
      '"Fix login" (t-1) · Chat · In progress · running · child · direct',
    );
    expect(
      formatTaskSearchLine(
        result({ relation: "none", send: "needs-approval" }),
      ),
    ).toBe(
      '"Fix login" (t-1) · Chat · In progress · running · unrelated · needs approval',
    );
    expect(formatTaskSearchLine(result({ relation: "self" }))).toBe(
      '"Fix login" (t-1) · Chat · In progress · running · self',
    );
  });

  it("appends repository, branch and PR when present", () => {
    expect(
      formatTaskSearchLine(
        result({
          run: "your-move",
          relation: "none",
          repositoryId: "github.com/org/repo",
          branch: "fix-login",
          prNumber: 412,
        }),
      ),
    ).toBe(
      '"Fix login" (t-1) · Chat · In progress · your move · unrelated · github.com/org/repo@fix-login · PR #412',
    );
  });
});

describe("placeSearchResults", () => {
  const found = (id: string): TaskSearchResult => ({
    id,
    title: id,
    state: "awaiting",
    run: "not-running",
    relation: "none",
  });

  it("adds type, stage label and phase from the task, and drops the legacy state", async () => {
    const [entry] = await placeSearchResults(
      [found("a")],
      async () => ({
        type: "chat",
        phase: "waiting",
        stage: "waiting-on-reply",
      }),
      [CHAT],
    );
    expect(entry).toEqual({
      id: "a",
      title: "a",
      run: "not-running",
      relation: "none",
      type: "chat",
      typeLabel: "Chat",
      stage: "Waiting on reply",
      stageId: "waiting-on-reply",
      phase: "waiting",
    });
  });

  it("reports a dropped Done task's ending, and leaves a vanished task unplaced", async () => {
    const entries = await placeSearchResults(
      [found("a"), found("gone")],
      async (id) =>
        id === "a"
          ? { type: "chat", phase: "done", stage: "done", outcome: "dropped" }
          : undefined,
      [CHAT],
    );
    expect(entries[0]).toMatchObject({ phase: "done", ending: "dropped" });
    expect(formatTaskSearchLine(entries[0] as TaskSearchEntry)).toContain(
      "Chat · Done (dropped) · ",
    );
    expect(entries[1]).not.toHaveProperty("stage");
    expect(formatTaskSearchLine(entries[1] as TaskSearchEntry)).toBe(
      '"gone" (gone) · not running · unrelated',
    );
  });
});

describe("formatTaskSearchText", () => {
  it("is one line per match", () => {
    const text = formatTaskSearchText(
      [
        result(),
        result({
          id: "t-2",
          title: "Other",
          stage: "Waiting on reply",
          stageId: "waiting-on-reply",
          phase: "waiting",
        }),
      ],
      "x",
    );
    expect(text.split("\n")).toHaveLength(2);
    expect(text).toContain("(t-2) · Chat · Waiting on reply (Waiting) ·");
  });

  it("explains an empty result", () => {
    expect(formatTaskSearchText([], "nothing")).toContain(
      'No tasks match "nothing"',
    );
  });
});

describe("deriveMessageSender", () => {
  it("is the task only in the pane's own task session", () => {
    expect(
      deriveMessageSender({ sessionIsTask: true, taskId: "t", cwd: "/w" }),
    ).toEqual({ kind: "task", taskId: "t" });
  });

  it("is a session sender otherwise, with the session id when known", () => {
    expect(
      deriveMessageSender({
        sessionIsTask: false,
        taskId: "t",
        cwd: "/w",
        sessionId: "s1",
      }),
    ).toEqual({ kind: "session", cwd: "/w", sessionId: "s1" });
    expect(
      deriveMessageSender({
        sessionIsTask: false,
        taskId: undefined,
        cwd: "/w",
      }),
    ).toEqual({ kind: "session", cwd: "/w" });
  });
});

describe("resolveAttachmentPaths", () => {
  it("resolves relative paths against cwd and keeps absolute ones", () => {
    const out = resolveAttachmentPaths(["shots/a.png", "/abs/b.png"], "/work");
    expect(out).toEqual([resolve("/work", "shots/a.png"), "/abs/b.png"]);
    expect(out?.every(isAbsolute)).toBe(true);
  });

  it("is undefined for nothing", () => {
    expect(resolveAttachmentPaths(undefined, "/w")).toBeUndefined();
    expect(resolveAttachmentPaths([], "/w")).toBeUndefined();
  });
});
