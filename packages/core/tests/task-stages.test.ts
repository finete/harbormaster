// Integration tests for the stage commands (docs/automations.md "Commands"):
// task types, `moveTask` into stages, `toDone` with an ending, `createTask` /
// `launchTask` with a type, `changeTaskType`, `continueAsType` and the
// `setTaskTypes` registry, wired to real git repositories and worktrees in
// temp dirs. GitHub / HTTP access is stubbed and never invoked.

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { JsonTaskStateAccess } from "../src/access/json-task-state-access.js";
import type {
  PullRequestAccess,
  VersionAccess,
} from "../src/contracts/github.js";
import type { Clock, Task } from "../src/contracts/index.js";
import type {
  ChangeTaskTypeRefusal,
  TaskTypeDefinition,
} from "../src/contracts/stages.js";
import { builtinTaskTypes } from "../src/engines/task-types.js";
import { type Core, type CoreManager, createCore } from "../src/index.js";

const execFileAsync = promisify(execFile);
async function git(args: string[], cwd?: string): Promise<string> {
  return (await execFileAsync("git", args, { cwd })).stdout.trim();
}
let gitAvailable = true;
beforeAll(async () => {
  try {
    await git(["--version"]);
  } catch {
    gitAvailable = false;
  }
});

class FixedClock implements Clock {
  now(): Date {
    return new Date("2026-01-01T00:00:00.000Z");
  }
}
let counter = 0;
const sequentialIds = {
  next: () => `id-${(++counter).toString().padStart(8, "0")}`,
};
const noGithub = new Proxy({} as PullRequestAccess & VersionAccess, {
  get: () => () => {
    throw new Error("GitHub/HTTP access must not be used in these tests");
  },
});

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

interface Fixture {
  root: string;
  stateDir: string;
  checkout: string;
  repositoryId: string;
  core: Core;
  store: JsonTaskStateAccess;
}

async function fixture(): Promise<Fixture> {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "harbormaster-task-stages-")),
  );
  roots.push(root);
  const stateDir = join(root, "state");
  const codeRoot = join(root, "Code");
  const checkout = join(codeRoot, "harbor-repo");
  await mkdir(stateDir, { recursive: true });
  await git(["init", "-q", "-b", "main", checkout]);
  await git(
    [
      "-c",
      "user.name=Harbormaster Test",
      "-c",
      "user.email=harbormaster-test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "init",
    ],
    checkout,
  );
  await git(
    ["remote", "add", "origin", "git@github.com:acme/harbor-repo.git"],
    checkout,
  );
  await writeFile(
    join(stateDir, "config.json"),
    JSON.stringify({ automation: false, codeRoot, branchPrefix: "" }),
  );
  counter = 0;
  const core = createCore({
    stateDir,
    clock: new FixedClock(),
    ids: sequentialIds,
    pullRequests: noGithub,
    versions: noGithub,
  });
  return {
    root,
    stateDir,
    checkout,
    repositoryId: "github.com/acme/harbor-repo",
    core,
    store: new JsonTaskStateAccess(join(stateDir, "tasks.json")),
  };
}

const isRefusal = (
  result: Task | ChangeTaskTypeRefusal,
): result is ChangeTaskTypeRefusal => "refused" in result;

