// Resource Access: Git worktree lifecycle for task execution. Ported from
// pi-home's src/access/git-worktree-access.ts, reshaped around a single
// atomic verb for task creation (createTaskWorktree) that owns the
// <stateDir>/worktrees/<repo-folder>/<branch-slug> layout instead of taking
// a caller-supplied path, and with explicit dirty-refusal / safe-branch-delete
// semantics called out as separate, testable verbs.

import {
  access as fsAccess,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  type DefaultBaseResolution,
  DirtyWorktreeError,
  type GitWorktreeAccess,
  type RepositoryInfo,
  type WorktreeInfo,
} from "../contracts/workspace.js";
import {
  chooseDefaultBase,
  type DefaultBaseFetch,
  type DefaultBaseRelation,
} from "../utilities/default-base.js";
import { ORPHAN_WORKTREE_ERROR } from "../utilities/git-messages.js";
import {
  LONG_RUN_TIMEOUT_MS,
  run,
  runOutcome,
  tryRun,
} from "../utilities/run.js";

/**
 * Legacy (pre-0.1.2) task worktrees directory: a sibling of the repository
 * checkout (`<parent-of-checkout>/.harbormaster-worktrees/<branch-slug>`).
 * New worktrees never go there; it is only scanned for orphans, and tasks
 * created back then keep their recorded paths.
 */
export const TASK_WORKTREES_DIRNAME = ".harbormaster-worktrees";

/** How long a launch waits for `git fetch origin <default>` before using what it has. */
export const DEFAULT_BASE_FETCH_TIMEOUT_MS = 5_000;

/**
 * Environment that makes a background fetch fail instead of asking: no
 * terminal prompt, no credential-manager UI, no askpass dialog.
 */
const NON_INTERACTIVE_GIT_ENV: Readonly<Record<string, string>> = {
  GIT_TERMINAL_PROMPT: "0",
  GCM_INTERACTIVE: "never",
  GIT_ASKPASS: "true",
  SSH_ASKPASS_REQUIRE: "never",
};

const ORIGIN_REFS = "refs/remotes/origin/";

/** `git`-shelling-out implementation of {@link GitWorktreeAccess}. */
export class LocalGitWorktreeAccess implements GitWorktreeAccess {
  /** Fetches in flight, by primary checkout: launches racing in one repository share one fetch (concurrent fetches fight over the same ref lock). */
  private readonly fetches = new Map<string, Promise<DefaultBaseFetch>>();

  /**
   * @param worktreesRoot Root for task worktrees (`StatePaths.worktreesDir`).
   * @param fetchTimeoutMs Limit for the default-branch fetch (a test shortens it).
   */
  constructor(
    private readonly worktreesRoot: string,
    private readonly fetchTimeoutMs: number = DEFAULT_BASE_FETCH_TIMEOUT_MS,
  ) {}

  private taskWorktreePath(repo: RepositoryInfo, branch: string): string {
    return join(
      this.worktreesRoot,
      slugify(basename(repo.root)),
      slugify(branch),
    );
  }
  async listWorktrees(repo: RepositoryInfo): Promise<WorktreeInfo[]> {
    const raw = await run(
      "git",
      ["worktree", "list", "--porcelain"],
      repo.root,
    );
    return parsePorcelain(raw);
  }

  async resolveDefaultBase(
    repo: RepositoryInfo,
  ): Promise<DefaultBaseResolution> {
    const branch = repo.defaultBranch;
    const fetch = await this.fetchDefaultBranch(repo.root, branch);
    const [localSha, originSha] = await Promise.all([
      this.commitOf(repo.root, `refs/heads/${branch}`),
      this.commitOf(repo.root, `refs/remotes/origin/${branch}`),
    ]);
    const relation =
      fetch === "ok" && localSha && originSha
        ? await this.relation(repo.root, localSha, originSha)
        : undefined;
    const choice = chooseDefaultBase({ fetch, localSha, originSha, relation });
    if (choice.source === "origin" && originSha) {
      return {
        ref: originSha,
        source: "origin",
        commit: originSha,
        reason: choice.reason,
      };
    }
    if (choice.source === "local" && localSha) {
      return {
        ref: branch,
        source: "local",
        commit: localSha,
        reason: choice.reason,
      };
    }
    return { ref: branch, source: "none", reason: choice.reason };
  }

