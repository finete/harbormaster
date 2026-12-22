// refresh() makes a live task follow its worktree's current branch: an agent
// that runs `git checkout -b other` in the worktree gets its PR found under
// `other`. Real temp git repo + worktree, fake PullRequestAccess.

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CommitLogEntry,
  PullRequestAccess,
  PullRequestStatus,
  VersionAccess,
} from "../src/contracts/github.js";
import { createCore } from "../src/index.js";

const execFileAsync = promisify(execFile);

async function git(args: string[], cwd?: string): Promise<string> {
  const result = await execFileAsync("git", args, { cwd });
  return result.stdout.trim();
}

async function commit(cwd: string, message: string): Promise<void> {
  await git(
    [
      "-c",
      "user.name=Harbormaster Test",
      "-c",
      "user.email=harbormaster-test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-q",
      "-m",
      message,
    ],
    cwd,
  );
}

function openPr(number: number): PullRequestStatus {
  return {
    number,
    url: `https://github.com/org/repo/pull/${number}`,
    state: "OPEN",
    isDraft: false,
    reviewRequested: false,
    reviewSubmitted: false,
    checkedAt: new Date().toISOString(),
  };
}

class RecordingPullRequests implements PullRequestAccess {
  heads: string[] = [];
  constructor(public byHead: Record<string, PullRequestStatus> = {}) {}
  async status(_repositoryId: string, head: string) {
    this.heads.push(head);
    return this.byHead[head];
  }
  async ensureOpen(): Promise<PullRequestStatus> {
    throw new Error("not used here");
  }
  async squashMerge(): Promise<PullRequestStatus> {
    throw new Error("not used here");
  }
  async containsCommit(): Promise<boolean> {
    return true;
  }
  async commitLog(): Promise<CommitLogEntry[]> {
    return [];
  }
}

/** The app's GitHub access: one batched lookup per repository per tick. */
class BatchedPullRequests extends RecordingPullRequests {
  batches: string[][] = [];
  async statusMany(_repositoryId: string, heads: readonly string[]) {
    this.batches.push([...heads]);
    return new Map(heads.map((head) => [head, this.byHead[head]]));
  }
}

class NoVersions implements VersionAccess {
  async fetchText(url: string): Promise<string> {
    throw new Error(`no fake document for ${url}`);
  }
}

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function fixture(pullRequests: PullRequestAccess, targetBranch?: string) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "harbormaster-branch-follow-")),
  );
  roots.push(root);
  const stateDir = join(root, "state");
  const codeRoot = join(root, "Code");
  await mkdir(stateDir, { recursive: true });
  await mkdir(codeRoot, { recursive: true });
  const bare = join(root, "upstream.git");
  await git(["init", "-q", "--bare", "-b", "main", bare]);
  const checkout = join(codeRoot, "repo");
  await git(["clone", "-q", bare, checkout]);
  await git(
    [
      "-c",
      "user.name=Harbormaster Test",
      "-c",
      "user.email=harbormaster-test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-q",
      "-m",
      "init",
    ],
    checkout,
  );
  await git(["push", "-q", "origin", "main"], checkout);
  if (targetBranch) await git(["branch", targetBranch, "main"], checkout);
  // Pin codeRoot to the temp dir: without it discovery scans the real ~/Code.
  await writeFile(
    join(stateDir, "config.json"),
    JSON.stringify({ codeRoot, branchPrefix: "" }),
  );
  const core = createCore({
    stateDir,
    pullRequests,
    versions: new NoVersions(),
  });
  const [repo] = await core.commands.listRepositories();
  if (!repo) throw new Error("fixture repo not discovered");
  const task = await core.commands.createTask({
    title: "Observed",
    initialPrompt: "do it",
    repositoryId: repo.id,
    ...(targetBranch ? { targetBranch } : {}),
    start: true,
  });
  const binding = await core.commands.getTaskWorkspace(task.id);
  if (!binding?.worktreePath) throw new Error("no worktree");
  return { core, task, worktree: binding.worktreePath, repo };
}