describe.skipIf(!gitAvailable)("task types registry", () => {
  it("lists the three built-in types until the automations runtime hands in its own", async () => {
    const f = await fixture();
    const listed = await f.core.commands.listTaskTypes();
    expect(listed.map((type) => type.id)).toEqual([
      "development",
      "review",
      "chat",
    ]);
    // A copy: callers never mutate the registry.
    listed[0]?.stages.pop();
    expect((await f.core.commands.listTaskTypes())[0]?.stages).toHaveLength(7);
  });

  it("setTaskTypes: built-ins sort first, user types by label; a missing built-in falls back to its shipped definition; an edited built-in is kept", async () => {
    const f = await fixture();
    const manager = f.core.commands as unknown as CoreManager;
    const user = (id: string, label: string): TaskTypeDefinition => ({
      id,
      label,
      folder: "worktree",
      needs: "branch",
      builtIn: false,
      stages: [
        { id: "backlog", label: "Backlog", phase: "backlog" },
        { id: "doing", label: "Doing", phase: "in-progress" },
        { id: "done", label: "Done", phase: "done" },
      ],
    });
    const chat = builtinTaskTypes().find((type) => type.id === "chat");
    if (!chat) throw new Error("fixture");
    const editedChat = { ...chat, label: "Conversation" };
    manager.setTaskTypes([user("qa", "QA"), editedChat, user("ops", "Ops")]);
    expect(
      (await f.core.commands.listTaskTypes()).map((type) => [
        type.id,
        type.label,
      ]),
    ).toEqual([
      ["development", "Development"],
      ["review", "Review"],
      ["chat", "Conversation"],
      ["ops", "Ops"],
      ["qa", "QA"],
    ]);
    expect(manager.taskTypes().map((type) => type.id)).toEqual([
      "development",
      "review",
      "chat",
      "ops",
      "qa",
    ]);
    // An empty list resets to the built-ins.
    manager.setTaskTypes([]);
    expect(
      (await f.core.commands.listTaskTypes()).map((type) => type.label),
    ).toEqual(["Development", "Review", "Chat"]);
  });

  it("a user type's stages are real moveTask targets, and Done lands in its done stage", async () => {
    const f = await fixture();
    const manager = f.core.commands as unknown as CoreManager;
    manager.setTaskTypes([
      {
        id: "support",
        label: "Support",
        folder: "in-place",
        needs: "nothing",
        builtIn: false,
        stages: [
          { id: "inbox", label: "Inbox", phase: "backlog" },
          { id: "triage", label: "Triage", phase: "in-progress" },
          { id: "customer", label: "Customer", phase: "waiting" },
          { id: "closed", label: "Closed", phase: "done" },
        ],
      },
    ]);
    const task = await f.core.commands.createTask({
      title: "Ticket",
      initialPrompt: "",
      type: "support",
    });
    expect(task).toMatchObject({
      type: "support",
      stage: "inbox",
      phase: "backlog",
    });
    const started = await f.core.commands.moveTask(task.id, "triage");
    expect(started).toMatchObject({ phase: "in-progress", stage: "triage" });
    const waiting = await f.core.commands.moveTask(task.id, "customer");
    expect(waiting).toMatchObject({ phase: "waiting", stage: "customer" });
    const done = await f.core.commands.toDone(task.id, {
      force: { confirmed: true },
    });
    if ("requiresConfirmation" in done) throw new Error("unexpected question");
    expect(done.task).toMatchObject({ phase: "done", stage: "closed" });
    const reopened = await f.core.commands.reopenTask(task.id);
    expect(reopened.task).toMatchObject({
      phase: "in-progress",
      stage: "triage",
    });
  });

  it("a task of a type that no longer loads keeps its fields, stays on the board, and can still be finished", async () => {
    const f = await fixture();
    const parked = await f.core.commands.createTask({
      title: "Orphan",
      initialPrompt: "",
    });
    await f.store.patchTask(parked.id, (task) => ({
      ...task,
      type: "gone",
      phase: "waiting",
      stage: "custom-stage",
    }));
    const columns = await f.core.commands.listBoard();
    const waiting = columns.find((column) => column.id === "waiting");
    expect(waiting?.groups[0]).toMatchObject({
      stageId: "custom-stage",
      primaryLabel: "custom-stage",
      typeLabel: "gone",
    });
    // A stage id of a type that no longer loads is unknowable...
    await expect(
      f.core.commands.moveTask(parked.id, "approved"),
    ).rejects.toThrow("Unknown task type: gone");
    // ...but a phase id stands for itself.
    const moved = await f.core.commands.moveTask(parked.id, "in-progress");
    expect(moved).toMatchObject({
      type: "gone",
      phase: "in-progress",
      stage: "in-progress",
    });
    await f.store.patchTask(parked.id, (task) => ({
      ...task,
      phase: "waiting",
      stage: "custom-stage",
    }));
    const done = await f.core.commands.toDone(parked.id, {
      force: { confirmed: true },
    });
    if ("requiresConfirmation" in done) throw new Error("unexpected question");
    expect(done.task).toMatchObject({
      phase: "done",
      stage: "done",
      type: "gone",
    });
  });
});

