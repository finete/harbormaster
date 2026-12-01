// Integration tests for the task-launching primitive (see
// /docs/design-decisions.md "Launching tasks from an agent"): CoreManager.launchTask, claimPendingLaunches,
// markLaunchesInterrupted, listChildren, getLaunchSettings, and toDone's new
// activeChildren confirmation + never-git-scratch-bindings rule. Wired to
// real git repository/worktree access against real temp git repos, same
// fixture pattern as tests/start-task.test.ts. GitHub/HTTP access is stubbed
// and never invoked.

import { execFile } from "node:child_process";
import {
  access,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type {
  PullRequestAccess,
  VersionAccess,
} from "../src/contracts/github.js";
import type { Clock, Task } from "../src/contracts/index.js";
import { type Core, createCore, isToDoneConfirmation } from "../src/index.js";
import {
  type CaptureLogger,
  captureLogger,
} from "./fixtures/capture-logger.js";

const execFileAsync = promisify(execFile);

async function git(args: string[], cwd?: string): Promise<string> {
  const result = await execFileAsync("git", args, { cwd });
  return result.stdout.trim();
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
  private ms = Date.parse("2026-01-01T00:00:00.000Z");
  now(): Date {
    // Advance a tick per call so requestedAt timestamps are strictly
    // increasing (FIFO ordering has something real to sort on).
    const current = new Date(this.ms);
    this.ms += 1000;
    return current;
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

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

async function fixture(): Promise<{
  stateDir: string;
  checkout: string;
  repositoryId: string;
  core: Core;
  logger: CaptureLogger;
}> {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "harbormaster-launch-task-")),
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
    JSON.stringify({
      automation: false,
      movers: [],
      codeRoot,
      branchPrefix: "",
    }),
  );
  counter = 0;
  const logger = captureLogger();
  const core = createCore({
    stateDir,
    clock: new FixedClock(),
    ids: sequentialIds,
    pullRequests: noGithub,
    versions: noGithub,
    logger,
  });
  return {
    stateDir,
    checkout,
    repositoryId: "github.com/acme/harbor-repo",
    core,
    logger,
  };
}

/** Rewrites the fixture's config.json with `launch.maxNestingDepth` set. */
async function setMaxNestingDepth(
  f: { stateDir: string },
  maxNestingDepth: number,
): Promise<void> {
  await writeFile(
    join(f.stateDir, "config.json"),
    JSON.stringify({
      automation: false,
      movers: [],
      codeRoot: join(f.stateDir, "..", "Code"),
      branchPrefix: "",
      launch: { maxNestingDepth },
    }),
  );
}