describe("refresh() follows the worktree's current branch", () => {
  it("adopts a branch the agent checked out and looks the PR up under it", async () => {
    const prs = new RecordingPullRequests();
    const { core, task, worktree } = await fixture(prs);
    await git(["checkout", "-q", "-b", "other"], worktree);

    await core.commands.refresh();

    expect((await core.commands.getTask(task.id))?.branch).toBe("other");
    expect((await core.commands.getTaskWorkspace(task.id))?.branch).toBe(
      "other",
    );
    expect(prs.heads).toEqual(["other"]);
  });

  it("records a CI result without counting it as activity on the task", async () => {
    const prs = new RecordingPullRequests();
    const { core, task } = await fixture(prs);
    const branch = task.branch ?? "";
    prs.byHead[branch] = { ...openPr(42), checks: "pending" };
    await core.commands.refresh();
    const before = await core.commands.getTask(task.id);
    expect(before?.pr?.checks).toBe("pending");

    prs.byHead[branch] = { ...openPr(42), checks: "failure" };
    const board = vi.fn();
    core.events.on("board-changed", board);
    await core.commands.refresh();
    expect(board).toHaveBeenCalled();
    const after = await core.commands.getTask(task.id);
    expect(after?.pr?.checks).toBe("failure");
    expect(after?.updatedAt).toBe(before?.updatedAt);
  });

  it("does not adopt the target branch an agent is temporarily on", async () => {
    const prs = new RecordingPullRequests();
    const { core, task, worktree } = await fixture(prs, "release");
    await git(["checkout", "-q", "release"], worktree);

    await core.commands.refresh();

    expect((await core.commands.getTask(task.id))?.branch).toBe(task.branch);
    expect(prs.heads).toEqual([task.branch]);
  });

  it("finds the PR of the branch the agent pushed HEAD to under another name", async () => {
    const prs = new RecordingPullRequests({ "sergey/feature": openPr(42) });
    const { core, task, worktree } = await fixture(prs);
    await commit(worktree, "work");
    await git(["push", "-q", "origin", "HEAD:sergey/feature"], worktree);

    await core.commands.refresh();

    const found = await core.commands.getTask(task.id);
    expect(found?.pr?.number).toBe(42);
    expect(found?.pushedBranch).toBe("sergey/feature");
    expect(found?.branch).toBe(task.branch);
    prs.heads = [];
    await core.commands.refresh();
    // The pushed branch, then the task's own (a PR from it would win).
    expect(prs.heads).toEqual(["sergey/feature", task.branch]);
  });

  it("follows nothing when git can't place HEAD against the target", async () => {
    const prs = new RecordingPullRequests({ "sergey/feature": openPr(42) });
    const { core, task, worktree } = await fixture(prs, "release");
    await commit(worktree, "work");
    await git(["push", "-q", "origin", "HEAD:sergey/feature"], worktree);

    await core.commands.refresh();

    const found = await core.commands.getTask(task.id);
    expect(found?.pr).toBeUndefined();
    expect(found?.pushedBranch).toBeUndefined();
  });

  it("does not follow a branch whose tip is a commit already on the target", async () => {
    const prs = new RecordingPullRequests({ release: openPr(7) });
    const { core, task, worktree } = await fixture(prs);
    await commit(worktree, "main moves on");
    await git(["push", "-q", "origin", "HEAD:main"], worktree);
    await git(["reset", "-q", "--hard", "HEAD~1"], worktree);
    await git(["push", "-q", "origin", "HEAD:release"], worktree);

    await core.commands.refresh();

    const found = await core.commands.getTask(task.id);
    expect(found?.pr).toBeUndefined();
    expect(found?.pushedBranch).toBeUndefined();
  });

  it("a stacked child at its parent's PR head does not take the parent's PR", async () => {
    const prs = new RecordingPullRequests();
    const { core, task: child, worktree, repo } = await fixture(prs);
    const parent = await core.commands.createTask({
      title: "Parent",
      initialPrompt: "do it",
      repositoryId: repo.id,
      start: true,
    });
    const parentTree = (await core.commands.getTaskWorkspace(parent.id))
      ?.worktreePath as string;
    const parentBranch = parent.branch as string;
    await commit(parentTree, "parent work");
    await git(["push", "-q", "origin", parentBranch], parentTree);
    prs.byHead = { [parentBranch]: openPr(10) };
    // The child starts from the parent's PR branch (pullRequest "none").
    await git(["fetch", "-q", "origin"], worktree);
    await git(["reset", "-q", "--hard", `origin/${parentBranch}`], worktree);

    await core.commands.refresh();

    const found = await core.commands.getTask(child.id);
    expect(found?.pr).toBeUndefined();
    expect(found?.pushedBranch).toBeUndefined();
    expect((await core.commands.getTask(parent.id))?.pr?.number).toBe(10);
  });

  it("moves the link to the task's own PR once its own branch has one", async () => {
    const prs = new RecordingPullRequests({ "sergey/feature": openPr(42) });
    const { core, task, worktree } = await fixture(prs);
    await commit(worktree, "work");
    await git(["push", "-q", "origin", "HEAD:sergey/feature"], worktree);
    await core.commands.refresh();
    expect((await core.commands.getTask(task.id))?.pr?.number).toBe(42);

    await commit(worktree, "own work");
    await git(["push", "-q", "origin", task.branch as string], worktree);
    prs.byHead[task.branch as string] = openPr(43);
    await core.commands.refresh();

    const found = await core.commands.getTask(task.id);
    expect(found?.pr?.number).toBe(43);
    expect(found?.pushedBranch).toBeUndefined();
  });

  it("batched lookups ask for the own branch of a task that follows another, and switch to its PR", async () => {
    const prs = new BatchedPullRequests({ "sergey/feature": openPr(42) });
    const { core, task, worktree } = await fixture(prs);
    await commit(worktree, "work");
    await git(["push", "-q", "origin", "HEAD:sergey/feature"], worktree);
    await core.commands.refresh();
    expect((await core.commands.getTask(task.id))?.pr?.number).toBe(42);

    prs.batches = [];
    prs.byHead[task.branch as string] = openPr(43);
    await core.commands.refresh();

    expect(prs.batches).toEqual([["sergey/feature", task.branch]]);
    const found = await core.commands.getTask(task.id);
    expect(found?.pr?.number).toBe(43);
    expect(found?.pushedBranch).toBeUndefined();
  });

  it("keeps the pushed branch's PR when the task's own branch only has a closed one", async () => {
    const prs = new BatchedPullRequests({ "sergey/feature": openPr(42) });
    const { core, task, worktree } = await fixture(prs);
    await commit(worktree, "work");
    await git(["push", "-q", "origin", "HEAD:sergey/feature"], worktree);
    await core.commands.refresh();
    prs.byHead[task.branch as string] = { ...openPr(5), state: "CLOSED" };

    await core.commands.refresh();

    const found = await core.commands.getTask(task.id);
    expect(found?.pr?.number).toBe(42);
    expect(found?.pushedBranch).toBe("sergey/feature");
  });

  it("drops a followed branch and its PR once another author task works on that branch", async () => {
    const prs = new BatchedPullRequests({ "feature-x": openPr(42) });
    const { core, task: child, worktree, repo } = await fixture(prs);
    await commit(worktree, "work");
    await git(["push", "-q", "origin", "HEAD:feature-x"], worktree);
    await core.commands.refresh();
    expect((await core.commands.getTask(child.id))?.pushedBranch).toBe(
      "feature-x",
    );
    // The branch turns out to be another task's (a stacked child linked to
    // its parent's PR before that was refused looks just like this).
    const owner = await core.commands.createTask({
      title: "Feature X",
      initialPrompt: "do it",
      repositoryId: repo.id,
      start: true,
    });
    const ownerTree = (await core.commands.getTaskWorkspace(owner.id))
      ?.worktreePath as string;
    await git(["checkout", "-q", "-b", "feature-x"], ownerTree);

    await core.commands.refresh();

    const found = await core.commands.getTask(child.id);
    expect(found?.pr).toBeUndefined();
    expect(found?.pushedBranch).toBeUndefined();
    const ownerNow = await core.commands.getTask(owner.id);
    expect(ownerNow?.branch).toBe("feature-x");
    expect(ownerNow?.pr?.number).toBe(42);
  });
});