describe.skipIf(!gitAvailable)("createTask / launchTask with a type", () => {
  it("derives the type from what the task binds: a repository → development, a folder or scratch → chat", async () => {
    const f = await fixture();
    const dev = await f.core.commands.createTask({
      title: "Code",
      initialPrompt: "",
      repositoryId: f.repositoryId,
    });
    expect(dev).toMatchObject({ type: "development", stage: "backlog" });
    const scratch = await f.core.commands.createTask({
      title: "Notes",
      initialPrompt: "",
    });
    expect(scratch.type).toBe("chat");
    const folder = join(f.root, "notes");
    await mkdir(folder);
    const inFolder = await f.core.commands.createTask({
      title: "In a folder",
      initialPrompt: "",
      folderPath: folder,
    });
    expect(inFolder.type).toBe("chat");
    const inPlace = await f.core.commands.createTask({
      title: "In the checkout",
      initialPrompt: "",
      repositoryId: f.repositoryId,
      inPlace: true,
    });
    expect(inPlace).toMatchObject({ type: "chat", folderPath: f.checkout });
    expect(inPlace.repositoryId).toBeUndefined();
  });

  it("an explicit type must exist and the task must have what it needs", async () => {
    const f = await fixture();
    await expect(
      f.core.commands.createTask({
        title: "x",
        initialPrompt: "",
        type: "nope",
      }),
    ).rejects.toThrow("Unknown task type: nope");
    await expect(
      f.core.commands.createTask({
        title: "x",
        initialPrompt: "",
        type: "review",
      }),
    ).rejects.toThrow(
      "A Review task can't be created here: it needs a pull request",
    );
    await expect(
      f.core.commands.createTask({
        title: "x",
        initialPrompt: "",
        type: "development",
      }),
    ).rejects.toThrow("it needs a git branch");
    const chat = await f.core.commands.createTask({
      title: "Chat in the repo",
      initialPrompt: "",
      repositoryId: f.repositoryId,
      inPlace: true,
      type: "chat",
      start: true,
    });
    expect(chat).toMatchObject({
      type: "chat",
      phase: "in-progress",
      stage: "in-progress",
    });
  });

  it("created started: the type's first in-progress stage; parked: its first backlog stage", async () => {
    const f = await fixture();
    const started = await f.core.commands.createTask({
      title: "Go",
      initialPrompt: "",
      repositoryId: f.repositoryId,
      start: true,
    });
    expect(started).toMatchObject({
      type: "development",
      phase: "in-progress",
      stage: "in-progress",
    });
    expect(started).not.toHaveProperty("state");
  });

  it("launchTask takes a type: chat implies in place, an explicit development in place is refused, an unknown type is refused", async () => {
    const f = await fixture();
    const chat = await f.core.commands.launchTask({
      relation: "standalone",
      title: "Talk",
      prompt: "hello",
      repository: { repositoryId: f.repositoryId },
      type: "chat",
    });
    expect(chat).toMatchObject({
      type: "chat",
      phase: "in-progress",
      stage: "in-progress",
      folderPath: f.checkout,
    });
    const dev = await f.core.commands.launchTask({
      relation: "standalone",
      title: "Build",
      prompt: "go",
      repository: { repositoryId: f.repositoryId },
    });
    expect(dev).toMatchObject({ type: "development", stage: "in-progress" });
    await expect(
      f.core.commands.launchTask({
        relation: "standalone",
        title: "Bad",
        prompt: "go",
        repository: { repositoryId: f.repositoryId },
        inPlace: true,
        type: "development",
      }),
    ).rejects.toThrow("it needs a git branch");
    await expect(
      f.core.commands.launchTask({
        relation: "standalone",
        title: "Bad",
        prompt: "go",
        repository: { repositoryId: f.repositoryId },
        type: "nope",
      }),
    ).rejects.toThrow("Unknown task type: nope");
    await expect(
      f.core.commands.launchTask({
        relation: "standalone",
        title: "Bad review",
        prompt: "go",
        repository: { repositoryId: f.repositoryId },
        type: "review",
      }),
    ).rejects.toThrow("it needs a pull request");
  });
});