describe.skipIf(!gitAvailable)("launchTask", () => {
  it("standalone: lands in working, queued, with the kickoff contract appended to the prompt", async () => {
    const f = await fixture();
    const task = await f.core.commands.launchTask({
      relation: "standalone",
      title: "Fix the bug",
      prompt: "Fix the flaky test",
      repository: { repositoryId: f.repositoryId },
    });

    expect(task.phase).toBe("in-progress");
    expect(task.kind).toBe("task");
    expect(task.parentTaskId).toBeUndefined();
    expect(task.launchedFromTaskId).toBeUndefined();
    expect(task.launch).toMatchObject({ status: "queued" });
    expect(task.initialPrompt).toContain("Fix the flaky test");
    expect(task.initialPrompt).toContain("`report_status` tool");
    expect(task.branch).toBeDefined();
    const workspace = await f.core.commands.getTaskWorkspace(task.id);
    expect(workspace?.worktreePath).toBeDefined();
  });

  it("standalone: records display-only provenance when launched from a task, without lineage", async () => {
    const f = await fixture();
    const origin = await f.core.commands.launchTask({
      relation: "standalone",
      title: "Origin",
      prompt: "origin work",
      repository: { repositoryId: f.repositoryId },
    });
    const task = await f.core.commands.launchTask({
      relation: "standalone",
      fromTaskId: origin.id,
      title: "Side quest",
      prompt: "unrelated work",
      repository: { repositoryId: f.repositoryId },
    });
    expect(task.launchedFromTaskId).toBe(origin.id);
    expect(task.parentTaskId).toBeUndefined();
    expect(await f.core.commands.listChildren(origin.id)).toEqual([]);
  });

  it("child: requires fromTaskId and sets parentTaskId; rejects an unknown fromTaskId", async () => {
    const f = await fixture();
    await expect(
      f.core.commands.launchTask({
        relation: "child",
        title: "Nope",
        prompt: "nope",
        repository: { repositoryId: f.repositoryId },
      }),
    ).rejects.toThrow(/fromTaskId/);

    await expect(
      f.core.commands.launchTask({
        relation: "child",
        fromTaskId: "missing",
        title: "Nope",
        prompt: "nope",
        repository: { repositoryId: f.repositoryId },
      }),
    ).rejects.toThrow(/Task not found/);

    const parent = await f.core.commands.launchTask({
      relation: "standalone",
      title: "Parent",
      prompt: "parent work",
      repository: { repositoryId: f.repositoryId },
    });
    const child = await f.core.commands.launchTask({
      relation: "child",
      fromTaskId: parent.id,
      title: "Child",
      prompt: "child work",
      repository: { repositoryId: f.repositoryId },
    });
    expect(child.parentTaskId).toBe(parent.id);
    expect(child.initialPrompt).toContain(
      `Launched as a subtask of: Parent (${parent.id})`,
    );
    expect(await f.core.commands.listChildren(parent.id)).toEqual([child]);
  });

  it("rejects a child launched from a task already at the max nesting depth", async () => {
    const f = await fixture();
    await setMaxNestingDepth(f, 2);
    const parent = await f.core.commands.launchTask({
      relation: "standalone",
      title: "Parent",
      prompt: "parent work",
      repository: { repositoryId: f.repositoryId },
    });
    const child = await f.core.commands.launchTask({
      relation: "child",
      fromTaskId: parent.id,
      title: "Child",
      prompt: "child work",
      repository: { repositoryId: f.repositoryId },
    });
    await expect(
      f.core.commands.launchTask({
        relation: "child",
        fromTaskId: child.id,
        title: "Grandchild",
        prompt: "nope",
        repository: { repositoryId: f.repositoryId },
      }),
    ).rejects.toThrow(
      "you're at the max nesting depth (2); do the work yourself or launch a standalone task",
    );

    // A child *can* still launch a standalone task.
    const standalone = await f.core.commands.launchTask({
      relation: "standalone",
      fromTaskId: child.id,
      title: "Side quest",
      prompt: "fine",
      repository: { repositoryId: f.repositoryId },
    });
    expect(standalone.launchedFromTaskId).toBe(child.id);
  });

  it('baseBranch "parent": stacks the child worktree on the parent branch, never for standalone or cross-repository', async () => {
    const f = await fixture();
    const parent = await f.core.commands.launchTask({
      relation: "standalone",
      title: "Parent",
      prompt: "parent work",
      repository: { repositoryId: f.repositoryId },
    });

    await expect(
      f.core.commands.launchTask({
        relation: "standalone",
        title: "Nope",
        prompt: "nope",
        repository: { repositoryId: f.repositoryId },
        baseBranch: "parent",
      }),
    ).rejects.toThrow(/only valid for a child/);

    // Commit something onto the parent's branch *before* launching the
    // child: if the child's worktree really branches off the parent's
    // branch (not the repository's default branch), that file is there
    // from the start.
    const parentWorkspace = await f.core.commands.getTaskWorkspace(parent.id);
    await writeFile(
      join(parentWorkspace!.worktreePath!, "parent-only.txt"),
      "x\n",
    );
    await git(["add", "."], parentWorkspace!.worktreePath);
    await git(
      [
        "-c",
        "user.name=T",
        "-c",
        "user.email=t@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-q",
        "-m",
        "parent-only change",
      ],
      parentWorkspace!.worktreePath,
    );

    const child = await f.core.commands.launchTask({
      relation: "child",
      fromTaskId: parent.id,
      title: "Stacked child",
      prompt: "stacked work",
      repository: { repositoryId: f.repositoryId },
      baseBranch: "parent",
    });
    expect(child.initialPrompt).toMatch(
      new RegExp(`based on "${parent.branch}"`),
    );

    const childWorkspace = await f.core.commands.getTaskWorkspace(child.id);
    expect(
      await exists(join(childWorkspace!.worktreePath!, "parent-only.txt")),
    ).toBe(true);
  });

  it('baseBranch "parent" rejects a cross-repository child or a parent with no branch yet', async () => {
    const f = await fixture();
    const parkedParent = await f.core.commands.createTask({
      title: "Parked parent",
      initialPrompt: "",
      repositoryId: f.repositoryId,
    });
    await expect(
      f.core.commands.launchTask({
        relation: "child",
        fromTaskId: parkedParent.id,
        title: "Child",
        prompt: "child work",
        repository: { repositoryId: f.repositoryId },
        baseBranch: "parent",
      }),
    ).rejects.toThrow(/no branch yet/);
  });

  it("{ none: true }: creates a temp_task with a scratch-directory binding", async () => {
    const f = await fixture();
    const task = await f.core.commands.launchTask({
      relation: "standalone",
      title: "Scratch work",
      prompt: "just think",
      repository: { none: true },
    });
    expect(task.kind).toBe("temp_task");
    expect(task.repositoryId).toBeUndefined();
    expect(task.initialPrompt).not.toMatch(/DRAFT pull request/);
    const workspace = await f.core.commands.getTaskWorkspace(task.id);
    expect(workspace?.scratch).toBe(true);
    expect(workspace?.worktreePath).toContain(join("scratch", task.id));
    expect(await exists(workspace!.worktreePath!)).toBe(true);
  });
});