  /**
   * `git fetch origin <branch>`: updates only `refs/remotes/origin/<branch>`
   * (never a local branch, never a working tree), bounded in time, never
   * prompting. Never throws; the outcome says what happened.
   */
  private fetchDefaultBranch(
    root: string,
    branch: string,
  ): Promise<DefaultBaseFetch> {
    const inFlight = this.fetches.get(root);
    if (inFlight) return inFlight;
    const fetch = this.runFetch(root, branch).finally(() => {
      this.fetches.delete(root);
    });
    this.fetches.set(root, fetch);
    return fetch;
  }

  private async runFetch(
    root: string,
    branch: string,
  ): Promise<DefaultBaseFetch> {
    const origin = await tryRun("git", ["remote", "get-url", "origin"], root);
    if (!origin) return "no-origin";
    const outcome = await runOutcome(
      "git",
      [
        // A slow HTTP server that never answers would leave git's remote
        // helper alive after the timeout kills git; let it give up itself.
        "-c",
        "http.lowSpeedLimit=1",
        "-c",
        `http.lowSpeedTime=${Math.max(1, Math.floor(this.fetchTimeoutMs / 1000) - 1)}`,
        "-c",
        "gc.auto=0",
        "-c",
        "maintenance.auto=false",
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-recurse-submodules",
        "origin",
        `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
      ],
      {
        cwd: root,
        timeoutMs: this.fetchTimeoutMs,
        env: NON_INTERACTIVE_GIT_ENV,
      },
    );
    if (outcome.ok) return "ok";
    return outcome.timedOut ? "timed-out" : "failed";
  }

  private async commitOf(
    root: string,
    ref: string,
  ): Promise<string | undefined> {
    const sha = await tryRun(
      "git",
      ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
      root,
    );
    return sha || undefined;
  }

  /** How `local` relates to `origin` (both commit ids); `undefined` when git cannot say. */
  private async relation(
    root: string,
    local: string,
    origin: string,
  ): Promise<DefaultBaseRelation | undefined> {
    if (local === origin) return "equal";
    const behind = await this.isAncestor(root, local, origin);
    if (behind === undefined) return undefined;
    if (behind) return "behind";
    const ahead = await this.isAncestor(root, origin, local);
    if (ahead === undefined) return undefined;
    return ahead ? "ahead" : "diverged";
  }

  /** `git merge-base --is-ancestor`: exit 0 yes, 1 no, anything else (an error) `undefined`. */
  private async isAncestor(
    root: string,
    ancestor: string,
    descendant: string,
  ): Promise<boolean | undefined> {
    const outcome = await runOutcome(
      "git",
      ["merge-base", "--is-ancestor", ancestor, descendant],
      { cwd: root },
    );
    if (outcome.ok) return true;
    return outcome.exitCode === 1 ? false : undefined;
  }

  async createTaskWorktree(
    repo: RepositoryInfo,
    branch: string,
    baseRef: string,
  ): Promise<WorktreeInfo> {
    const path = this.taskWorktreePath(repo, branch);
    await mkdir(dirname(path), { recursive: true });
    const preExisted = await fsAccess(path).then(
      () => true,
      () => false,
    );
    try {
      await run(
        "git",
        ["worktree", "add", "-b", branch, path, baseRef],
        repo.root,
        // Checkout of a large tree plus post-checkout hooks can be slow.
        { timeoutMs: LONG_RUN_TIMEOUT_MS },
      );
    } catch (error) {
      // Leave no orphan from *this* failed attempt (branch collision, dirty
      // baseRef, etc): git may have already created the target directory
      // and/or registered it in its worktree bookkeeping before failing.
      // Never remove a directory this call didn't create "- a path
      // collision with an already-live worktree must surface as-is, not
      // destroy the survivor.
      if (!preExisted) {
        await rm(path, { recursive: true, force: true }).catch(() => {});
      }
      await run("git", ["worktree", "prune"], repo.root).catch(() => {});
      throw error;
    }
    return this.inspect(path);
  }

  async checkoutPullRequest(
    repo: RepositoryInfo,
    branch: string,
    pullRequestNumber: number,
    options: { detached?: boolean } = {},
  ): Promise<{
    worktree: WorktreeInfo;
    createdBranch: boolean;
    detached?: boolean;
  }> {
    // `pull/<n>/head` works for same-repository and fork PRs alike.
    await run(
      "git",
      ["fetch", "--quiet", "origin", `pull/${pullRequestNumber}/head`],
      repo.root,
      { timeoutMs: LONG_RUN_TIMEOUT_MS },
    );
    const head = (
      await run("git", ["rev-parse", "FETCH_HEAD"], repo.root)
    ).trim();
    if (options.detached) {
      // A reviewer reads the PR as GitHub has it now, without taking the
      // branch: git checks a branch out in one worktree only (the author's
      // task may hold it), and a local copy may lag behind the PR.
      const path = await this.reserveReviewPath(repo, branch);
      try {
        await run(
          "git",
          ["worktree", "add", "--detach", path, head],
          repo.root,
          { timeoutMs: LONG_RUN_TIMEOUT_MS },
        );
      } catch (error) {
        // The folder is this call's own reservation: drop it and git's
        // bookkeeping for it, so a retry does not skip to the next suffix.
        await rm(path, { recursive: true, force: true }).catch(() => {});
        await run("git", ["worktree", "prune"], repo.root).catch(() => {});
        throw error;
      }
      return {
        worktree: await this.inspect(path),
        createdBranch: false,
        detached: true,
      };
    }
    if (!(await this.branchExists(repo, branch))) {
      return {
        worktree: await this.createTaskWorktree(repo, branch, head),
        createdBranch: true,
      };
    }
    // The branch already exists locally (e.g. the author's own checkout):
    // check it out as-is, never resetting local commits. Git checks a
    // branch out in one worktree only: name the holder instead of git's
    // bare "already checked out".
    const holder = (await this.listWorktrees(repo)).find(
      (worktree) => worktree.branch === branch,
    );
    if (holder) {
      throw new Error(
        `Branch ${branch} is already checked out at ${holder.path}. Finish or close the task that uses that worktree to continue this PR as its author, or review it instead (role "reviewer": a detached checkout of the PR head that needs no branch).`,
      );
    }
    const path = this.taskWorktreePath(repo, branch);
    await mkdir(dirname(path), { recursive: true });
    await run("git", ["worktree", "add", path, branch], repo.root, {
      timeoutMs: LONG_RUN_TIMEOUT_MS,
    });
    return { worktree: await this.inspect(path), createdBranch: false };
  }

  /**
   * Claim the first free `review-<branch>[-n]` folder by creating it (a
   * non-recursive mkdir fails with EEXIST when it is taken), so two reviews
   * of one PR started at once never share a folder: probing with an exists
   * check let both pick the same one and both `git worktree add` into it.
   * Git accepts an empty existing folder as the worktree path.
   */
  private async reserveReviewPath(
    repo: RepositoryInfo,
    branch: string,
  ): Promise<string> {
    const first = this.taskWorktreePath(repo, `review-${branch}`);
    await mkdir(dirname(first), { recursive: true });
    for (let n = 1; ; n++) {
      const path =
        n === 1 ? first : this.taskWorktreePath(repo, `review-${branch}-${n}`);
      try {
        await mkdir(path);
        return path;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
  }

  async removeWorktree(
    repo: RepositoryInfo,
    path: string,
    force = false,
  ): Promise<void> {
    if (!(await pathExists(path))) {
      // Already gone (removed out-of-band): nothing left but git's
      // bookkeeping, which a prune drops. Counts as removed.
      await this.pruneWorktrees(repo);
      return;
    }
    if (!force && (await this.isWorktreeDirty(path))) {
      throw new DirtyWorktreeError(path);
    }
    // A worktree is registered to the checkout that created it, which for
    // repos with several checkouts (or pi-home-era migrations) need not be
    // this RepositoryInfo's primary root. Resolve the owner from the worktree
    // itself; fall back to the primary when the worktree is too broken to ask.
    let ownerRoot: string;
    try {
      ownerRoot = await this.owningCheckoutRoot(path);
    } catch (error) {
      // A folder whose git metadata is gone ("not a git repository" /
      // "is not a working tree", by git version) is no
      // worktree git can remove: surface that, so a forced cleanup deletes
      // the folder itself (`deleteWorktreeDir`) and prunes.
      if (force && ORPHAN_WORKTREE_ERROR.test(errorText(error))) throw error;
      ownerRoot = repo.root;
    }
    try {
      await run(
        "git",
        ["worktree", "remove", ...(force ? ["--force"] : []), path],
        ownerRoot,
        // Deleting a worktree with big build/dependency dirs can be slow, and
        // killing it midway would leave a half-removed tree.
        { timeoutMs: LONG_RUN_TIMEOUT_MS },
      );
    } catch (error) {
      const stillExists = await fsAccess(path).then(
        () => true,
        () => false,
      );
      if (stillExists) throw error;
      // The worktree directory is already gone (e.g. removed out-of-band);
      // prune git's bookkeeping instead of surfacing a stale error.
      await run("git", ["worktree", "prune"], ownerRoot);
    }
  }

  async pruneWorktrees(repo: RepositoryInfo): Promise<void> {
    const roots = new Set([
      repo.root,
      ...(repo.checkouts ?? []).map((checkout) => checkout.root),
    ]);
    for (const root of roots) {
      await run("git", ["worktree", "prune"], root).catch(() => {});
    }
  }

  async deleteWorktreeDir(path: string): Promise<void> {
    const absolute = resolve(path);
    if (!isAbsolute(path) || absolute.split("/").filter(Boolean).length < 3) {
      throw new Error(`Refusing to delete ${path}: not a task worktree path`);
    }
    // A `.git` *directory* means a full repository, never a task worktree
    // (those carry a `.git` file, or nothing once their metadata is gone).
    const gitDir = await stat(join(absolute, ".git")).catch(() => undefined);
    if (gitDir?.isDirectory()) {
      throw new Error(`Refusing to delete ${path}: it is a git repository`);
    }
    await rm(absolute, { recursive: true, force: true });
  }

  /** The checkout a worktree belongs to: parent of its git common dir. */
  private async owningCheckoutRoot(worktreePath: string): Promise<string> {
    const commonDir = (
      await run(
        "git",
        ["rev-parse", "--path-format=absolute", "--git-common-dir"],
        worktreePath,
      )
    ).trim();
    return dirname(commonDir);
  }

  async branchExists(repo: RepositoryInfo, branch: string): Promise<boolean> {
    const ref = await tryRun(
      "git",
      ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
      repo.root,
    );
    return ref !== undefined;
  }

  /**
   * Polled once per live task on every refresh tick, so it reads the
   * worktree's HEAD file directly instead of spawning `git` (each spawn is
   * an exec the OS may hold for an endpoint-security check). Falls back to
   * `git branch --show-current` for any layout the file read can't vouch for.
   */
  async currentBranch(path: string): Promise<string | undefined> {
    const head = await readHeadFile(path);
    if (head !== undefined) {
      const branch = branchFromHead(head);
      if (branch !== "unknown") return branch;
    }
    const branch = await tryRun("git", ["branch", "--show-current"], path);
    return branch?.trim() || undefined;
  }

  async remoteBranchesAtHead(path: string): Promise<string[]> {
    const refs = await tryRun(
      "git",
      [
        "for-each-ref",
        "--points-at",
        "HEAD",
        "--format=%(refname)",
        ORIGIN_REFS,
      ],
      path,
    );
    return (refs ?? "")
      .split("\n")
      .map((ref) => ref.trim())
      .filter((ref) => ref.startsWith(ORIGIN_REFS))
      .map((ref) => ref.slice(ORIGIN_REFS.length))
      .filter((branch) => branch && branch !== "HEAD");
  }

  headOnRemoteBranch(
    path: string,
    branch: string,
  ): Promise<boolean | undefined> {
    return this.isAncestor(path, "HEAD", `${ORIGIN_REFS}${branch}`);
  }

  async deleteBranch(
    repo: RepositoryInfo,
    branch: string,
    force = false,
  ): Promise<void> {
    if (!(await this.branchExists(repo, branch))) return;
    await run("git", ["branch", force ? "-D" : "-d", branch], repo.root);
  }

  async pushBranch(
    path: string,
    branch: string,
    remoteBranch?: string,
  ): Promise<void> {
    const args =
      remoteBranch && remoteBranch !== branch
        ? ["push", "origin", `HEAD:refs/heads/${remoteBranch}`]
        : ["push", "--set-upstream", "origin", branch];
    await run("git", args, path, { timeoutMs: LONG_RUN_TIMEOUT_MS });
  }

  async listTaskWorktreeDirs(
    legacy: { codeRoot?: string; checkoutRoots?: readonly string[] } = {},
  ): Promise<Array<{ root: string; dirs: string[] }>> {
    const legacyParents = [
      ...(legacy.codeRoot ? [legacy.codeRoot] : []),
      ...(legacy.checkoutRoots ?? []).map((root) => dirname(root)),
    ];
    // Canonical (on-disk) spellings: on a case-insensitive volume a
    // `~/code` code root and a `~/Code/...` binding are the same folder, and
    // the scan compares paths as strings.
    const worktreesRoot = await this.canonicalPath(this.worktreesRoot);
    const current: string[] = [];
    for (const repoDir of await subdirectories(worktreesRoot)) {
      current.push(...(await subdirectories(repoDir)));
    }
    const roots = [{ root: worktreesRoot, dirs: current.sort() }];
    const seen = new Set([worktreesRoot]);
    for (const parent of legacyParents) {
      if (!parent) continue;
      const root = await this.canonicalPath(
        resolve(parent, TASK_WORKTREES_DIRNAME),
      );
      if (seen.has(root)) continue;
      seen.add(root);
      const dirs = await subdirectories(root);
      if (dirs.length > 0) roots.push({ root, dirs: dirs.sort() });
    }
    return roots;
  }

  async canonicalPath(path: string): Promise<string> {
    const absolute = resolve(path);
    return realpath(absolute).catch(() => absolute);
  }

  async diskUsageBytes(path: string): Promise<number | undefined> {
    // `du -sk` walks the whole tree (seconds for a multi-GB checkout), so it
    // only runs from the rare orphan scan, never from the refresh tick.
    const out = await tryRun("du", ["-sk", path], undefined, {
      timeoutMs: LONG_RUN_TIMEOUT_MS,
    });
    const kib = Number.parseInt(out?.split(/\s/)[0] ?? "", 10);
    return Number.isFinite(kib) ? kib * 1024 : undefined;
  }

  private async inspect(path: string): Promise<WorktreeInfo> {
    const branch = await tryRun("git", ["branch", "--show-current"], path);
    const head = await run("git", ["rev-parse", "HEAD"], path);
    return { path, head, detached: !branch, ...(branch ? { branch } : {}) };
  }

  async isWorktreeDirty(
    path: string,
    options?: { timeoutMs?: number },
  ): Promise<boolean> {
    return (await this.uncommittedChangeCount(path, options)) > 0;
  }

  async uncommittedChangeCount(
    path: string,
    options?: { timeoutMs?: number },
  ): Promise<number> {
    const status = await run(
      "git",
      ["status", "--porcelain=v1", "--untracked-files=all"],
      path,
      options?.timeoutMs !== undefined
        ? { timeoutMs: options.timeoutMs }
        : undefined,
    );
    return status.split("\n").filter((line) => line.trim().length > 0).length;
  }
}

async function pathExists(path: string): Promise<boolean> {
  return fsAccess(path).then(
    () => true,
    () => false,
  );
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Absolute paths of the non-dot directories directly under `dir` (`[]` when it is missing). */
async function subdirectories(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => join(dir, entry.name));
}

function slugify(name: string): string {
  const slug = name
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^[-.]+|-+$/g, "");
  return slug || "branch";
}

function parsePorcelain(raw: string): WorktreeInfo[] {
  const worktrees: WorktreeInfo[] = [];
  let current: {
    path?: string;
    head?: string;
    branch?: string;
    detached?: boolean;
  } = {};
  const flush = () => {
    if (current.path) {
      worktrees.push({
        path: current.path,
        head: current.head ?? "",
        detached: current.detached ?? false,
        ...(current.branch ? { branch: current.branch } : {}),
      });
    }
  };
  for (const line of raw.split("\n")) {
    if (line.startsWith("worktree ")) {
      flush();
      current = { path: line.slice("worktree ".length) };
    } else if (line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length);
    } else if (line.startsWith("branch ")) {
      current.branch = line
        .slice("branch ".length)
        .replace(/^refs\/heads\//, "");
    } else if (line === "detached") {
      current.detached = true;
    }
  }
  flush();
  return worktrees;
}

/**
 * The raw contents of a checkout's HEAD file: `<path>/.git/HEAD` for a
 * primary checkout, or `<gitdir>/HEAD` where `<path>/.git` is a linked
 * worktree's `gitdir: <dir>` pointer file. `undefined` when neither exists.
 */
async function readHeadFile(path: string): Promise<string | undefined> {
  const dotGit = join(path, ".git");
  const direct = await readFile(join(dotGit, "HEAD"), "utf8").catch(
    () => undefined,
  );
  if (direct !== undefined) return direct;
  const pointer = await readFile(dotGit, "utf8").catch(() => undefined);
  const gitDir = pointer?.match(/^gitdir:\s*(.+?)\s*$/m)?.[1];
  if (!gitDir) return undefined;
  const resolved = isAbsolute(gitDir) ? gitDir : resolve(path, gitDir);
  return readFile(join(resolved, "HEAD"), "utf8").catch(() => undefined);
}

/**
 * The branch named by a HEAD file's contents: the short name for a symbolic
 * `ref: refs/heads/<branch>`, `undefined` for a detached HEAD (a bare commit
 * id), or `"unknown"` for anything else (e.g. reftable's `.invalid`
 * placeholder), which the caller resolves through `git` instead.
 */
export function branchFromHead(head: string): string | undefined | "unknown" {
  const text = head.trim();
  const symbolic = text.match(/^ref:\s*refs\/heads\/(.+)$/);
  if (symbolic) {
    const branch = symbolic[1] ?? "";
    return branch && branch !== ".invalid" ? branch : "unknown";
  }
  if (/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(text)) return undefined;
  return "unknown";
}