describe.skipIf(!gitAvailable)("toDone with an ending", () => {
  it("Done records `completed`, Drop records `dropped`, both land in the type's done stage with the same cleanup", async () => {
    const f = await fixture();
    const make = (title: string) =>
      f.core.commands.createTask({
        title,
        initialPrompt: "",
        repositoryId: f.repositoryId,
        start: true,
      });
    const done = await make("Finish");
    const dropped = await make("Abandon");
    const kept = await f.core.commands.toDone(done.id, {
      force: { confirmed: true },
    });
    const lost = await f.core.commands.toDone(dropped.id, {
      outcome: "dropped",
      force: { confirmed: true },
    });
    if ("requiresConfirmation" in kept || "requiresConfirmation" in lost) {
      throw new Error("unexpected question");
    }
    expect(kept.task).toMatchObject({
      phase: "done",
      stage: "done",
      outcome: "completed",
      cleanup: { mode: "forced" },
    });
    expect(lost.task).toMatchObject({
      phase: "done",
      stage: "done",
      outcome: "dropped",
      cleanup: { mode: "forced" },
    });
    // The same worktree cleanup ran for both.
    for (const result of [kept, lost]) {
      expect(result.task.cleanup?.completedAt).toBeDefined();
      expect(
        (await f.core.commands.getTaskWorkspace(result.task.id))?.worktreePath,
      ).toBeUndefined();
    }
  });

  it("asks the same question for a Drop; the question never moves the task", async () => {
    const f = await fixture();
    const task = await f.core.commands.createTask({
      title: "Maybe",
      initialPrompt: "",
      repositoryId: f.repositoryId,
      start: true,
    });
    const question = await f.core.commands.toDone(task.id, {
      outcome: "dropped",
    });
    expect(question).toMatchObject({ requiresConfirmation: "done" });
    expect(await f.core.commands.getTask(task.id)).toMatchObject({
      phase: "in-progress",
    });
    expect((await f.core.commands.getTask(task.id))?.outcome).toBeUndefined();
  });

  it("a parked idea can be dropped straight from Backlog", async () => {
    const f = await fixture();
    const task = await f.core.commands.createTask({
      title: "Idea",
      initialPrompt: "",
    });
    const result = await f.core.commands.toDone(task.id, {
      outcome: "dropped",
      force: { confirmed: true },
    });
    if ("requiresConfirmation" in result) throw new Error("unexpected");
    expect(result.task).toMatchObject({ phase: "done", outcome: "dropped" });
  });

  it("archiveTask on a task not yet Done lands it Done with the given ending, archived", async () => {
    const f = await fixture();
    const task = await f.core.commands.createTask({
      title: "Tidy",
      initialPrompt: "",
    });
    const result = await f.core.commands.archiveTask(task.id, {
      outcome: "dropped",
      force: { confirmed: true },
    });
    if ("requiresConfirmation" in result) throw new Error("unexpected");
    expect(result.task).toMatchObject({
      phase: "done",
      outcome: "dropped",
      archivedAt: expect.any(String),
    });
  });

  it("a reopened task has no ending; a Review task reopens into Reviewing", async () => {
    const f = await fixture();
    const task = await f.core.commands.createTask({
      title: "Scratch",
      initialPrompt: "",
      start: true,
    });
    await f.core.commands.toDone(task.id, {
      outcome: "dropped",
      force: { confirmed: true },
    });
    const reopened = await f.core.commands.reopenTask(task.id);
    expect(reopened.task).toMatchObject({
      phase: "in-progress",
      stage: "in-progress",
    });
    expect(reopened.task.outcome).toBeUndefined();

    const review = await f.core.commands.createTask({
      title: "Their PR",
      initialPrompt: "",
      start: true,
    });
    await f.store.patchTask(review.id, (current) => ({
      ...current,
      type: "review",
      stage: "reviewing",
    }));
    await f.core.commands.toDone(review.id, { force: { confirmed: true } });
    const back = await f.core.commands.reopenTask(review.id);
    expect(back.task).toMatchObject({ type: "review", stage: "reviewing" });
  });

  it("moveTask refuses a done stage (Done and Drop are toDone's), and a done task only moves back to a working stage", async () => {
    const f = await fixture();
    const task = await f.core.commands.createTask({
      title: "Scratch",
      initialPrompt: "",
      start: true,
    });
    await expect(f.core.commands.moveTask(task.id, "done")).rejects.toThrow(
      /Done or Drop/,
    );
    await f.core.commands.toDone(task.id, { force: { confirmed: true } });
    await expect(
      f.core.commands.moveTask(task.id, "waiting-on-reply"),
    ).rejects.toThrow(/Cannot move a task from "done" to "waiting"/);
    const back = await f.core.commands.moveTask(task.id, "in-progress");
    expect(back).toMatchObject({ phase: "in-progress" });
    expect(back.outcome).toBeUndefined();
  });
});