describe.skipIf(!gitAvailable)(
  "claimPendingLaunches / markLaunchesInterrupted",
  () => {
    it("claims up to `limit` queued launches FIFO by requestedAt, flipping them to started", async () => {
      const f = await fixture();
      const a = await f.core.commands.launchTask({
        relation: "standalone",
        title: "A",
        prompt: "a",
        repository: { repositoryId: f.repositoryId },
      });
      const b = await f.core.commands.launchTask({
        relation: "standalone",
        title: "B",
        prompt: "b",
        repository: { repositoryId: f.repositoryId },
      });
      await f.core.commands.launchTask({
        relation: "standalone",
        title: "C",
        prompt: "c",
        repository: { repositoryId: f.repositoryId },
      });

      const claimed = await f.core.commands.claimPendingLaunches(2);
      expect(claimed.map((t) => t.id)).toEqual([a.id, b.id]);
      for (const task of claimed) {
        expect(task.launch?.status).toBe("started");
        expect(task.launch?.startedAt).toBeDefined();
      }
      const cTask = await f.core.commands.getTask(
        (await f.core.commands.listBoard())
          .flatMap((c) => c.groups.flatMap((g) => g.tasks))
          .find((t) => t.title === "C")!.id,
      );
      expect(cTask?.launch?.status).toBe("queued");
    });

    it("limit <= 0 claims nothing", async () => {
      const f = await fixture();
      await f.core.commands.launchTask({
        relation: "standalone",
        title: "A",
        prompt: "a",
        repository: { repositoryId: f.repositoryId },
      });
      expect(await f.core.commands.claimPendingLaunches(0)).toEqual([]);
      expect(await f.core.commands.claimPendingLaunches(-1)).toEqual([]);
    });

    it("markLaunchesInterrupted flips only started launches, ignoring unknown ids and other statuses", async () => {
      const f = await fixture();
      const started = await f.core.commands.launchTask({
        relation: "standalone",
        title: "Started",
        prompt: "x",
        repository: { repositoryId: f.repositoryId },
      });
      const queued = await f.core.commands.launchTask({
        relation: "standalone",
        title: "Queued",
        prompt: "x",
        repository: { repositoryId: f.repositoryId },
      });
      await f.core.commands.claimPendingLaunches(1);

      await f.core.commands.markLaunchesInterrupted([
        started.id,
        queued.id,
        "unknown-id",
      ]);

      const startedAfter = await f.core.commands.getTask(started.id);
      const queuedAfter = await f.core.commands.getTask(queued.id);
      expect(startedAfter?.launch?.status).toBe("interrupted");
      expect(startedAfter?.launch?.interruptedAt).toBeDefined();
      expect(queuedAfter?.launch?.status).toBe("queued");
    });

    it("logs one [core:launch] line per transition: queued, claimed, interrupted (real changes only)", async () => {
      const f = await fixture();
      const parent = await f.core.commands.launchTask({
        relation: "standalone",
        title: "Parent",
        prompt: "x",
        repository: { repositoryId: f.repositoryId },
      });
      const child = await f.core.commands.launchTask({
        relation: "child",
        fromTaskId: parent.id,
        title: "Child",
        prompt: "y",
        repository: { repositoryId: f.repositoryId },
      });
      expect(f.logger.find("queued task").map((line) => line.fields)).toEqual([
        {
          taskId: parent.id,
          relation: "standalone",
          repository: f.repositoryId,
          outcome: "queued",
        },
        {
          taskId: child.id,
          relation: "child",
          repository: f.repositoryId,
          outcome: "queued",
        },
      ]);

      await f.core.commands.claimPendingLaunches(1);
      expect(f.logger.find("claimed task")).toEqual([
        expect.objectContaining({
          scope: "launch",
          message: `claimed task ${parent.id}`,
          fields: expect.objectContaining({ outcome: "claimed" }),
        }),
      ]);

      await f.core.commands.markLaunchesInterrupted([parent.id, child.id]);
      await f.core.commands.markLaunchesInterrupted([parent.id]);
      expect(
        f.logger.find("interrupted task").map((line) => line.fields.taskId),
      ).toEqual([parent.id]);
    });
  },
);

