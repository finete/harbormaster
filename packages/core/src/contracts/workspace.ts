// Workspace contracts — the git repository/worktree Resource Access
// boundary (core phase 2b). Ported and reshaped from pi-home's
// src/access/git-repository-access.ts + git-worktree-access.ts: normalized
// remote identity ("github.com/org/repo") carries over unchanged, but the
// shape is explicit-codeRoot / cwd-driven verbs instead of pi-home's
// preference-map discovery, and task worktrees are scoped under a fixed
// <stateDir>/worktrees/<repo-folder>/ directory instead of pi-home's
// free-form worktree roots. Managers and Engines only ever see these
// interfaces; concrete git-shelling-out implementations live in access/.

/**
 * One known checkout of a {@link RepositoryInfo}'s identity (there may be
 * several under a code root, e.g. `widgets`, `widgets2`, `widgets3` all cloning
 * the same remote).
 */
export interface RepositoryCheckout {
  /** Absolute, realpath-resolved path to this checkout. */
  root: string;
  /** Whether this is the repository's primary checkout (`=== RepositoryInfo.root`). */
  isPrimary: boolean;
}

/**
 * One discoverable Git *repository identity* under a code root — several
 * directory checkouts of the same remote (or, for remoteless repos, the
 * same git-common-dir) are grouped into a single entry here, ported from
 * pi-home's `src/access/git-repository-access.ts` grouping. `root` always
 * points at the primary checkout (see {@link RepositoryCheckout}); task
 * worktrees are only ever provisioned from it.
 */
export interface RepositoryInfo {
  /**
   * Normalized remote identity, e.g. `"github.com/org/repo"` (ssh and https
   * remote URLs both normalize to this form, case-folded, `.git` stripped).
   * Falls back to the realpath of the checkout's git-common-dir when no
   * checkout in the group has an `origin` remote.
   */
  id: string;
  /** Absolute, realpath-resolved path to the repository's primary checkout. */
  root: string;
  /** Best-effort default branch (origin/HEAD, else main/master, else current branch), read from the primary checkout. */
  defaultBranch: string;
  /** Raw `origin` remote URL, if any checkout in the group has one configured. */
  remoteUrl?: string;
  /** Every known checkout of this repository identity, including the primary, sorted by path. */
  checkouts: RepositoryCheckout[];
}

/** One Git worktree attached to a repository. */
export interface WorktreeInfo {
  path: string;
  /** Checked-out branch name, absent when the worktree is in detached-HEAD state. */
  branch?: string;
  head: string;
  detached: boolean;
}

/**
 * Resource Access: repository discovery and identity. All git process
 * invocations for repository-level operations stay behind this interface
 * (and {@link GitWorktreeAccess}) — Managers and Engines never shell out to
 * git directly.
 */
export interface GitRepositoryAccess {
  /**
   * Find every Git checkout directly under `codeRoot` (one level deep,
   * dotfiles skipped), group them by repository identity (normalized remote,
   * falling back to git-common-dir for remoteless repos), and return one
   * {@link RepositoryInfo} per identity. `preferredCheckouts` (keyed by
   * repository id, from `GlobalConfig.repositories[id].preferredCheckout`)
   * honors an explicit primary-checkout choice when the path is valid (a
   * known, non-linked-worktree checkout of that identity); otherwise the
   * primary is the alphabetically-first non-linked-worktree checkout.
   */
  discoverRepositories(
    codeRoot: string,
    preferredCheckouts?: Record<string, string>,
  ): Promise<RepositoryInfo[]>;
  /** Resolve the repository whose checkout contains `cwd`. */
  resolveRepository(cwd: string): Promise<RepositoryInfo>;
  /**
   * Clone `cloneUrl` into `<codeRoot>/<repo-name>` (the last path segment of
   * the URL, `.git` stripped) for `launchTask`'s `{ cloneUrl }` repository
   * variant, then resolve and return its {@link RepositoryInfo}. Reused
   * when that directory already exists and is a git checkout whose `origin`
   * remote normalizes to the same identity as `cloneUrl`; rejects if it
   * exists with a different origin (or isn't a git checkout at all).
   */
  cloneRepository(codeRoot: string, cloneUrl: string): Promise<RepositoryInfo>;
  /**
   * Local branches, then remote-tracking branches (`origin/x`, symbolic
   * `origin/HEAD` skipped), of the repository's primary checkout.
   */
  listBranches(repo: RepositoryInfo): Promise<string[]>;
  /**
   * What `path` is to git (import, docs/import.md F9): a linked worktree
   * (`--git-dir` ≠ `--git-common-dir`) with its main checkout (the common
   * dir's parent) and repository identity, a repository's main checkout, or
   * not a git folder (a subfolder of a repository counts as a plain
   * folder). `branch` is the checked-out branch, absent when detached.
   * Never throws. Optional: without it everything imports as a folder task.
   */
  inspectFolder?(path: string): Promise<GitFolderInspection>;
}