describe.skipIf(!gitAvailable)(
  "changeTaskType (docs/language.md C8, A15)",
  () => {
    it("a task that has not started can always change type", async () => {
      const f = await fixture();
      const parked = await f.core.commands.createTask({
        title: "Parked chat",
        initialPrompt: "",
      });
      expect(parked.type).toBe("chat");
      const changed = await f.core.commands.changeTaskType(
        parked.id,
        "development",
      );
      if (isRefusal(changed)) throw new Error("unexpected refusal");
      expect(changed).toMatchObject({
        type: "development",
        phase: "backlog",
        stage: "backlog",
      });
      expect(await f.core.commands.getTask(parked.id)).toEqual(changed);
    });

    it("Development → Chat keeps the worktree and maps the stage by phase", async () => {
      const f = await fixture();
      const task = await f.core.commands.createTask({
        title: "Code",
        initialPrompt: "",
        repositoryId: f.repositoryId,
        start: true,
      });
      const worktree = (await f.core.commands.getTaskWorkspace(task.id))
        ?.worktreePath;
      const asChat = await f.core.commands.changeTaskType(task.id, "chat");
      if (isRefusal(asChat)) throw new Error("unexpected refusal");
      expect(asChat).toMatchObject({
        type: "chat",
        phase: "in-progress",
        stage: "in-progress",
        branch: task.branch,
      });
      expect(
        (await f.core.commands.getTaskWorkspace(task.id))?.worktreePath,
      ).toBe(worktree);
    });

    it("a waiting stage lands in the new type's first stage of the same phase unless another is asked for; the stage's record is dropped with the stage", async () => {
      const f = await fixture();
      const task = await f.core.commands.createTask({
        title: "Wait",
        initialPrompt: "",
        repositoryId: f.repositoryId,
        start: true,
      });
      await f.core.commands.moveTask(task.id, "waiting-on-reply", {
        inputs: { permalink: "https://x.slack.com/a" },
      });
      // Chat has a waiting-on-reply stage too: same id, so its record stays.
      const chat = await f.core.commands.changeTaskType(task.id, "chat");
      if (isRefusal(chat)) throw new Error("unexpected refusal");
      expect(chat).toMatchObject({
        stage: "waiting-on-reply",
        stageInputs: { permalink: "https://x.slack.com/a" },
      });
      // Back to Development, asking for Approved: the Slack input goes.
      const dev = await f.core.commands.changeTaskType(task.id, "development", {
        stageId: "approved",
      });
      if (isRefusal(dev)) throw new Error("unexpected refusal");
      expect(dev).toMatchObject({
        type: "development",
        phase: "waiting",
        stage: "approved",
      });
      expect(dev.stageInputs).toBeUndefined();
      await expect(
        f.core.commands.changeTaskType(task.id, "chat", {
          stageId: "approved",
        }),
      ).rejects.toThrow('No stage "approved" in type "chat"');
    });

    it("a Done task stays done with its ending", async () => {
      const f = await fixture();
      const task = await f.core.commands.createTask({
        title: "Done",
        initialPrompt: "",
        repositoryId: f.repositoryId,
        start: true,
      });
      await f.core.commands.toDone(task.id, {
        outcome: "dropped",
        force: { confirmed: true },
      });
      const changed = await f.core.commands.changeTaskType(task.id, "chat");
      if (isRefusal(changed)) throw new Error("unexpected refusal");
      expect(changed).toMatchObject({
        type: "chat",
        phase: "done",
        stage: "done",
        outcome: "dropped",
      });
    });

    it("is refused when a started task lacks what the new type needs (Chat in a checkout → Development), changing nothing", async () => {
      const f = await fixture();
      const task = await f.core.commands.createTask({
        title: "Chat",
        initialPrompt: "",
        repositoryId: f.repositoryId,
        inPlace: true,
        start: true,
      });
      const before = await f.core.commands.getTask(task.id);
      const refused = await f.core.commands.changeTaskType(
        task.id,
        "development",
      );
      expect(refused).toEqual({
        refused: true,
        reason: "Development needs a git branch; this task has none.",
        canContinueAs: true,
      });
      expect(await f.core.commands.getTask(task.id)).toEqual(before);
      // Review needs a PR too.
      const review = await f.core.commands.changeTaskType(task.id, "review");
      expect(review).toMatchObject({
        refused: true,
        reason: "Review needs a pull request; this task has none.",
      });
    });

    it("a started task with a PR can become a Review; the same type is a no-op; an unknown type throws", async () => {
      const f = await fixture();
      const task = await f.core.commands.createTask({
        title: "Code",
        initialPrompt: "",
        repositoryId: f.repositoryId,
        start: true,
      });
      await f.store.patchTask(task.id, (current) => ({
        ...current,
        pr: { number: 9, state: "open" },
      }));
      const review = await f.core.commands.changeTaskType(task.id, "review");
      if (isRefusal(review)) throw new Error("unexpected refusal");
      expect(review).toMatchObject({ type: "review", stage: "reviewing" });
      expect(await f.core.commands.changeTaskType(task.id, "review")).toEqual(
        review,
      );
      await expect(
        f.core.commands.changeTaskType(task.id, "nope"),
      ).rejects.toThrow("Unknown task type: nope");
    });
  },
);