describe.skipIf(!gitAvailable)("getLaunchSettings", () => {
  it("defaults maxConcurrent to 6 with no defaultModel", async () => {
    const f = await fixture();
    expect(await f.core.commands.getLaunchSettings()).toEqual({
      maxConcurrent: 6,
      maxNestingDepth: 3,
      defaultHarness: "pi",
      bypassPermissions: true,
      customAgents: [],
      captureAgentBrowser: false,
    });
  });

  it("reflects configured launch settings", async () => {
    const f = await fixture();
    await writeFile(
      join(f.stateDir, "config.json"),
      JSON.stringify({
        automation: false,
        movers: [],
        codeRoot: join(f.stateDir, "..", "Code"),
        branchPrefix: "",
        launch: { maxConcurrent: 2, defaultModel: "anthropic/claude" },
        captureAgentBrowser: true,
      }),
    );
    expect(await f.core.commands.getLaunchSettings()).toEqual({
      maxConcurrent: 2,
      maxNestingDepth: 3,
      defaultModel: "anthropic/claude",
      defaultHarness: "pi",
      bypassPermissions: true,
      customAgents: [],
      captureAgentBrowser: true,
    });
  });
});

describe.skipIf(!gitAvailable)(
  "agent choice (R8) and permission bypass (R7)",
  () => {
    async function configure(
      f: Awaited<ReturnType<typeof fixture>>,
      extra: Record<string, unknown>,
    ): Promise<void> {
      await writeFile(
        join(f.stateDir, "config.json"),
        JSON.stringify({
          automation: false,
          movers: [],
          codeRoot: join(f.stateDir, "..", "Code"),
          branchPrefix: "",
          ...extra,
        }),
      );
    }

    it("resolves task > parent > repository > app default > pi, and refuses unknown agents", async () => {
      const f = await fixture();
      await configure(f, {
        launch: { defaultHarness: "claude-code", bypassPermissions: false },
        repositories: {
          [f.repositoryId]: { defaultHarness: "pi", bypassPermissions: true },
        },
        agents: {
          custom: [{ id: "codex", label: "Codex", command: "codex" }],
        },
      });
      const c = f.core.commands;
      expect(await c.getLaunchSettings()).toMatchObject({
        defaultHarness: "claude-code",
        bypassPermissions: false,
        customAgents: [{ id: "codex", label: "Codex", command: "codex" }],
      });
      expect(await c.getLaunchSettings(f.repositoryId)).toMatchObject({
        defaultHarness: "pi",
        bypassPermissions: true,
      });

      // App default for a repository-less task; repo override for a repo task.
      const scratch = await c.createTask({ title: "S", initialPrompt: "" });
      expect(scratch.harness).toBe("claude-code");
      const inRepo = await c.launchTask({
        relation: "standalone",
        title: "R",
        prompt: "r",
        repository: { repositoryId: f.repositoryId },
      });
      expect(inRepo.harness).toBe("pi");
      expect(inRepo.launch?.bypassPermissions).toBe(true);

      // Explicit choice wins; a child inherits its parent's agent.
      const parent = await c.launchTask({
        relation: "standalone",
        title: "P",
        prompt: "p",
        repository: { none: true },
        harness: "codex",
        bypassPermissions: true,
      });
      expect(parent.harness).toBe("codex");
      expect(parent.launch?.bypassPermissions).toBe(true);
      const child = await c.launchTask({
        relation: "child",
        fromTaskId: parent.id,
        title: "C",
        prompt: "c",
        repository: { repositoryId: f.repositoryId },
      });
      expect(child.harness).toBe("codex");
      const other = await c.launchTask({
        relation: "child",
        fromTaskId: parent.id,
        title: "C2",
        prompt: "c",
        repository: { none: true },
        harness: "claude-code",
      });
      expect(other.harness).toBe("claude-code");
      // App-level bypass false applies to a repository-less launch.
      expect(other.launch?.bypassPermissions).toBe(false);

      await expect(
        c.createTask({ title: "X", initialPrompt: "", harness: "nope" }),
      ).rejects.toThrow(/Unknown agent "nope"/);

      // Model catalogs: one per agent, custom agents included.
      const catalogs = await c.listModels();
      expect(catalogs.map((catalog) => catalog.harness)).toEqual([
        "pi",
        "claude-code",
        "codex",
        "cursor",
      ]);
    });

    it("refuses messages to an agent without inbox glue up front (R3)", async () => {
      const f = await fixture();
      await configure(f, {
        agents: { custom: [{ id: "any", label: "Any CLI", command: "x" }] },
      });
      const c = f.core.commands;
      const target = await c.launchTask({
        relation: "standalone",
        title: "Plain CLI",
        prompt: "p",
        repository: { none: true },
        harness: "any",
      });
      await expect(
        c.sendTaskMessage({
          from: { kind: "session", cwd: "/tmp" },
          targetTaskId: target.id,
          text: "hi",
        }),
      ).rejects.toThrow(/Any CLI does not support messaging/);
    });
  },
);

