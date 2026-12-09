// Engine: pure done/backlog cleanup rules. Ported and trimmed from
// pi-home's src/engines/task-policy.ts (`shouldArchive`) and
// src/engines/completion-cleanup.ts: pi-home's durable cleanup-job/claim-
// token machinery is background-worker infrastructure Harbormaster does not
// have yet (cleanup runs synchronously inside toDone/refresh in the
// manager), so only the decision rules survive here. The manager owns the
// actual worktree-removal/branch-delete I/O sequencing (accessor separation:
// Engines are pure, Managers orchestrate).

import type { OrphanWorktree } from "../contracts/commands.js";
import type {
  Task,
  TaskCleanup,
  TaskPullRequest,
  WorkspaceBinding,
} from "../contracts/model.js";
import { ORPHAN_WORKTREE_ERROR } from "../utilities/git-messages.js";

/** Done tasks older than this many days (default) are flagged archived. */
export const DEFAULT_ARCHIVE_RETENTION_DAYS = 7;

/** Whether a done task has sat long enough to flag `archivedAt` (the refresh sweep; the board hides archived tasks). */
export function shouldArchive(
  task: Task,
  now: Date,
  retentionDays = DEFAULT_ARCHIVE_RETENTION_DAYS,
): boolean {
  if (task.phase !== "done" || task.archivedAt || !task.completedAt) {
    return false;
  }
  return (
    now.getTime() - new Date(task.completedAt).getTime() >=
    retentionDays * 86_400_000
  );
}

/**
 * Whether the done path deletes the branch without asking: only for a
 * merged PR (always with `-D`: squash merges look unmerged to `git branch
 * -d`). An unmerged branch is deleted only after the user confirmed it.
 */
export function shouldDeleteBranch(pr: TaskPullRequest | undefined): boolean {
  return pr?.state === "merged";
}

/**
 * Whether `candidate` is a PR-review checkout an agent made next to a task's
 * worktree: a detached worktree in the same directory named
 * `<task-worktree-dir>-pr<N>` or `<task-worktree-dir>-prlocal`. These carry
 * no binding of their own, so the task's Done cleanup reaps them alongside
 * its worktree (they are throwaway: recreated from the PR in seconds).
 */
export function isReviewCheckoutOf(
  taskWorktreePath: string,
  candidate: { path: string; detached: boolean },
): boolean {
  if (!candidate.detached) return false;
  const split = (path: string) => {
    const trimmed = path.replace(/\/+$/, "");
    const at = trimmed.lastIndexOf("/");
    return { dir: trimmed.slice(0, at), name: trimmed.slice(at + 1) };
  };
  const task = split(taskWorktreePath);
  const other = split(candidate.path);
  if (!task.name || other.dir !== task.dir) return false;
  if (!other.name.startsWith(`${task.name}-pr`)) return false;
  return /^(\d+|local)$/.test(other.name.slice(task.name.length + 3));
}

/** When the orphan count or their total size crosses either, the app warns once per scan. */
export const ORPHAN_WARN_COUNT = 10;
export const ORPHAN_WARN_BYTES = 20 * 1024 ** 3;

/** The directories under the worktrees root no binding (live or parked) points at. */
export function findOrphanDirs(
  dirs: readonly string[],
  boundPaths: readonly string[],
): string[] {
  const normalize = (value: string) => value.replace(/\/+$/, "");
  const bound = new Set(boundPaths.map(normalize));
  return dirs.filter((dir) => !bound.has(normalize(dir)));
}

/** The one-line warning for an orphan scan, or `undefined` while it stays under both thresholds. */
export function orphanWorktreeWarning(
  root: string,
  orphans: readonly OrphanWorktree[],
  limits: { count: number; bytes: number } = {
    count: ORPHAN_WARN_COUNT,
    bytes: ORPHAN_WARN_BYTES,
  },
): string | undefined {
  const total = orphans.reduce((sum, item) => sum + (item.sizeBytes ?? 0), 0);
  if (orphans.length < limits.count && total < limits.bytes) return undefined;
  const gb = (total / 1024 ** 3).toFixed(1);
  return `${orphans.length} worktree${orphans.length === 1 ? "" : "s"} (${gb} GB) in ${root} belong to no task`;
}

/**
 * External ownership (docs/import.md I9): the ONE guard every
 * worktree-removal and branch-deletion path in the manager asks (Done's
 * forced cleanup and its retries, the refresh sweep, rule landing, task
 * delete, review-checkout reaping). A worktree Harbormaster did not create
 * (`external`, an imported linked worktree) is never removed by anything but
 * the explicit `removeExternalWorktree`, and its branch is never deleted.
 */
export function mayRemoveWorktree(
  binding: Pick<WorkspaceBinding, "external"> | undefined,
): boolean {
  return binding?.external !== true;
}

/** See {@link mayRemoveWorktree}: an External worktree's branch is never Harbormaster's to delete. */
export function mayDeleteBranch(
  binding: Pick<WorkspaceBinding, "external"> | undefined,
): boolean {
  return binding?.external !== true;
}

/** What the single "Mark done?" dialog says, gathered by the manager up front. */
export interface DoneConfirmationFacts {
  /** The task's worktree, when it has one on record. */
  worktreePath?: string;
  /** Uncommitted (staged, unstaged, untracked) changes in it. */
  uncommittedChanges?: number;
  /** The local branch that is not merged (and will be deleted). */
  unmergedBranch?: string;
  /** The worktree is open in a live pane the app will close. */
  closesPane?: boolean;
  /** An imported External worktree (decision I9): it is kept, never removed. */
  external?: boolean;
}

