import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  JsonTaskStateAccess,
  legacyFieldsFor,
  legacyTaskType,
  migrateLegacyTaskFields,
} from "../src/access/json-task-state-access.js";
import type { Task } from "../src/contracts/model.js";
import * as fileLock from "../src/utilities/file-lock.js";
import { captureLogger } from "./fixtures/capture-logger.js";

describe("JsonTaskStateAccess", () => {
  let dir: string;
  let access: JsonTaskStateAccess;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "harbormaster-core-test-"));
    access = new JsonTaskStateAccess(join(dir, "tasks.json"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  const makeTask = (overrides: Partial<Task> = {}): Task => ({
    id: "task-1",
    kind: "task",
    phase: "backlog",
    type: "development",
    stage: "backlog",
    title: "Write tests",
    initialPrompt: "Write some tests",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    stateChangedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  });

  it("round-trips a task through create/list/get", async () => {
    expect(await access.listTasks()).toEqual([]);
    const task = makeTask();
    await access.createTask(task);

    expect(await access.listTasks()).toEqual([task]);
    expect(await access.getTask(task.id)).toEqual(task);
    expect(await access.getTask("missing")).toBeUndefined();
  });

  it("round-trips through a fresh instance pointed at the same file (persists to disk)", async () => {
    const task = makeTask();
    await access.createTask(task);

    const reopened = new JsonTaskStateAccess(access.statePath);
    expect(await reopened.listTasks()).toEqual([task]);
  });

  it("replaceTask overwrites an existing task", async () => {
    const task = makeTask();
    await access.createTask(task);
    const updated: Task = {
      ...task,
      title: "Write more tests",
      phase: "in-progress",
      stage: "in-progress",
    };
    await access.replaceTask(updated);

    expect(await access.getTask(task.id)).toEqual(updated);
  });

  it("patchTask applies a patch to the task as persisted now, not a caller's snapshot", async () => {
    const task = makeTask();
    await access.createTask(task);
    const stale = { ...task };
    // Someone else moved the task after `stale` was read.
    await access.replaceTask({
      ...task,
      phase: "in-progress",
      stage: "in-progress",
    });

    const patched = await access.patchTask(task.id, (current) => ({
      ...current,
      lastError: "boom",
    }));

    expect(stale.phase).toBe("backlog");
    expect(patched).toMatchObject({ phase: "in-progress", lastError: "boom" });
    expect(await access.getTask(task.id)).toEqual(patched);
  });

  it("patchTask leaves the task untouched when the patch returns undefined, and resolves undefined for a missing task", async () => {
    const task = makeTask();
    await access.createTask(task);
    expect(await access.patchTask(task.id, () => undefined)).toEqual(task);
    expect(await access.getTask(task.id)).toEqual(task);
    expect(
      await access.patchTask("missing", (current) => current),
    ).toBeUndefined();
  });

  it("replaceTask rejects an unknown id", async () => {
    await expect(
      access.replaceTask(makeTask({ id: "missing" })),
    ).rejects.toThrow(/not found/);
  });

  it("createTask rejects a duplicate id", async () => {
    await access.createTask(makeTask());
    await expect(access.createTask(makeTask())).rejects.toThrow(
      /already exists/,
    );
  });

  it("removeTask deletes a task", async () => {
    const task = makeTask();
    await access.createTask(task);
    await access.removeTask(task.id);

    expect(await access.listTasks()).toEqual([]);
  });

  it("polls an idle launch queue without locking and claims new work only once", async () => {
    const task = makeTask();
    await access.createTask(task);
    const lock = vi.spyOn(fileLock, "withFileLock");
    const claim = (store: JsonTaskStateAccess) =>
      store.claimQueuedLaunches(1, task.createdAt);
    expect(await claim(access)).toEqual([]);
    expect(lock).not.toHaveBeenCalled();

    const other = new JsonTaskStateAccess(access.statePath);
    await other.replaceTask({
      ...task,
      phase: "in-progress",
      stage: "in-progress",
      launch: { status: "queued", requestedAt: task.createdAt },
    });
    lock.mockClear();
    const claims = await Promise.all([claim(access), claim(other)]);
    expect(lock).toHaveBeenCalled();
    expect(claims.flat().map((item) => item.id)).toEqual([task.id]);
    lock.mockClear();
    expect(await claim(access)).toEqual([]);
    expect(lock).not.toHaveBeenCalled();
  });

  /** A task record as every release before the phase rename wrote it. */
  const legacyTask = (
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    id: "legacy-1",
    kind: "task",
    state: "working",
    title: "Old task",
    initialPrompt: "do it",
    repositoryId: "github.com/org/repo",
    branch: "feature/x",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    stateChangedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  });

  const writeLegacy = async (
    tasks: Array<Record<string, unknown>>,
  ): Promise<string> => {
    const file = join(dir, "tasks.json");
    await writeFile(file, JSON.stringify({ version: 1, tasks }));
    return file;
  };

  /** The validator every older build ran (kept verbatim to prove the dual-write). */
  const oldValidatorAccepts = (value: unknown): boolean => {
    const isRecord = (v: unknown): v is Record<string, unknown> =>
      Boolean(v) && typeof v === "object" && !Array.isArray(v);
    const isString = (v: unknown) => typeof v === "string" && v.length > 0;
    const optionalString = (v: unknown) =>
      v === undefined || typeof v === "string";
    const validAwaiting = (v: unknown): boolean => {
      if (v === undefined) return true;
      if (!isRecord(v)) return false;
      if (v.kind === "review" || v.kind === "author-response") return true;
      if (v.kind === "slack") return optionalString(v.permalink);
      if (v.kind === "deploy")
        return isString(v.stageId) && isString(v.stageLabel);
      return false;
    };
    if (
      !isRecord(value) ||
      value.version !== 1 ||
      !Array.isArray(value.tasks)
    ) {
      return false;
    }
    return value.tasks.every(
      (task) =>
        isRecord(task) &&
        isString(task.id) &&
        (task.kind === "task" || task.kind === "temp_task") &&
        ["backlog", "working", "awaiting", "done"].includes(
          task.state as string,
        ) &&
        isString(task.title) &&
        typeof task.initialPrompt === "string" &&
        optionalString(task.repositoryId) &&
        optionalString(task.folderPath) &&
        optionalString(task.branch) &&
        validAwaiting(task.awaiting) &&
        isString(task.createdAt) &&
        isString(task.updatedAt) &&
        isString(task.stateChangedAt),
    );
  };

  it('reads a pre-0.2.3 file whose tasks still say state "dev" as In progress, and persists the new fields on the next write', async () => {
    const file = await writeLegacy([
      legacyTask({ id: "old-1", state: "dev" }),
      legacyTask({ id: "old-2", state: "done" }),
    ]);
    const fresh = new JsonTaskStateAccess(file);
    expect(
      (await fresh.listTasks()).map((task) => [task.phase, task.stage]),
    ).toEqual([
      ["in-progress", "in-progress"],
      ["done", "done"],
    ]);
    await fresh.createTask(makeTask({ id: "new-1" }));
    const written = await readFile(file, "utf8");
    expect(written).not.toContain('"dev"');
    expect(oldValidatorAccepts(JSON.parse(written))).toBe(true);
  });

  it("logs each migration once per file content, not on every cached read", async () => {
    const file = await writeLegacy([
      legacyTask({ id: "old-1", state: "dev" }),
      legacyTask({ id: "old-2", state: "dev" }),
      legacyTask({ id: "old-3", state: "done" }),
    ]);
    const logger = captureLogger();
    const logged = new JsonTaskStateAccess(file, undefined, logger);
    await logged.listTasks();
    await logged.getTask("old-1");
    await logged.listTasks();
    expect(logger.lines).toEqual([
      {
        level: "info",
        scope: "state",
        message: `migrated 2 task(s) dev→working in ${file}`,
        fields: { file, count: 2 },
      },
      {
        level: "info",
        scope: "state",
        message: `migrated 3 task(s) to phase/stage fields in ${file}`,
        fields: { file, count: 3 },
      },
    ]);
    // A write persists the new fields: later parses have nothing to migrate.
    await logged.createTask(makeTask({ id: "new-1" }));
    await logged.listTasks();
    expect(logger.lines).toHaveLength(2);
  });

  it("round-trips the phase-2a fields (repository/branch/pr/issue/environment)", async () => {
    const task = makeTask({
      repositoryId: "github.com/org/repo",
      branch: "feature/x",
      targetBranch: "main",
      pr: { number: 42, state: "open" },
      issueRef: "org/repo#7",
      phase: "waiting",
      stage: "deploying",
      environment: { id: "staging", label: "Staging" },
    });
    await access.createTask(task);

    expect(await access.getTask(task.id)).toEqual(task);

    const reopened = new JsonTaskStateAccess(access.statePath);
    expect(await reopened.listTasks()).toEqual([task]);
  });

  describe("load-time migration (every legacy state / awaiting combination)", () => {
    const cases: Array<{
      name: string;
      legacy: Record<string, unknown>;
      expected: Record<string, unknown>;
    }> = [
      {
        name: "backlog",
        legacy: { state: "backlog" },
        expected: { phase: "backlog", stage: "backlog", type: "development" },
      },
      {
        name: "working",
        legacy: { state: "working" },
        expected: {
          phase: "in-progress",
          stage: "in-progress",
          type: "development",
        },
      },
      {
        name: "working reviewer PR (Review type)",
        legacy: {
          state: "working",
          pr: { number: 3, state: "open", role: "reviewer" },
        },
        expected: { phase: "in-progress", stage: "reviewing", type: "review" },
      },
      {
        name: "awaiting review",
        legacy: { state: "awaiting", awaiting: { kind: "review" } },
        expected: { phase: "waiting", stage: "in-review" },
      },
      {
        name: "awaiting with no stored reason reads as a review wait",
        legacy: { state: "awaiting" },
        expected: { phase: "waiting", stage: "in-review" },
      },
      {
        name: "awaiting slack with a permalink",
        legacy: {
          state: "awaiting",
          awaiting: { kind: "slack", permalink: "https://x.slack.com/a/1" },
        },
        expected: {
          phase: "waiting",
          stage: "waiting-on-reply",
          stageInputs: { permalink: "https://x.slack.com/a/1" },
        },
      },
      {
        name: "awaiting slack without a permalink",
        legacy: { state: "awaiting", awaiting: { kind: "slack" } },
        expected: { phase: "waiting", stage: "waiting-on-reply" },
      },
      {
        name: "awaiting author response (reviewer)",
        legacy: {
          state: "awaiting",
          awaiting: { kind: "author-response" },
          pr: { number: 3, state: "open", role: "reviewer" },
        },
        expected: {
          phase: "waiting",
          stage: "waiting-on-author",
          type: "review",
        },
      },
      {
        name: "awaiting a configured deploy environment",
        legacy: {
          state: "awaiting",
          awaiting: {
            kind: "deploy",
            stageId: "staging",
            stageLabel: "Staging",
          },
        },
        expected: {
          phase: "waiting",
          stage: "deploying",
          environment: { id: "staging", label: "Staging" },
        },
      },
      {
        name: "awaiting the environment-less production wait",
        legacy: {
          state: "awaiting",
          awaiting: {
            kind: "deploy",
            stageId: "__production",
            stageLabel: "Production deploy",
          },
        },
        expected: {
          phase: "waiting",
          stage: "deploying",
          environment: { id: "__production", label: "Production deploy" },
        },
      },
      {
        name: "an addon awaiting kind becomes a waiting stage of the same id",
        legacy: { state: "awaiting", awaiting: { kind: "qa-signoff" } },
        expected: { phase: "waiting", stage: "qa-signoff" },
      },
      {
        name: "done (history unknown: completed)",
        legacy: { state: "done", completedAt: "2026-01-02T00:00:00.000Z" },
        expected: { phase: "done", stage: "done", outcome: "completed" },
      },
      {
        name: "a folder task is a Chat",
        legacy: {
          state: "working",
          repositoryId: undefined,
          branch: undefined,
          folderPath: "/tmp/notes",
        },
        expected: { phase: "in-progress", stage: "in-progress", type: "chat" },
      },
      {
        name: "a scratch (repository-less) task is a Chat",
        legacy: {
          state: "backlog",
          kind: "temp_task",
          repositoryId: undefined,
          branch: undefined,
        },
        expected: { phase: "backlog", stage: "backlog", type: "chat" },
      },
    ];

    for (const { name, legacy, expected } of cases) {
      it(name, async () => {
        const file = await writeLegacy([legacyTask(legacy)]);
        const [task] = await new JsonTaskStateAccess(file).listTasks();
        expect(task).toMatchObject(expected);
        // The legacy columns are consumed: core code never reads them.
        expect(task).not.toHaveProperty("state");
        expect(task).not.toHaveProperty("awaiting");
        if (expected.phase !== "done")
          expect(task).not.toHaveProperty("outcome");
        if (!("environment" in expected)) {
          expect(task).not.toHaveProperty("environment");
        }
      });
    }

    it("derives the type like the migration table says", () => {
      expect(
        legacyTaskType({ repositoryId: "r", pr: { role: "reviewer" } }),
      ).toBe("review");
      expect(
        legacyTaskType({ repositoryId: "r", pr: { role: "author" } }),
      ).toBe("development");
      expect(legacyTaskType({ folderPath: "/x" })).toBe("chat");
      expect(legacyTaskType({ repositoryId: "r" })).toBe("development");
    });

    it("is idempotent: a second pass over migrated data changes nothing", () => {
      const file = {
        version: 1,
        tasks: [
          legacyTask({
            id: "a",
            state: "awaiting",
            awaiting: { kind: "slack" },
          }),
          legacyTask({ id: "b", state: "done" }),
          legacyTask({ id: "c", state: "working" }),
        ],
      };
      expect(migrateLegacyTaskFields(file)).toEqual(["a", "b", "c"]);
      const once = structuredClone(file);
      expect(migrateLegacyTaskFields(file)).toEqual([]);
      expect(file).toEqual(once);
    });

    it("keeps an existing type, stage and outcome (a task already migrated, e.g. approved)", async () => {
      const file = await writeLegacy([
        legacyTask({
          id: "kept",
          state: "awaiting",
          awaiting: { kind: "review" },
          phase: "waiting",
          type: "development",
          stage: "approved",
        }),
        legacyTask({
          id: "dropped",
          state: "done",
          phase: "done",
          type: "development",
          stage: "done",
          outcome: "dropped",
        }),
      ]);
      const tasks = await new JsonTaskStateAccess(file).listTasks();
      expect(tasks.map((task) => [task.stage, task.outcome])).toEqual([
        ["approved", undefined],
        ["done", "dropped"],
      ]);
    });

    it("re-derives the new fields when an older build moved the task (the legacy pair wins)", async () => {
      // The other Mac's older release writes only `state` / `awaiting`.
      const file = await writeLegacy([
        legacyTask({
          id: "moved",
          state: "awaiting",
          awaiting: { kind: "slack" },
          phase: "in-progress",
          type: "development",
          stage: "in-progress",
        }),
        legacyTask({
          id: "reopened",
          state: "working",
          phase: "done",
          type: "development",
          stage: "done",
          outcome: "dropped",
        }),
      ]);
      const [moved, reopened] = await new JsonTaskStateAccess(file).listTasks();
      expect(moved).toMatchObject({
        phase: "waiting",
        stage: "waiting-on-reply",
      });
      expect(reopened).toMatchObject({
        phase: "in-progress",
        stage: "in-progress",
      });
      expect(reopened).not.toHaveProperty("outcome");
    });

    it("never fails the board over an old id: dev, working and awaiting all load", async () => {
      const file = await writeLegacy([
        legacyTask({ id: "1", state: "dev" }),
        legacyTask({ id: "2", state: "working" }),
        legacyTask({ id: "3", state: "awaiting" }),
      ]);
      expect(await new JsonTaskStateAccess(file).listTasks()).toHaveLength(3);
    });

    it("still rejects a file with an unknown state and no new fields", async () => {
      const file = await writeLegacy([legacyTask({ state: "limbo" })]);
      await expect(new JsonTaskStateAccess(file).listTasks()).rejects.toThrow(
        /corrupt task state/,
      );
    });
  });

  describe("dual-write (older builds keep reading the file)", () => {
    const waitingTasks: Task[] = [
      makeTask({ id: "w-backlog" }),
      makeTask({
        id: "w-progress",
        phase: "in-progress",
        stage: "in-progress",
      }),
      makeTask({ id: "w-review", phase: "waiting", stage: "in-review" }),
      makeTask({ id: "w-approved", phase: "waiting", stage: "approved" }),
      makeTask({
        id: "w-reply",
        phase: "waiting",
        stage: "waiting-on-reply",
        stageInputs: { permalink: "https://x.slack.com/a/1" },
      }),
      makeTask({
        id: "w-author",
        phase: "waiting",
        stage: "waiting-on-author",
        type: "review",
      }),
      makeTask({
        id: "w-staging",
        phase: "waiting",
        stage: "deploying",
        environment: { id: "staging", label: "Staging" },
      }),
      makeTask({ id: "w-prod", phase: "waiting", stage: "deploying" }),
      makeTask({
        id: "w-custom",
        phase: "waiting",
        stage: "qa-signoff",
        type: "qa",
      }),
      makeTask({
        id: "w-done",
        phase: "done",
        stage: "done",
        outcome: "dropped",
      }),
    ];

    it("writes state and awaiting next to the new fields; the OLD validator accepts the file", async () => {
      for (const task of waitingTasks) await access.createTask(task);
      const onDisk = JSON.parse(await readFile(access.statePath, "utf8"));
      expect(oldValidatorAccepts(onDisk)).toBe(true);
      const byId = new Map(
        onDisk.tasks.map((task: Record<string, unknown>) => [task.id, task]),
      );
      const pair = (id: string) => {
        const task = byId.get(id) as Record<string, unknown>;
        return [task.state, task.awaiting];
      };
      expect(pair("w-backlog")).toEqual(["backlog", undefined]);
      expect(pair("w-progress")).toEqual(["working", undefined]);
      expect(pair("w-review")).toEqual(["awaiting", { kind: "review" }]);
      // Approved has no legacy twin: an older build sees a review wait.
      expect(pair("w-approved")).toEqual(["awaiting", { kind: "review" }]);
      expect(pair("w-reply")).toEqual([
        "awaiting",
        { kind: "slack", permalink: "https://x.slack.com/a/1" },
      ]);
      expect(pair("w-author")).toEqual([
        "awaiting",
        { kind: "author-response" },
      ]);
      expect(pair("w-staging")).toEqual([
        "awaiting",
        { kind: "deploy", stageId: "staging", stageLabel: "Staging" },
      ]);
      expect(pair("w-prod")).toEqual([
        "awaiting",
        {
          kind: "deploy",
          stageId: "__production",
          stageLabel: "Production deploy",
        },
      ]);
      expect(pair("w-custom")).toEqual(["awaiting", { kind: "review" }]);
      expect(pair("w-done")).toEqual(["done", undefined]);
      // The new fields are on disk too.
      expect(byId.get("w-done")).toMatchObject({
        phase: "done",
        stage: "done",
        outcome: "dropped",
        type: "development",
      });
    });

    it("round-trips: what the new code wrote reads back unchanged (no legacy leak, no drift)", async () => {
      for (const task of waitingTasks) await access.createTask(task);
      const reread = await new JsonTaskStateAccess(
        access.statePath,
      ).listTasks();
      expect(reread).toEqual(waitingTasks);
    });

    it("re-derives the legacy pair on every save, so a move never leaves a stale state behind", async () => {
      await access.createTask(makeTask());
      await access.patchTask("task-1", (task) => ({
        ...task,
        phase: "waiting",
        stage: "waiting-on-reply",
      }));
      const onDisk = JSON.parse(await readFile(access.statePath, "utf8"));
      expect(onDisk.tasks[0]).toMatchObject({
        state: "awaiting",
        awaiting: { kind: "slack" },
        phase: "waiting",
      });
      await access.patchTask("task-1", (task) => ({
        ...task,
        phase: "in-progress",
        stage: "in-progress",
      }));
      const after = JSON.parse(await readFile(access.statePath, "utf8"));
      expect(after.tasks[0].state).toBe("working");
      expect(after.tasks[0]).not.toHaveProperty("awaiting");
    });

    it("legacyFieldsFor maps phases to the old column ids", () => {
      expect(
        (["backlog", "in-progress", "waiting", "done"] as const).map(
          (phase) => legacyFieldsFor({ phase, stage: phase }).state,
        ),
      ).toEqual(["backlog", "working", "awaiting", "done"]);
    });
  });
});