describe.skipIf(!gitAvailable)("toDone: activeChildren confirmation", () => {
  it("asks for confirmation before completing a parent with active children; force.leaveChildren completes it, children untouched", async () => {
    const f = await fixture();
    const parent = await f.core.commands.launchTask({
      relation: "standalone",
      title: "Parent",
      prompt: "parent work",
      repository: { repositoryId: f.repositoryId },
    });
    const child = await f.core.commands.launchTask({
      relation: "child",
      fromTaskId: parent.id,
      title: "Active child",
      prompt: "child work",
      repository: { repositoryId: f.repositoryId },
    });

    const result = await f.core.commands.toDone(parent.id);
    expect(isToDoneConfirmation(result)).toBe(true);
    if (isToDoneConfirmation(result)) {
      expect(result.requiresConfirmation).toBe("activeChildren");
      expect(result.detail).toContain("Active child");
    }
    expect((await f.core.commands.getTask(parent.id))?.phase).toBe(
      "in-progress",
    );

    const forced = await f.core.commands.toDone(parent.id, {
      force: { leaveChildren: true, confirmed: true },
    });
    expect(isToDoneConfirmation(forced)).toBe(false);
    if (!isToDoneConfirmation(forced)) {
      expect(forced.task.phase).toBe("done");
    }
    // The child is never touched.
    const childAfter = await f.core.commands.getTask(child.id);
    expect(childAfter?.phase).toBe("in-progress");
    // The confirmed Done's forced cleanup ran once, timed.
    const [cleanup] = f.logger.find("done.forced-cleanup");
    expect(cleanup).toMatchObject({
      scope: "done",
      message: "done.forced-cleanup ok",
      fields: { taskId: parent.id, outcome: "ok", count: 1 },
    });
    expect(cleanup?.fields.ms).toEqual(expect.any(Number));
  });

  it("a Done child never blocks the parent", async () => {
    const f = await fixture();
    const parent = await f.core.commands.launchTask({
      relation: "standalone",
      title: "Parent",
      prompt: "parent work",
      repository: { repositoryId: f.repositoryId },
    });
    const child = await f.core.commands.launchTask({
      relation: "child",
      fromTaskId: parent.id,
      title: "Child",
      prompt: "child work",
      repository: { repositoryId: f.repositoryId },
    });
    await f.core.commands.toDone(child.id, { force: { confirmed: true } });
    // Only the one "Mark done?" question, never the children one.
    expect(await f.core.commands.toDone(parent.id)).toMatchObject({
      requiresConfirmation: "done",
    });
    const result = await f.core.commands.toDone(parent.id, {
      force: { confirmed: true },
    });
    expect(isToDoneConfirmation(result)).toBe(false);
  });
});

