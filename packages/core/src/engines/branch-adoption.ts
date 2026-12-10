// Engine: a task follows its worktree's current branch. An agent may run
// `git checkout -b other` inside the task worktree; PR lookup by the
// originally recorded branch would then never find its PR.

import type { Task } from "../contracts/model.js";

export interface BranchAdoptionInput {
  /** Branch currently recorded on the task. */
  taskBranch: string | undefined;
  /** Branch checked out in the task's worktree right now (undefined: detached/unreadable). */
  currentBranch: string | undefined;
  targetBranch: string | undefined;
  defaultBranch: string | undefined;
}

/**
 * The branch the task should adopt, or `undefined` to keep its own. Never
 * adopts the target/default branch: an agent temporarily on main must not
 * hijack the task.
 */
export function branchToAdopt(input: BranchAdoptionInput): string | undefined {
  const current = input.currentBranch?.trim();
  if (!current) return undefined;
  if (current === input.taskBranch) return undefined;
  if (current === input.targetBranch || current === input.defaultBranch) {
    return undefined;
  }
  return current;
}

export interface PushedBranchInput {
  taskBranch: string | undefined;
  /** Origin branches whose remote-tracking tip is the worktree's HEAD. */
  remoteBranchesAtHead: readonly string[];
  targetBranch: string | undefined;
  defaultBranch: string | undefined;
  baseRef: string | undefined;
  /**
   * Origin branches other tasks on the board work on. A HEAD at one of them
   * is that task's work, not this one's: a stacked child that starts with
   * `git reset --hard origin/<parent branch>` sits exactly at its parent's
   * PR head until it pushes its own branch.
   */
  claimedBranches?: ReadonlySet<string>;
}

/**
 * The origin branch an agent pushed the task's HEAD to under another name
 * (`git push origin HEAD:other`), or `undefined`. A HEAD that is still a
 * base's tip (target, default, the ref it branched off) is no work of its
 * own, nor is a HEAD at a branch another task works on, the task's own
 * branch at HEAD wins, and an ambiguous HEAD (several other branches) picks
 * none.
 */
export function pushedBranchToFollow(
  input: PushedBranchInput,
): string | undefined {
  const bases = new Set(
    [input.targetBranch, input.defaultBranch, input.baseRef]
      .filter((ref): ref is string => Boolean(ref))
      .map((ref) => ref.replace(/^origin\//, "")),
  );
  const branches = input.remoteBranchesAtHead;
  if (branches.some((branch) => bases.has(branch))) return undefined;
  if (branches.some((branch) => input.claimedBranches?.has(branch))) {
    return undefined;
  }
  if (input.taskBranch && branches.includes(input.taskBranch)) {
    return undefined;
  }
  return branches.length === 1 ? branches[0] : undefined;
}

/** The branch the task's PR heads from. */
export function pullRequestBranch(
  task: Pick<Task, "branch" | "pushedBranch">,
): string | undefined {
  return task.pushedBranch ?? task.branch;
}
