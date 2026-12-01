// Text shaping for the import tools (docs/import.md "CLI / MCP"). Pure: the
// catalog handlers call the core commands; these only turn the contract
// types into the text an agent or a terminal reads.

import type {
  ImportCandidate,
  ImportCandidateListing,
  ImportItemsResult,
  ImportSkipReason,
  ResumableSession,
  ResumableSessionListing,
  ResumeSessionResult,
  UndoImportResult,
} from "../contracts/import.js";

const SKIP_LABEL: Record<ImportSkipReason, string> = {
  running: "running elsewhere",
  "on-board": "already in Harbormaster",
  "folder-missing": "folder missing",
  "session-missing": "session missing",
  "cannot-fork": "cannot fork",
  "cannot-move": "could not move from herdr",
  error: "error",
};

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** Days since `iso` at `now` ("today", "3d ago"). */
export function formatAge(iso: string, now: string): string {
  const days = Math.floor((Date.parse(now) - Date.parse(iso)) / 86_400_000);
  return Number.isFinite(days) && days > 0 ? `${days}d ago` : "today";
}

function candidateLines(
  candidate: ImportCandidate,
  scannedAt: string,
): string[] {
  const marker = candidate.blocked ? "-" : candidate.preselected ? "x" : " ";
  const pr = candidate.pullRequest;
  const details = [
    candidate.kind,
    candidate.branch,
    pr ? `PR #${pr.number} ${pr.state}` : undefined,
    formatAge(candidate.lastActiveAt, scannedAt),
    candidate.sessions.length > 1
      ? `+${candidate.sessions.length - 1} other sessions`
      : undefined,
    candidate.hidden ? `hidden: ${candidate.hidden}` : undefined,
  ].filter(Boolean);
  const lines = [
    `  [${marker}] ${candidate.id}  ${candidate.title} (from ${candidate.titleSource})`,
    `        ${details.join(" · ")}`,
  ];
  if (candidate.blocked === "on-board") {
    lines.push(
      `        already in Harbormaster (task ${candidate.onBoardTaskId})`,
    );
  } else if (candidate.blocked === "running") {
    const session =
      candidate.sessions.find(
        (s) => s.sessionId === candidate.defaultSessionId,
      ) ?? candidate.sessions[0];
    lines.push(
      `        ${session?.running?.message ?? "running elsewhere"}${session?.canFork ? ` (fork: --fork ${candidate.id})` : ""}${session?.moveHere ? ` (move: --move-here ${candidate.id}; closes herdr pane ${session.moveHere.paneId})` : ""}`,
    );
  }
  return lines;
}

/** `import_list` text: groups by repository, newest first; hidden items only with `includeHidden`. */
export function formatImportListText(
  listing: ImportCandidateListing,
  options: { includeHidden?: boolean } = {},
): string {
  const lines: string[] = [];
  let hidden = 0;
  for (const group of listing.groups) {
    const visible = group.candidates.filter(
      (candidate) => options.includeHidden || !candidate.hidden,
    );
    hidden += group.candidates.length - visible.length;
    if (visible.length === 0) continue;
    lines.push(`${group.label} (${visible.length})`);
    for (const candidate of visible) {
      lines.push(...candidateLines(candidate, listing.scannedAt));
    }
  }
  if (lines.length === 0) lines.push("No importable work found.");
  else lines.push("[x] pre-ticked (--preselected), [-] blocked.");
  if (hidden > 0) lines.push(`${hidden} hidden (--hidden to show).`);
  for (const source of listing.sources) {
    if (source.error) lines.push(`Note: ${source.label}: ${source.error}`);
  }
  return lines.join("\n");
}

/** `import_apply` result text. */
export function formatImportResultText(result: ImportItemsResult): string {
  const lines = [`Imported ${plural(result.imported.length, "task")}.`];
  for (const item of result.imported) {
    lines.push(`  + ${item.candidateId} → task ${item.taskId}`);
  }
  for (const item of result.skipped) {
    lines.push(
      `  - ${item.candidateId}: ${SKIP_LABEL[item.reason]}${item.detail ? ` (${item.detail})` : ""}`,
    );
  }
  const leftOut = Object.entries(result.leftOut)
    .filter(([, count]) => (count ?? 0) > 0)
    .map(
      ([reason, count]) =>
        `${SKIP_LABEL[reason as ImportSkipReason]}: ${count}`,
    );
  if (leftOut.length > 0) lines.push(`Left out: ${leftOut.join(", ")}.`);
  if (result.batchId) {
    lines.push(`Undo with: harbormaster import undo ${result.batchId}`);
  }
  return lines.join("\n");
}

/** `import_undo` result text. */
export function formatUndoImportText(result: UndoImportResult): string {
  const lines = [`Removed ${plural(result.removed.length, "task")}.`];
  for (const task of result.kept) {
    lines.push(
      `  kept ${task.taskId} (opened or changed since): ${task.title}`,
    );
  }
  if (result.removed.length === 0 && result.kept.length === 0) {
    lines.push("Nothing to undo (already undone, or an unknown batch).");
  }
  return lines.join("\n");
}

/** `resume_list` text: one line per conversation, newest first. */
export function formatResumeListText(
  listing: ResumableSessionListing,
  options: { filtered?: boolean } = {},
): string {
  if (listing.sessions.length === 0) {
    return options.filtered
      ? "No conversation matches."
      : "No recent conversations found.";
  }
  const lines: string[] = [];
  for (const row of listing.sessions) {
    lines.push(
      `  ${row.sessionId}  ${row.displayTitle}`,
      `        ${[
        row.harness,
        row.groupLabel,
        row.branch,
        row.folderPath,
        formatAge(row.lastActiveAt, listing.scannedAt),
        row.hidden === "tiny" ? "short" : undefined,
        row.taskType === "development" ? "worktree → Development" : "→ Chat",
      ]
        .filter(Boolean)
        .join(" · ")}`,
    );
    const state = resumeState(row);
    if (state) lines.push(`        ${state}`);
  }
  lines.push(
    "Resume one with: harbormaster resume <sessionId> [--fork | --move-here]",
  );
  for (const source of listing.sources) {
    if (source.error) lines.push(`Note: ${source.label}: ${source.error}`);
  }
  return lines.join("\n");
}

function resumeState(row: ResumableSession): string | undefined {
  if (row.onBoardTaskId) return `already a task (${row.onBoardTaskId})`;
  if (row.moveHere) {
    return `${row.running?.message ?? "open in herdr"} (--move-here closes herdr pane ${row.moveHere.paneId})`;
  }
  if (row.running) {
    return `${row.running.message}${row.canFork ? " (--fork)" : ""}`;
  }
  return undefined;
}

/** `resume_session` result text. */
export function formatResumeResultText(result: ResumeSessionResult): string {
  if (result.status === "created") {
    return `Created task ${result.taskId} bound to that conversation. Open the task in Harbormaster to continue.`;
  }
  if (result.status === "existing") {
    return `That conversation is already task ${result.taskId}. Open the task in Harbormaster to continue.`;
  }
  return `Not resumed: ${SKIP_LABEL[result.reason]}${result.detail ? ` (${result.detail})` : ""}.`;
}