describe.skipIf(!gitAvailable)("task trees: nesting depth", () => {
  type F = Awaited<ReturnType<typeof fixture>>;
  const launch = (f: F, title: string, from?: { id: string }): Promise<Task> =>
    f.core.commands.launchTask({
      relation: from ? "child" : "standalone",
      ...(from ? { fromTaskId: from.id } : {}),
      title,
      prompt: `${title} work`,
      repository: { repositoryId: f.repositoryId },
    });

  it("launches children down to the default max depth (3) and refuses below it; the kickoff names the limit only at the max", async () => {
    const f = await fixture();
    const root = await launch(f, "Root");
    const child = await launch(f, "Child", root);
    const grandchild = await launch(f, "Grandchild", child);
    expect(grandchild.parentTaskId).toBe(child.id);
    expect(root.initialPrompt).not.toContain("nesting depth");
    expect(child.initialPrompt).not.toContain("nesting depth");
    // Launched AT depth 3 == the max: one line saying it cannot launch subtasks.
    expect(grandchild.initialPrompt).toContain(
      "You are at the max nesting depth (3), so you cannot launch subtasks",
    );
    await expect(launch(f, "Great", grandchild)).rejects.toThrow(
      "you're at the max nesting depth (3); do the work yourself or launch a standalone task",
    );
    expect(
      (await f.core.commands.listDescendants(root.id)).map((t) => t.id),
    ).toEqual([child.id, grandchild.id]);
  });

  it("depth 1 allows no children, and its standalone tasks say so in the kickoff", async () => {
    const f = await fixture();
    await setMaxNestingDepth(f, 1);
    const root = await launch(f, "Root");
    expect(root.initialPrompt).toContain(
      "You are at the max nesting depth (1)",
    );
    await expect(launch(f, "Child", root)).rejects.toThrow(/max nesting depth/);
  });

  it("lowering the setting never moves or detaches existing tasks; it only blocks new nesting", async () => {
    const f = await fixture();
    const root = await launch(f, "Root");
    const child = await launch(f, "Child", root);
    const grandchild = await launch(f, "Grandchild", child);
    await setMaxNestingDepth(f, 1);
    const after = await Promise.all(
      [root, child, grandchild].map((t) => f.core.commands.getTask(t.id)),
    );
    expect(after.map((t) => t?.parentTaskId)).toEqual([
      undefined,
      root.id,
      child.id,
    ]);
    await expect(launch(f, "More", grandchild)).rejects.toThrow(/max nesting/);
    await expect(launch(f, "More", root)).rejects.toThrow(/max nesting/);
  });

  it("setTaskParent moves the task with its whole subtree, refusing only too-deep results and cycles", async () => {
    const f = await fixture();
    const a = await launch(f, "A");
    const b = await launch(f, "B", a);
    const c = await launch(f, "C", b);
    const x = await launch(f, "X");
    const y = await launch(f, "Y", x);
    // B (with C below) under X: depth 1 + height 2 = 3 fits.
    const moved = await f.core.commands.setTaskParent(b.id, x.id);
    expect(moved.parentTaskId).toBe(x.id);
    expect((await f.core.commands.getTask(c.id))?.parentTaskId).toBe(b.id);
    expect(
      (await f.core.commands.listDescendants(x.id)).map((t) => t.id).sort(),
    ).toEqual([b.id, c.id, y.id].sort());
    // X (height 3) under A: 1 + 3 = 4 > 3.
    await expect(f.core.commands.setTaskParent(x.id, a.id)).rejects.toThrow(
      /4 levels deep; the max nesting depth is 3/,
    );
    // B under its own descendant, and X under itself.
    await expect(f.core.commands.setTaskParent(b.id, c.id)).rejects.toThrow(
      /own subtask/,
    );
    await expect(f.core.commands.setTaskParent(x.id, c.id)).rejects.toThrow(
      /own subtask/,
    );
    await expect(f.core.commands.setTaskParent(x.id, x.id)).rejects.toThrow(
      /own parent/,
    );
    // Raising the max lets the same move through.
    await setMaxNestingDepth(f, 4);
    expect((await f.core.commands.setTaskParent(x.id, a.id)).parentTaskId).toBe(
      a.id,
    );
  });

  it("Done checks the whole subtree, lists every active descendant, and leaves them untouched", async () => {
    const f = await fixture();
    const root = await launch(f, "Root");
    const child = await launch(f, "Child", root);
    const grandchild = await launch(f, "Grandchild", child);
    const finished = await launch(f, "Finished", child);
    await f.core.commands.toDone(finished.id, { force: { confirmed: true } });

    const asked = await f.core.commands.toDone(root.id);
    expect(isToDoneConfirmation(asked)).toBe(true);
    if (!isToDoneConfirmation(asked)) return;
    expect(asked.requiresConfirmation).toBe("activeChildren");
    expect(asked.activeTasks).toEqual([
      { id: child.id, title: "Child" },
      { id: grandchild.id, title: "Grandchild" },
    ]);
    expect(asked.detail).toContain(
      "2 active tasks below it: Child, Grandchild",
    );

    // A grandchild alone (child Done) still holds the root's question.
    await f.core.commands.toDone(child.id, {
      force: { leaveChildren: true, confirmed: true },
    });
    const again = await f.core.commands.toDone(root.id);
    expect(again).toMatchObject({
      requiresConfirmation: "activeChildren",
      activeTasks: [{ id: grandchild.id, title: "Grandchild" }],
    });

    // leaveChildren answers the question; core touches nobody.
    const next = await f.core.commands.toDone(root.id, {
      force: { leaveChildren: true },
    });
    expect(next).toMatchObject({ requiresConfirmation: "done" });
    const landed = await f.core.commands.toDone(root.id, {
      force: { leaveChildren: true, confirmed: true },
    });
    expect(isToDoneConfirmation(landed)).toBe(false);
    const after = await f.core.commands.getTask(grandchild.id);
    expect(after?.phase).toBe("in-progress");
    expect(after?.parentTaskId).toBe(child.id);
    expect(
      await exists(
        (await f.core.commands.getTaskWorkspace(grandchild.id))!.worktreePath!,
      ),
    ).toBe(true);
  });
});