/**
 * The body lines of the single "Mark done?" confirmation: what confirming
 * will do, only the lines that are true. Empty for a task without a
 * worktree (the dialog then just asks "Mark done?").
 */
export function doneConfirmationLines(facts: DoneConfirmationFacts): string[] {
  const lines: string[] = [];
  if (facts.external && facts.worktreePath) {
    // Never "will be removed", "changes discarded" or "branch deleted".
    lines.push(
      `The worktree ${facts.worktreePath} isn't Harbormaster's and will be kept.`,
    );
    if (facts.closesPane) lines.push("Its terminal pane will be closed.");
    return lines;
  }
  if (facts.worktreePath) {
    lines.push(`The worktree ${facts.worktreePath} will be removed.`);
  }
  const changes = facts.uncommittedChanges ?? 0;
  if (facts.worktreePath && changes > 0) {
    lines.push(
      `${changes} uncommitted change${changes === 1 ? "" : "s"} will be discarded.`,
    );
  }
  if (facts.unmergedBranch) {
    lines.push(
      `Branch ${facts.unmergedBranch} is not merged; the local branch will be deleted.`,
    );
  }
  if (facts.worktreePath && facts.closesPane) {
    lines.push("Its terminal pane will be closed.");
  }
  return lines;
}

/** What confirming a Done or Remove worktree question loses for good, as its lines say it. */
export interface ConfirmationLosses {
  discardsChanges?: true;
  deletesUnmergedBranch?: true;
}

/** The losses `doneConfirmationLines` names for the same facts. */
export function doneConfirmationLosses(
  facts: DoneConfirmationFacts,
): ConfirmationLosses {
  if (facts.external) return {};
  return {
    ...(facts.worktreePath && (facts.uncommittedChanges ?? 0) > 0
      ? { discardsChanges: true }
      : {}),
    ...(facts.unmergedBranch ? { deletesUnmergedBranch: true } : {}),
  };
}

/** Forced-cleanup retry delays after the 1st, 2nd, 3rd attempt; hourly after that. */
export const CLEANUP_BACKOFF_MS: readonly number[] = [
  60_000,
  5 * 60_000,
  30 * 60_000,
];
const CLEANUP_BACKOFF_MAX_MS = 60 * 60_000;

/** After this many failed attempts a forced cleanup shows up in the inbox. */
export const CLEANUP_INBOX_AFTER_ATTEMPTS = 3;

/** When the next forced retry is due after `attempts` failed attempts (ISO). */
export function nextCleanupAttemptAt(attempts: number, now: Date): string {
  const delay =
    CLEANUP_BACKOFF_MS[Math.max(0, attempts - 1)] ?? CLEANUP_BACKOFF_MAX_MS;
  return new Date(now.getTime() + delay).toISOString();
}

/** Whether the refresh sweep should run a forced cleanup attempt now. */
export function isForcedCleanupDue(cleanup: TaskCleanup, now: Date): boolean {
  if (cleanup.mode !== "forced" || cleanup.completedAt) return false;
  return (
    !cleanup.nextAttemptAt || Date.parse(cleanup.nextAttemptAt) <= now.getTime()
  );
}

/** Whether a forced cleanup failed often enough to ask the user (one inbox item per task). */
export function cleanupNeedsAttention(
  task: Pick<Task, "phase" | "cleanup">,
): boolean {
  const cleanup = task.cleanup;
  return (
    task.phase === "done" &&
    cleanup?.mode === "forced" &&
    !cleanup.completedAt &&
    Boolean(cleanup.lastError) &&
    cleanup.attempts >= CLEANUP_INBOX_AFTER_ATTEMPTS
  );
}

/**
 * How a forced `removeWorktree` failure is handled: `missing` (the folder
 * is already gone, ENOENT: counts as cleaned, git's bookkeeping is pruned),
 * `orphan` (the folder's git metadata is gone: git 2.39 says "not a git
 * repository", git 2.43+ "is not a working tree"; the folder is deleted and
 * pruned), anything else is a real failure.
 */
export function classifyWorktreeRemovalError(
  error: unknown,
): "missing" | "orphan" | "other" {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? (error as { code?: unknown }).code
      : undefined;
  const message = error instanceof Error ? error.message : String(error);
  if (code === "ENOENT" || /\bENOENT\b/.test(message)) return "missing";
  if (ORPHAN_WORKTREE_ERROR.test(message)) return "orphan";
  return "other";
}

/** The lines of `removeExternalWorktree`'s question (decision I15): the folder goes, the branch stays. */
export function removeExternalConfirmationLines(facts: {
  worktreePath: string;
  uncommittedChanges?: number;
  branch?: string;
  closesPane?: boolean;
}): string[] {
  const lines = [`The worktree ${facts.worktreePath} will be removed.`];
  const changes = facts.uncommittedChanges ?? 0;
  if (changes > 0) {
    lines.push(
      `${changes} uncommitted change${changes === 1 ? "" : "s"} will be discarded.`,
    );
  }
  if (facts.branch) lines.push(`The branch ${facts.branch} is kept.`);
  if (facts.closesPane) lines.push("Its terminal pane will be closed.");
  return lines;
}

/** The losses `removeExternalConfirmationLines` names: the branch is always kept. */
export function removeExternalConfirmationLosses(facts: {
  uncommittedChanges?: number;
}): ConfirmationLosses {
  return (facts.uncommittedChanges ?? 0) > 0 ? { discardsChanges: true } : {};
}