describe.skipIf(!gitAvailable)("continueAsType (docs/language.md C8)", () => {
  async function sessionFile(f: Fixture, name: string): Promise<string> {
    const path = join(f.root, `${name}.jsonl`);
    await writeFile(path, '{"type":"session"}\n');
    return path;
  }

  it("Chat in a checkout → Development: a new parked task on the repository, the source untouched, its conversation forked into the first session", async () => {
    const f = await fixture();
    const chat = await f.core.commands.createTask({
      title: "Explore the idea",
      initialPrompt: "",
      repositoryId: f.repositoryId,
      inPlace: true,
      start: true,
      model: "some-model",
    });
    const sessionPath = await sessionFile(f, "source");
    await f.core.commands.claimSessionLaunch(chat.id);
    // The harness reports the file of the session core assigned.
    const assigned = (await f.core.commands.getTaskWorkspace(chat.id))
      ?.sessionId as string;
    await f.core.commands.recordTaskSession(chat.id, {
      sessionId: assigned,
      sessionPath,
    });
    const sourceBefore = await f.core.commands.getTask(chat.id);

    const next = await f.core.commands.continueAsType(chat.id, "development");

    expect(next).toMatchObject({
      type: "development",
      phase: "backlog",
      stage: "backlog",
      title: "Explore the idea",
      repositoryId: f.repositoryId,
      targetBranch: "main",
      launchedFromTaskId: chat.id,
      continuedFrom: { taskId: chat.id, sessionPath },
      model: "some-model",
      initialPrompt: "",
    });
    expect(next.id).not.toBe(chat.id);
    expect(await f.core.commands.getTask(chat.id)).toEqual(sourceBefore);
    expect(await f.core.commands.getTask(next.id)).toEqual(next);

    // Start it: a worktree of its own, and the first session forks the source's.
    const started = await f.core.commands.moveTask(next.id, "in-progress");
    expect(started.branch).toMatch(/^explore-the-idea-/);
    const launch = await f.core.commands.claimSessionLaunch(next.id);
    expect(launch).toMatchObject({ mode: "fork", forkFrom: sessionPath });
    // Exactly once: the next launch resumes the forked session.
    const again = await f.core.commands.claimSessionLaunch(next.id);
    expect(again?.mode).not.toBe("fork");
    expect((await f.core.commands.getTask(next.id))?.continuedFrom).toEqual({
      taskId: chat.id,
    });
  });

  it("Development → Chat runs in place on the repository's checkout", async () => {
    const f = await fixture();
    const dev = await f.core.commands.createTask({
      title: "Code",
      initialPrompt: "",
      repositoryId: f.repositoryId,
      start: true,
    });
    const next = await f.core.commands.continueAsType(dev.id, "chat");
    expect(next).toMatchObject({
      type: "chat",
      phase: "backlog",
      folderPath: f.checkout,
      launchedFromTaskId: dev.id,
    });
    expect(next.repositoryId).toBeUndefined();
    expect(next.kind).toBe("temp_task");
  });

  it("a task with a PR continues as a Review of that PR (reviewer role, head branch); one without is refused", async () => {
    const f = await fixture();
    const dev = await f.core.commands.createTask({
      title: "Code",
      initialPrompt: "",
      repositoryId: f.repositoryId,
      start: true,
    });
    await expect(
      f.core.commands.continueAsType(dev.id, "review"),
    ).rejects.toThrow("Review needs a pull request");
    await f.store.patchTask(dev.id, (current) => ({
      ...current,
      pr: { number: 9, state: "open", role: "author" },
    }));
    const review = await f.core.commands.continueAsType(dev.id, "review");
    expect(review).toMatchObject({
      type: "review",
      stage: "backlog",
      repositoryId: f.repositoryId,
      branch: dev.branch,
      pr: { number: 9, role: "reviewer" },
    });
    await f.store.patchTask(dev.id, (current) => ({
      ...current,
      pushedBranch: "sergey/pushed",
    }));
    const pushed = await f.core.commands.continueAsType(dev.id, "review");
    expect(pushed.branch).toBe("sergey/pushed");
  });

  it("a scratch chat cannot continue as Development (no repository)", async () => {
    const f = await fixture();
    const scratch = await f.core.commands.createTask({
      title: "Notes",
      initialPrompt: "",
      start: true,
    });
    await expect(
      f.core.commands.continueAsType(scratch.id, "development"),
    ).rejects.toThrow("Development needs a git repository");
  });

  it("without a recorded source session the new task simply starts fresh", async () => {
    const f = await fixture();
    const chat = await f.core.commands.createTask({
      title: "Fresh",
      initialPrompt: "",
      repositoryId: f.repositoryId,
      inPlace: true,
      start: true,
    });
    const next = await f.core.commands.continueAsType(chat.id, "development");
    expect(next.continuedFrom).toBeUndefined();
  });
});