describe.skipIf(!gitAvailable)(
  "toDone: a scratch binding is never a git target",
  () => {
    it("leaves the scratch directory on disk and just parks the binding", async () => {
      const f = await fixture();
      const task = await f.core.commands.launchTask({
        relation: "standalone",
        title: "Scratch",
        prompt: "think",
        repository: { none: true },
      });
      const workspace = await f.core.commands.getTaskWorkspace(task.id);
      const scratchPath = workspace!.worktreePath!;

      // Still the small "are you sure", with nothing to list.
      expect(await f.core.commands.toDone(task.id)).toEqual({
        requiresConfirmation: "done",
        detail: "Scratch",
        lines: [],
      });
      const result = await f.core.commands.toDone(task.id, {
        force: { confirmed: true },
      });
      expect(isToDoneConfirmation(result)).toBe(false);
      if (!isToDoneConfirmation(result)) {
        expect(result.task.phase).toBe("done");
        expect(result.warning).toBeUndefined();
      }

      // Directory stays on disk; binding is parked (worktreePath cleared) like
      // any other done binding, but no git verb ever ran against it.
      expect(await exists(scratchPath)).toBe(true);
      const parked = await f.core.commands.getTaskWorkspace(task.id);
      expect(parked?.worktreePath).toBeUndefined();
      expect(parked?.scratch).toBe(true);
    });
  },
);
