// Pure logic behind the Resume… picker (docs/import.md R4): the search filter
// and each row's state. Free of React and the DOM (tests/resume-list.test.ts).

import type { ResumableSession } from "../../../preload/api";

/** How a row behaves: `running` rows are disabled (Fork instead / Move here may apply), `on-board` rows open their task. */
export type ResumeRowState = "free" | "running" | "on-board";

export function resumeRowState(session: ResumableSession): ResumeRowState {
  if (session.onBoardTaskId) return "on-board";
  if (session.running) return "running";
  return "free";
}

/** A tiny conversation is listed but muted. */
export function isMuted(session: ResumableSession): boolean {
  return session.hidden === "tiny";
}

/** Stable React/selection key of a row (a session id is only unique per harness). */
export function resumeKey(session: ResumableSession): string {
  return `${session.candidateId}|${session.harness}|${session.sessionId}`;
}

/** Case-insensitive search over title, folder, repository, branch and agent. Every word must match. */
export function filterResumable(
  sessions: readonly ResumableSession[],
  query: string,
  labelOf: (harness: string) => string,
): ResumableSession[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...sessions];
  return sessions.filter((session) => {
    const haystack = [
      session.displayTitle,
      session.folderPath,
      session.groupLabel,
      session.branch ?? "",
      session.harness,
      labelOf(session.harness),
    ]
      .join("\n")
      .toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
}

/** Wrap the highlighted index within `count` rows (↑/↓). */
export function moveActive(
  active: number,
  delta: 1 | -1,
  count: number,
): number {
  if (count <= 0) return 0;
  return (active + delta + count) % count;
}