describe.skipIf(!gitAvailable)("listBoard views", () => {
  it("All tasks (default) and a type's view over the same pool of tasks", async () => {
    const f = await fixture();
    const dev = await f.core.commands.createTask({
      title: "Code",
      initialPrompt: "",
      repositoryId: f.repositoryId,
      start: true,
    });
    const chat = await f.core.commands.createTask({
      title: "Talk",
      initialPrompt: "",
      start: true,
    });
    await f.core.commands.moveTask(dev.id, "waiting-on-reply");

    const all = await f.core.commands.listBoard();
    expect(all.map((column) => column.id)).toEqual([
      "backlog",
      "in-progress",
      "waiting",
      "done",
    ]);
    expect(
      all.find((column) => column.id === "waiting")?.groups[0],
    ).toMatchObject({
      stageId: "waiting-on-reply",
      typeLabel: "Dev",
      primaryLabel: "Waiting on reply",
    });
    expect(
      all
        .find((column) => column.id === "in-progress")
        ?.groups.flatMap((group) => group.tasks.map((task) => task.id)),
    ).toEqual([chat.id]);

    const chatView = await f.core.commands.listBoard({
      kind: "type",
      typeId: "chat",
    });
    expect(chatView.map((column) => column.id)).toEqual([
      "backlog",
      "in-progress",
      "waiting-on-reply",
      "done",
    ]);
    expect(
      chatView
        .flatMap((column) => column.groups)
        .flatMap((group) => group.tasks),
    ).toHaveLength(1);
    const devView = await f.core.commands.listBoard({
      kind: "type",
      typeId: "development",
    });
    expect(
      devView.find((column) => column.id === "waiting-on-reply")?.groups[0]
        ?.tasks[0]?.id,
    ).toBe(dev.id);
  });
});

