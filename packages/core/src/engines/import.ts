// Engine (pure): turns raw reader output into the import candidates
// (docs/import.md "Engine"). Merges sessions and orchestrator records per
// canonical folder, classifies the folder, attaches running info (I3, I13:
// session-exact for Claude Code, conservative folder-level for everything
// else), dedupes against the board, hides what is not worth listing,
// proposes a title (I7), preselects (I5, I6), groups and sorts, and counts
// what was left out (I10). No I/O: the manager supplies every fact (realpath,
// git, PRs, the board) as plain data.

import {
  IMPORT_PRESELECT_DAYS,
  IMPORT_PRESELECT_PER_FOLDER,
  IMPORT_TINY_PROMPTS,
  IMPORT_TINY_REPLIES,
  IMPORT_WINDOW_DAYS,
  type ImportBlockReason,
  type ImportCandidate,
  type ImportCandidateGroup,
  type ImportCandidateSession,
  type ImportFolderKind,
  type ImportHiddenReason,
  type ImportMoveOffer,
  type ImportOrchestratorPane,
  type ImportOrchestratorRecord,
  type ImportPullRequestInfo,
  type ImportRunningInfo,
  type ImportSessionRecord,
  type ImportSkipReason,
  type ImportSourceId,
  type ImportTitleSource,
  type ResumableSession,
  type RunningAgentProcess,
} from "../contracts/import.js";

/** What git and the file system say about one canonical folder (gathered by the manager). */
export interface ImportFolderFacts {
  exists: boolean;
  kind: ImportFolderKind;
  /** `RepositoryInfo.id` for a `worktree` / `checkout`. */
  repositoryId?: string;
  /** Repository display label (rows group by it). */
  groupLabel?: string;
  /** The folder's current branch. */
  branch?: string;
}

/** The board as the dedupe sees it: canonical folder / session → the task that holds it. */
export interface ImportBoardFacts {
  folders: ReadonlyMap<string, string>;
  sessionIds: ReadonlyMap<string, string>;
  sessionPaths: ReadonlyMap<string, string>;
}

export interface ImportEngineInput {
  sessions: readonly ImportSessionRecord[];
  orchestrations: readonly ImportOrchestratorRecord[];
  running: readonly RunningAgentProcess[];
  /** Why the process scan failed: then every session counts as running (I13: unknown is never "free"). */
  runningUnknown?: string;
  /** Realpath of a folder (pure lookup the manager prepared). */
  canonical(path: string): string;
  facts(folder: string): ImportFolderFacts | undefined;
  board: ImportBoardFacts;
  pullRequest(folder: string): ImportPullRequestInfo | undefined;
  /** `HarnessCapabilities.fork` of the harness (decision I3, F8). */
  canFork(harness: string): boolean;
  now: Date;
  /** Include items last active before the 30-day window ("show older"). */
  includeOlder?: boolean;
  /** The user's home folder (never a project). */
  homeDir?: string;
  /** Harbormaster's own worktrees root: a folder under it that no task holds is a leftover. */
  worktreesRoot?: string;
  /** Move here can run (a pane control and `alivePids` exist): offers are made only then (docs/import.md R3). */
  moveEnabled?: boolean;
}

const DAY_MS = 86_400_000;
/** Branches that name no piece of work (no title from them, no PR lookup). */
export const DEFAULT_BRANCHES: ReadonlySet<string> = new Set([
  "main",
  "master",
  "develop",
  "trunk",
  "HEAD",
]);