/** `GitRepositoryAccess.inspectFolder`. */
export interface GitFolderInspection {
  kind: "worktree" | "checkout" | "folder";
  /** Normalized remote identity (else the git common dir), for `worktree` / `checkout`. */
  repositoryId?: string;
  /** The repository's main checkout (where `addLocation` registers it). */
  mainCheckout?: string;
  branch?: string;
}

/** Where a new task branch starts when its base is the default branch (see `GitWorktreeAccess.resolveDefaultBase`). */
export interface DefaultBaseResolution {
  /** What to pass as `createTaskWorktree`'s `baseRef`: a commit id when origin won (so the new branch tracks nothing), else the local branch name. */
  ref: string;
  source: "origin" | "local" | "none";
  /** The commit `ref` names, when known. */
  commit?: string;
  /** Short log-ready explanation (`local-behind-origin; fetch ok`, `fetch timed out; using local`, ...). */
  reason: string;
}

/**
 * Resource Access: worktree lifecycle for task execution. Task worktrees
 * live under `<stateDir>/worktrees/<repo-folder>/<branch-slug>`: one
 * app-owned root independent of where checkouts live (the code root, or a
 * folder added with "Open folder…"), so they are easy to find and
 * garbage-collect. Worktrees made before 0.1.2 sit in
 * `<parent-of-checkout>/.harbormaster-worktrees/`; their tasks keep the
 * recorded paths.
 */