describe.skipIf(!gitAvailable)(
  "moveTask with a phase id (docs/automations.md A7)",
  () => {
    it("a phase id means the type's first stage in that phase: a Review task started with `in-progress` lands in Reviewing", async () => {
      const f = await fixture();
      const parked = await f.core.commands.createTask({
        title: "Their change",
        initialPrompt: "",
      });
      await f.store.patchTask(parked.id, (task) => ({
        ...task,
        type: "review",
        pr: { number: 3, state: "open", role: "reviewer" },
      }));
      const started = await f.core.commands.moveTask(parked.id, "in-progress");
      expect(started).toMatchObject({
        type: "review",
        phase: "in-progress",
        stage: "reviewing",
      });
      const waiting = await f.core.commands.moveTask(parked.id, "waiting");
      expect(waiting).toMatchObject({
        phase: "waiting",
        stage: "waiting-on-author",
      });
      await f.core.commands.moveTask(parked.id, "in-progress");
      const back = await f.core.commands.moveTask(parked.id, "backlog");
      expect(back).toMatchObject({ phase: "backlog", stage: "backlog" });
    });

    it("a real stage id wins when it is also a phase id, and an unknown id or the done phase still refuses", async () => {
      const f = await fixture();
      const manager = f.core.commands as unknown as CoreManager;
      manager.setTaskTypes([
        {
          id: "odd",
          label: "Odd",
          folder: "in-place",
          needs: "nothing",
          builtIn: false,
          stages: [
            { id: "backlog", label: "Backlog", phase: "backlog" },
            { id: "first", label: "First", phase: "in-progress" },
            // A stage whose id is a phase id, sitting in another phase.
            { id: "waiting", label: "Parked", phase: "in-progress" },
            { id: "done", label: "Done", phase: "done" },
          ],
        },
      ]);
      const task = await f.core.commands.createTask({
        title: "Odd one",
        initialPrompt: "",
        type: "odd",
      });
      const moved = await f.core.commands.moveTask(task.id, "waiting");
      expect(moved).toMatchObject({ phase: "in-progress", stage: "waiting" });
      await expect(f.core.commands.moveTask(task.id, "nope")).rejects.toThrow(
        'No stage "nope" in type "odd"',
      );
      await expect(f.core.commands.moveTask(task.id, "done")).rejects.toThrow(
        /Done or Drop/,
      );
    });
  },
);