/** `feature/add-login_form` → `Add login form`. */
export function humanizeBranch(branch: string): string {
  const leaf = branch.split("/").filter(Boolean).at(-1) ?? branch;
  const words = leaf.replace(/[-_]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : branch;
}

export function folderName(path: string): string {
  return path.split("/").filter(Boolean).at(-1) ?? path;
}

/** Stable candidate id from the canonical folder (FNV-1a, two seeds: no collisions in practice). */
export function importCandidateId(folderPath: string): string {
  const hash = (seed: number) => {
    let value = seed;
    for (let i = 0; i < folderPath.length; i++) {
      value ^= folderPath.charCodeAt(i);
      value = Math.imul(value, 16777619) >>> 0;
    }
    return value.toString(16).padStart(8, "0");
  };
  return `import-${hash(2166136261)}${hash(84696351)}`;
}

/** Decision I7: herdr workspace name → PR title → session title → branch → folder name (per-session items, R1: session title before PR title). */
export function proposeTitle(parts: {
  workspaceName?: string;
  pullRequestTitle?: string;
  sessionTitle?: string;
  branch?: string;
  folderPath: string;
  /** Per-session items (R1): the session's own title comes before the PR title. */
  sessionFirst?: boolean;
}): { title: string; source: ImportTitleSource } {
  const clean = (value: string | undefined) =>
    value?.replace(/\s+/g, " ").trim();
  const workspace = clean(parts.workspaceName);
  if (workspace) return { title: workspace, source: "herdr" };
  const pr = clean(parts.pullRequestTitle);
  const session = clean(parts.sessionTitle);
  if (parts.sessionFirst && session)
    return { title: session, source: "session" };
  if (pr) return { title: pr, source: "pull-request" };
  if (session) return { title: session, source: "session" };
  if (parts.branch && !DEFAULT_BRANCHES.has(parts.branch)) {
    return { title: humanizeBranch(parts.branch), source: "branch" };
  }
  return { title: folderName(parts.folderPath), source: "folder" };
}

type MarkWhere = "herdr" | "saved" | "terminal" | "app";

interface Mark {
  where: MarkWhere;
  precision: "session" | "folder";
  /** The process scan failed with this: running is unknown, not seen. */
  unknown?: string;
  /** For a live herdr pane that holds the session exactly (the Move here offer). */
  pane?: { record: ImportOrchestratorRecord; pane: ImportOrchestratorPane };
}

/** herdr names the place first, then a saved pane, an app server, a terminal. */
const WHERE_RANK: Record<MarkWhere, number> = {
  herdr: 0,
  saved: 1,
  app: 2,
  terminal: 3,
};

/** Human-prompt / agent-reply measure of "tiny" (docs/import.md R6). */
export function isTinySession(session: {
  userPrompts: number;
  agentReplies?: number;
}): boolean {
  return (
    session.userPrompts === 0 ||
    (session.userPrompts < IMPORT_TINY_PROMPTS &&
      (session.agentReplies ?? 0) < IMPORT_TINY_REPLIES)
  );
}

/** Per-session item id: the folder's id, a dot, a hash of the session (docs/import.md R1). */
export function importSessionCandidateId(
  folderPath: string,
  harness: string,
  sessionId: string,
): string {
  const text = `${harness}:${sessionId}`;
  let value = 2166136261;
  for (let i = 0; i < text.length; i++) {
    value ^= text.charCodeAt(i);
    value = Math.imul(value, 16777619) >>> 0;
  }
  return `${importCandidateId(folderPath)}.${value.toString(16).padStart(8, "0")}`;
}

/** The folder part of a candidate id (per-session ids carry a `.<session>` suffix). */
export function importFolderIdOf(candidateId: string): string {
  return candidateId.split(".")[0] as string;
}

function runningMessage(
  mark: Mark,
  canFork: boolean,
  offer?: { agentStatus: "idle" | "done" },
): string {
  const orFork = canFork ? ", or fork it" : "";
  if (mark.unknown) {
    return `Couldn't check whether this runs elsewhere (${mark.unknown}): Check again${orFork}.`;
  }
  if (offer) {
    return `Open in herdr (${offer.agentStatus}): Move here${orFork}.`;
  }
  if (mark.where === "saved") {
    return `Saved in herdr (herdr resumes it when it starts): remove it there${orFork}.`;
  }
  if (mark.where === "app") {
    return `Running in an agent app server (desktop app, IDE or daemon): close it there${orFork}.`;
  }
  const where = mark.where === "herdr" ? "herdr" : "a terminal";
  const folder =
    mark.precision === "folder"
      ? " (an agent of this kind runs in this folder)"
      : "";
  return `Running in ${where}${folder}: close it there${orFork}.`;
}

const refMatches = (
  ref: { sessionId?: string; sessionPath?: string },
  session: ImportSessionRecord,
) =>
  (ref.sessionId !== undefined && ref.sessionId === session.sessionId) ||
  (ref.sessionPath !== undefined && ref.sessionPath === session.sessionPath);

/**
 * The running marks of one folder's sessions (docs/import.md R2, R5, I13).
 * Every mark is something exact (a session id or path a pane or process
 * published, wherever its folder is) or the same-harness same-folder rule;
 * nothing marks a whole folder without a harness.
 */
function markRunning(
  folder: string,
  sessions: readonly ImportSessionRecord[],
  orchestrations: readonly ImportOrchestratorRecord[],
  processes: readonly RunningAgentProcess[],
  canonical: (path: string) => string,
): Map<string, Mark[]> {
  const marks = new Map<string, Mark[]>();
  const add = (session: ImportSessionRecord, next: Mark) => {
    const list = marks.get(session.sessionId) ?? [];
    list.push(next);
    marks.set(session.sessionId, list);
  };
  for (const record of orchestrations) {
    const here = canonical(record.cwd) === folder;
    if (record.panes) {
      for (const pane of record.panes) {
        const named =
          pane.session && (pane.session.sessionId || pane.session.sessionPath);
        for (const session of sessions) {
          if (pane.session && refMatches(pane.session, session)) {
            if (pane.live) {
              add(session, {
                where: "herdr",
                precision: "session",
                pane: { record, pane },
              });
            } else {
              add(session, { where: "saved", precision: "session" });
            }
          } else if (
            pane.live &&
            !named &&
            pane.harness &&
            pane.harness === session.harness &&
            here
          ) {
            add(session, { where: "herdr", precision: "folder" });
          }
        }
      }
      continue;
    }
    // A record without panes (an older reader): exact refs, then the same-harness same-folder rule.
    if (!record.running) continue;
    for (const session of sessions) {
      if (record.sessions.some((ref) => refMatches(ref, session))) {
        add(session, { where: "herdr", precision: "session" });
      } else if (
        here &&
        record.sessions.some(
          (ref) =>
            !ref.sessionId &&
            !ref.sessionPath &&
            ref.harness === session.harness,
        )
      ) {
        add(session, { where: "herdr", precision: "folder" });
      }
    }
  }
  for (const process of processes) {
    const where: MarkWhere = process.host === "app-server" ? "app" : "terminal";
    for (const session of sessions) {
      if (session.harness !== process.harness) continue;
      if (process.sessionId) {
        if (session.sessionId === process.sessionId) {
          add(session, { where, precision: "session" });
        }
      } else if (canonical(process.cwd) === folder) {
        add(session, { where, precision: "folder" });
      }
    }
  }
  return marks;
}

/** One merged mark: the best place, session-exact when any finding was. */
function mergeMarks(list: readonly Mark[]): Mark {
  const first = list[0] as Mark;
  const unknown = list.find((mark) => mark.unknown)?.unknown;
  return {
    where: list.reduce(
      (best, mark) =>
        WHERE_RANK[mark.where] < WHERE_RANK[best] ? mark.where : best,
      first.where,
    ),
    precision: list.some((mark) => mark.precision === "session")
      ? "session"
      : "folder",
    ...(unknown ? { unknown } : {}),
  };
}

/** Move here (docs/import.md R3): exactly one live pane holds the session, idle or done, and nothing else (saved, folder-level, unknown) could. */
function moveOffer(list: readonly Mark[]): ImportMoveOffer | undefined {
  const exact = list.filter((mark) => mark.pane && mark.where === "herdr");
  if (exact.length !== 1) return undefined;
  if (
    list.some(
      (mark) =>
        mark.unknown ||
        mark.where === "saved" ||
        (mark.where === "herdr" && mark.precision === "folder"),
    )
  ) {
    return undefined;
  }
  const { record, pane } = (exact[0] as Mark).pane as NonNullable<Mark["pane"]>;
  if (pane.agentStatus !== "idle" && pane.agentStatus !== "done") {
    return undefined;
  }
  const workspace = record.workspaceName?.trim();
  return {
    orchestrator: "herdr",
    orchestratorSession: record.orchestratorSession,
    paneId: pane.paneId,
    ...(workspace ? { workspaceName: workspace } : {}),
    agentStatus: pane.agentStatus,
    confirm: `This closes the pane ${pane.paneId}${workspace ? ` (workspace “${workspace}”)` : ""} in herdr.${pane.lastInWorkspace ? " Its workspace closes with it." : ""}`,
  };
}

/** Build the listing: groups of candidates, newest first. */
export function buildImportCandidates(
  input: ImportEngineInput,
): ImportCandidateGroup[] {
  const now = input.now.getTime();
  const windowStart = now - IMPORT_WINDOW_DAYS * DAY_MS;
  const preselectStart = now - IMPORT_PRESELECT_DAYS * DAY_MS;

  // 1. Sessions per canonical folder.
  const byFolder = new Map<string, ImportSessionRecord[]>();
  const folderOfSession = new Map<ImportSessionRecord, string>();
  for (const session of input.sessions) {
    const folder = input.canonical(session.cwd);
    folderOfSession.set(session, folder);
    const list = byFolder.get(folder) ?? [];
    list.push(session);
    byFolder.set(folder, list);
  }

  // 2. Orchestrator records join on cwd and on session id / path.
  const orchestrationsByFolder = new Map<string, ImportOrchestratorRecord[]>();
  const join = (folder: string, record: ImportOrchestratorRecord) => {
    const list = orchestrationsByFolder.get(folder) ?? [];
    if (!list.includes(record)) list.push(record);
    orchestrationsByFolder.set(folder, list);
  };
  for (const record of input.orchestrations) {
    join(input.canonical(record.cwd), record);
    const refs = [
      ...record.sessions,
      ...(record.panes ?? []).flatMap((pane) =>
        pane.session ? [pane.session] : [],
      ),
    ];
    for (const ref of refs) {
      for (const session of input.sessions) {
        if (refMatches(ref, session)) {
          join(folderOfSession.get(session) as string, record);
        }
      }
    }
  }

  const candidates: ImportCandidate[] = [];
  for (const [folder, records] of byFolder) {
    const ordered = [...records].sort(
      (a, b) => Date.parse(b.lastActiveAt) - Date.parse(a.lastActiveAt),
    );
    // Several readers can report one session (never expected): keep the first per id.
    const seen = new Set<string>();
    const sessions = ordered.filter((session) => {
      const key = `${session.harness}:${session.sessionId}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    const facts = input.facts(folder);
    const kind: ImportFolderKind = facts?.kind ?? "folder";
    const orchestrations = orchestrationsByFolder.get(folder) ?? [];
    const marks = markRunning(
      folder,
      sessions,
      orchestrations,
      input.running,
      input.canonical,
    );
    if (input.runningUnknown) {
      for (const session of sessions) {
        if (!marks.has(session.sessionId)) {
          marks.set(session.sessionId, [
            {
              where: "terminal",
              precision: "folder",
              unknown: input.runningUnknown,
            },
          ]);
        }
      }
    }
    const candidateSessionOf = (
      session: ImportSessionRecord,
    ): ImportCandidateSession => {
      const list = marks.get(session.sessionId);
      const canFork = input.canFork(session.harness);
      let running: ImportRunningInfo | undefined;
      let moveHere: ImportMoveOffer | undefined;
      if (list && list.length > 0) {
        const mark = mergeMarks(list);
        if (input.moveEnabled && !input.runningUnknown)
          moveHere = moveOffer(list);
        running = {
          where: mark.where,
          precision: mark.precision,
          message: runningMessage(mark, canFork, moveHere),
        };
      }
      return {
        harness: session.harness,
        sessionId: session.sessionId,
        sessionPath: session.sessionPath,
        ...(session.title ? { title: session.title } : {}),
        lastActiveAt: session.lastActiveAt,
        userPrompts: session.userPrompts,
        ...(session.agentReplies !== undefined
          ? { agentReplies: session.agentReplies }
          : {}),
        ...(running ? { running } : {}),
        ...(moveHere ? { moveHere } : {}),
        canFork,
      };
    };

    // R1: a linked worktree is one item with its session picker; a checkout
    // or plain folder is one item per session.
    const units: ImportSessionRecord[][] =
      kind === "worktree" ? [sessions] : sessions.map((session) => [session]);
    const folderCandidates: {
      candidate: ImportCandidate;
      eligible: boolean;
    }[] = [];
    for (const unit of units) {
      const perSession = kind !== "worktree";
      const newest = unit[0] as ImportSessionRecord;
      const lastActiveMs = Date.parse(newest.lastActiveAt);
      if (!input.includeOlder && lastActiveMs < windowStart) continue;
      const candidateSessions = unit.map(candidateSessionOf);
      const defaultSession = candidateSessions[0] as ImportCandidateSession;

      // Dedupe against the board (archived tasks included: the manager passes
      // them all). A per-session item only by its session (several Chat tasks
      // can share a folder); a worktree item by folder or session.
      let onBoardTaskId = perSession
        ? undefined
        : input.board.folders.get(folder);
      for (const session of unit) {
        onBoardTaskId ??=
          input.board.sessionIds.get(session.sessionId) ??
          input.board.sessionPaths.get(session.sessionPath);
      }

      const pullRequest =
        kind === "folder" ? undefined : input.pullRequest(folder);
      const branch = facts?.branch ?? newest.branch;
      // The workspace name titles a per-session item only when a pane
      // references THAT session.
      const workspaceName = perSession
        ? orchestrations.find(
            (record) =>
              record.workspaceName &&
              [
                ...record.sessions,
                ...(record.panes ?? []).flatMap((pane) =>
                  pane.session ? [pane.session] : [],
                ),
              ].some((ref) => refMatches(ref, newest)),
          )?.workspaceName
        : orchestrations.find((record) => record.workspaceName)?.workspaceName;
      const { title, source } = proposeTitle({
        ...(workspaceName ? { workspaceName } : {}),
        ...(pullRequest?.title ? { pullRequestTitle: pullRequest.title } : {}),
        ...(defaultSession.title ? { sessionTitle: defaultSession.title } : {}),
        ...(branch ? { branch } : {}),
        folderPath: folder,
        ...(perSession ? { sessionFirst: true } : {}),
      });

      let hidden: ImportHiddenReason | undefined;
      if (folder === "/" || (input.homeDir && folder === input.homeDir)) {
        hidden = "not-a-project";
      } else if (
        input.worktreesRoot &&
        folder.startsWith(`${input.worktreesRoot.replace(/\/+$/, "")}/`) &&
        !onBoardTaskId
      ) {
        hidden = "harbormaster-leftover";
      } else if (unit.every(isTinySession)) {
        hidden = "tiny";
      } else if (facts && !facts.exists) {
        hidden = "folder-missing";
      }

      const blocked: ImportBlockReason | undefined = onBoardTaskId
        ? "on-board"
        : defaultSession.running
          ? "running"
          : undefined;
      const prClosed =
        pullRequest?.state === "merged" || pullRequest?.state === "closed";
      const referenced = perSession
        ? orchestrations.some((record) =>
            [
              ...record.sessions,
              ...(record.panes ?? []).flatMap((pane) =>
                pane.session ? [pane.session] : [],
              ),
            ].some((ref) => refMatches(ref, newest)),
          )
        : orchestrations.length > 0;
      const sources: ImportSourceId[] = [
        ...new Set<ImportSourceId>([
          ...(unit.map((s) => s.harness) as ImportSourceId[]),
          ...(referenced ? (["herdr"] as ImportSourceId[]) : []),
        ]),
      ];
      const eligible =
        lastActiveMs >= preselectStart && !blocked && !hidden && !prClosed;

      folderCandidates.push({
        eligible,
        candidate: {
          id: perSession
            ? importSessionCandidateId(folder, newest.harness, newest.sessionId)
            : importCandidateId(folder),
          folderPath: folder,
          kind,
          ...(facts?.repositoryId ? { repositoryId: facts.repositoryId } : {}),
          groupLabel: facts?.groupLabel ?? folderName(folder),
          ...(branch ? { branch } : {}),
          ...(pullRequest ? { pullRequest } : {}),
          title,
          titleSource: source,
          sessions: candidateSessions,
          defaultSessionId: defaultSession.sessionId,
          sources,
          lastActiveAt: newest.lastActiveAt,
          preselected: eligible,
          ...(blocked ? { blocked } : {}),
          ...(onBoardTaskId ? { onBoardTaskId } : {}),
          ...(hidden ? { hidden } : {}),
        },
      });
    }
    // R6: per-session items are pre-ticked only among the newest of their folder.
    if (kind !== "worktree") {
      let ticked = 0;
      for (const entry of folderCandidates) {
        if (!entry.eligible) continue;
        if (ticked >= IMPORT_PRESELECT_PER_FOLDER)
          entry.candidate.preselected = false;
        else ticked++;
      }
    }
    for (const entry of folderCandidates) candidates.push(entry.candidate);
  }

  // 3. Group by repository, newest first.
  const groups = new Map<string, ImportCandidateGroup>();
  for (const candidate of candidates) {
    const id =
      candidate.kind !== "folder" && candidate.repositoryId
        ? candidate.repositoryId
        : `folder:${candidate.folderPath}`;
    const group = groups.get(id) ?? {
      id,
      label: candidate.groupLabel,
      candidates: [],
    };
    group.candidates.push(candidate);
    groups.set(id, group);
  }
  const byRecency = (a: ImportCandidate, b: ImportCandidate) =>
    Date.parse(b.lastActiveAt) - Date.parse(a.lastActiveAt);
  const result = [...groups.values()];
  for (const group of result) group.candidates.sort(byRecency);
  result.sort(
    (a, b) =>
      byRecency(
        a.candidates[0] as ImportCandidate,
        b.candidates[0] as ImportCandidate,
      ) || a.label.localeCompare(b.label),
  );
  return result;
}

/** Items hidden for these reasons are not conversations the user can resume (docs/import.md R4). */
const NOT_RESUMABLE: ReadonlySet<ImportHiddenReason> = new Set([
  "folder-missing",
  "not-a-project",
  "harbormaster-leftover",
]);

/** Resume… rows (docs/import.md R4): one per session of every candidate, newest first. Pure; no second scanning path. */
export function buildResumeRows(
  groups: readonly ImportCandidateGroup[],
): ResumableSession[] {
  const rows: ResumableSession[] = [];
  for (const group of groups) {
    for (const candidate of group.candidates) {
      if (candidate.hidden && NOT_RESUMABLE.has(candidate.hidden)) continue;
      for (const session of candidate.sessions) {
        rows.push({
          ...session,
          candidateId: candidate.id,
          folderPath: candidate.folderPath,
          folderKind: candidate.kind,
          groupLabel: candidate.groupLabel,
          ...(candidate.branch ? { branch: candidate.branch } : {}),
          taskType: candidate.kind === "worktree" ? "development" : "chat",
          displayTitle: session.title?.trim() || candidate.title,
          ...(candidate.onBoardTaskId
            ? { onBoardTaskId: candidate.onBoardTaskId }
            : {}),
          ...(isTinySession(session) ? { hidden: "tiny" as const } : {}),
        });
      }
    }
  }
  rows.sort((a, b) => Date.parse(b.lastActiveAt) - Date.parse(a.lastActiveAt));
  return rows;
}

/**
 * Items listed but not imported, by reason (decision I10): a running one
 * (when it was not imported through a fork) and a folder that is gone.
 * Unticked rows, on-board, tiny, not-a-project and leftover items are not
 * "left out". `skipped` are the import-time refusals of ticked rows.
 */
export function countLeftOut(
  groups: readonly ImportCandidateGroup[],
  imported: ReadonlySet<string>,
  skipped: readonly { candidateId: string; reason: ImportSkipReason }[],
): Partial<Record<ImportSkipReason, number>> {
  const counts: Partial<Record<ImportSkipReason, number>> = {};
  const bump = (reason: ImportSkipReason) => {
    counts[reason] = (counts[reason] ?? 0) + 1;
  };
  const skippedIds = new Set(skipped.map((entry) => entry.candidateId));
  for (const entry of skipped) bump(entry.reason);
  for (const group of groups) {
    for (const candidate of group.candidates) {
      if (imported.has(candidate.id) || skippedIds.has(candidate.id)) continue;
      if (candidate.blocked === "on-board") continue;
      if (candidate.hidden === "folder-missing") bump("folder-missing");
      else if (candidate.blocked === "running" && !candidate.hidden)
        bump("running");
    }
  }
  return counts;
}

/** "Imported 12 tasks from Claude Code, Codex and herdr" (+ " · 3 left out (running elsewhere: 2, folder missing: 1)"). */
export function summarizeImport(
  taskCount: number,
  sourceLabels: readonly string[],
  leftOut: Partial<Record<ImportSkipReason, number>>,
): { title: string; body?: string } {
  const labels = [...new Set(sourceLabels)];
  const joined =
    labels.length <= 1
      ? (labels[0] ?? "your agents")
      : `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`;
  const reasons: Record<ImportSkipReason, string> = {
    running: "running elsewhere",
    "on-board": "already in Harbormaster",
    "folder-missing": "folder missing",
    "session-missing": "session missing",
    "cannot-fork": "cannot fork",
    "cannot-move": "could not move from herdr",
    error: "failed",
  };
  const entries = (Object.keys(reasons) as ImportSkipReason[])
    .filter((reason) => (leftOut[reason] ?? 0) > 0)
    .map((reason) => ({ reason, count: leftOut[reason] as number }));
  const total = entries.reduce((sum, entry) => sum + entry.count, 0);
  const noun = taskCount === 1 ? "task" : "tasks";
  let title = `Imported ${taskCount} ${noun} from ${joined}`;
  if (total > 0) {
    title += ` · ${total} left out (${entries.map((e) => `${reasons[e.reason]}: ${e.count}`).join(", ")})`;
  }
  return {
    title,
    ...(total > 0
      ? {
          body: entries
            .map((e) => `${reasons[e.reason]}: ${e.count}`)
            .join("\n"),
        }
      : {}),
  };
}