export interface GitWorktreeAccess {
  listWorktrees(repo: RepositoryInfo): Promise<WorktreeInfo[]>;
  /**
   * The ref a task worktree should branch from when its base is the
   * repository's default branch (no explicit `baseRef`). Fetches
   * `<default>` from `origin` first (short timeout, never prompts), then
   * picks the newer of local `<default>` and `origin/<default>`: origin when
   * local is strictly behind it, else local, so unpushed commits are never
   * skipped. Never throws because of the network, and never moves the user's
   * local `<default>` branch or touches a working tree (only remote-tracking
   * refs are updated). Pass `ref` to {@link createTaskWorktree}.
   */
  resolveDefaultBase(repo: RepositoryInfo): Promise<DefaultBaseResolution>;
  /**
   * Create a branched worktree for task execution under the worktrees root
   * (`<root>/<repo-folder>/<branch-slug>`), branching `branch` off `baseRef`.
   */
  createTaskWorktree(
    repo: RepositoryInfo,
    branch: string,
    baseRef: string,
  ): Promise<WorktreeInfo>;
  /**
   * A worktree for an existing pull request's head (reviewer tasks, or
   * continuing an open PR): fetches `pull/<n>/head` from origin and checks
   * `branch` out under the task worktrees root — creating it at the PR
   * head when it does not exist locally, else checking the local branch
   * out as-is (`createdBranch: false`, so a rollback must not delete it).
   * Optional: without it PR-bound tasks cannot be started.
   */
  checkoutPullRequest?(
    repo: RepositoryInfo,
    branch: string,
    pullRequestNumber: number,
    /**
     * `detached`: a reviewer's checkout, the PR's fetched head on a
     * detached HEAD in its own worktree (never the branch itself, which an
     * author's worktree may hold and a stale local copy may lag behind).
     */
    options?: { detached?: boolean },
  ): Promise<{
    worktree: WorktreeInfo;
    createdBranch: boolean;
    detached?: boolean;
  }>;
  /**
   * Remove a worktree. Refuses when the worktree has uncommitted changes
   * (staged, unstaged, or untracked) unless `force` is true. A folder that
   * is already gone counts as removed (git's bookkeeping is pruned). With
   * `force`, a folder whose git metadata is missing rejects with git's "not
   * a git repository" error (the caller decides to `deleteWorktreeDir`).
   */
  removeWorktree(
    repo: RepositoryInfo,
    path: string,
    force?: boolean,
  ): Promise<void>;
  /**
   * Whether the worktree at `path` has uncommitted changes (staged,
   * unstaged, or untracked). `timeoutMs` kills a `git status` that runs
   * longer (it rejects); the default is the generic run limit.
   */
  isWorktreeDirty(
    path: string,
    options?: { timeoutMs?: number },
  ): Promise<boolean>;
  /** How many uncommitted changes (staged, unstaged, untracked paths) the worktree at `path` has. */
  uncommittedChangeCount(path: string): Promise<number>;
  /** `git worktree prune` in every checkout of the repository: drops metadata whose folder is gone. */
  pruneWorktrees(repo: RepositoryInfo): Promise<void>;
  /**
   * Delete a task worktree folder git no longer knows (its metadata is
   * gone). Refuses a full repository (a `.git` directory) and shallow paths.
   */
  deleteWorktreeDir(path: string): Promise<void>;
  branchExists(repo: RepositoryInfo, branch: string): Promise<boolean>;
  /**
   * Branch currently checked out in the worktree at `path`; `undefined` when
   * detached, the path is missing, or it is not a git directory. Never throws.
   */
  currentBranch(path: string): Promise<string | undefined>;
  /**
   * Origin branches whose remote-tracking ref points at the HEAD of the
   * worktree at `path` (where a `git push origin HEAD:<name>` went); `[]`
   * when none or unreadable. Never throws.
   */
  remoteBranchesAtHead(path: string): Promise<string[]>;
  /**
   * Whether the HEAD of the worktree at `path` is already contained in
   * `origin/<branch>`; `undefined` when git can't tell (e.g. no such ref).
   * Never throws.
   */
  headOnRemoteBranch(
    path: string,
    branch: string,
  ): Promise<boolean | undefined>;
  /**
   * Delete a branch. Uses a safe, non-force delete (refusing branches not
   * merged into HEAD) unless `force` is true. No-op if the branch is already
   * gone.
   */
  deleteBranch(
    repo: RepositoryInfo,
    branch: string,
    force?: boolean,
  ): Promise<void>;
  /**
   * Push `branch` from the worktree at `path` to `origin`, setting upstream
   * tracking; with `remoteBranch`, push the worktree's HEAD to that origin
   * branch instead. The only git-write verb the GitHub lifecycle commands
   * need; kept here (not in GithubPrAccess) because all git I/O stays in git
   * access per the accessor-separation rule.
   */
  pushBranch(
    path: string,
    branch: string,
    remoteBranch?: string,
  ): Promise<void>;
  /**
   * Every task-worktree directory, grouped by root: first the worktrees
   * root itself (always present, `dirs` = `<root>/<repo>/<branch>`), then
   * each legacy `.harbormaster-worktrees/` that has any (`dirs` = its direct
   * children): inside `legacy.codeRoot` and next to each of
   * `legacy.checkoutRoots`. Canonical paths (see `canonicalPath`); files and
   * dotfiles skipped.
   * Feeds the orphan-worktree scan; never throws.
   */
  listTaskWorktreeDirs(legacy?: {
    codeRoot?: string;
    checkoutRoots?: readonly string[];
  }): Promise<Array<{ root: string; dirs: string[] }>>;
  /**
   * `path`'s on-disk spelling (realpath: symlinks and letter case resolved,
   * so `~/code/x` and `~/Code/x` on a case-insensitive volume agree);
   * just resolved when it does not exist. Never throws.
   */
  canonicalPath(path: string): Promise<string>;
  /** Apparent on-disk size of `path` in bytes (`du`); `undefined` when it can't be measured. Never throws. */
  diskUsageBytes(path: string): Promise<number | undefined>;
}

// Ambient augmentation (not a textual edit of contracts/model.ts, which is
// owned by concurrent work on this branch): GlobalConfig gains the two
// workspace-discovery fields this phase needs. `codeRoot` is the absolute
// "repositories folder": scanned for checkouts and where clone-by-URL puts
// new clones (default `~/Code`; never holds task worktrees any more);
// `branchPrefix` optionally namespaces every branch Harbormaster creates
// (default `""`, meaning no prefix). json-config-access.ts validates and
// defaults both on load.

/** `removeWorktree` refused (without force) because the worktree has uncommitted changes. */
export class DirtyWorktreeError extends Error {
  constructor(path: string) {
    super(
      `Refusing to remove dirty worktree: ${path} (pass force to override)`,
    );
    this.name = "DirtyWorktreeError";
  }
}
