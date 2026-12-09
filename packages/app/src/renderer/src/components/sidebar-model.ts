// Pure view-model logic for the workspace sidebar (Sidebar.tsx): repository
// grouping, search filtering, board-position chip labels, PR links, and
// compact relative times. Kept free of React and of `window` so it is
// unit-testable under plain vitest (see packages/app/tests/sidebar-model.test.ts).
//
// Rail order is FIXED and USER-OWNED (/docs/design-decisions.md "sidebar rail order", R1): rows
// sort by their index in the persisted global task order and groups by the
// persisted group order (lib/sidebar-order.ts). Nothing here ever reorders
// by activity (running/live), board column, or core push; ids/labels the
// stored order doesn't know yet sort after the known ones (new ones land at
// the bottom). Only an explicit drag rewrites the stored order.
import { parsePullRequestUrl } from "@harbormaster/core/dist/engines/pull-request-url.js";
import type {
  BoardColumn,
  PresenceBadge,
  Task,
  TaskPhase,
  TaskTypeDefinition,
} from "../../../preload/api";
import { SCRATCH_REPO_LABEL, taskRepoLabel } from "../lib/repository-label";
import { sortByOrder } from "../lib/sidebar-order";
import { hoistChildrenIntoParentGroups } from "../lib/task-lineage";
import {
  columnPhase,
  stageLabel,
  TASK_PHASE_TITLES,
  taskPhase,
} from "../lib/task-stage";
import { lastInteractionTimestamp, relativeTime } from "../lib/time-format";

export { relativeTime };

/** Group label for repository-less (scratch) tasks; always sorted last. */
export const SCRATCH_GROUP = SCRATCH_REPO_LABEL;

/** One sidebar row: a task, its phase, and its live presence (if any). */
export interface SidebarRow {
  task: Task;
  phase: TaskPhase;
  presence: PresenceBadge | undefined;
  /**
   * An imported task listed before it was ever opened (docs/import.md "UI"):
   * no workspace is mounted, so no agent runs; clicking the row opens it.
   */
  notStarted?: boolean;
}

/** One collapsible repository section of the sidebar. */
export interface SidebarGroup {
  /** Short repository name (last path segment) or {@link SCRATCH_GROUP}. */
  label: string;
  rows: SidebarRow[];
}

/** Short repository name ("github.com/org/repo" -> "repo"), or "scratch" (shared helper, lib/repository-label.ts). */
export const repoLabel: (task: Pick<Task, "repositoryId">) => string =
  taskRepoLabel;

/**
 * Every *opened* task on the board, in `openedTaskIds` insertion order — NOT
 * board order, so a column move or any core push can never reshuffle the rail
 * (R1/R3); the stored task order is applied afterwards by `groupRows`. The
 * rail lists open task workspaces, not the full board inventory
 * (`openedTaskIds` is App's `openedTaskIds` state) — the Board stays the
 * full inventory, see App.tsx / docs/design-decisions.md.
 */
export function sidebarRows(
  columns: BoardColumn[],
  presence: Record<string, PresenceBadge | undefined>,
  openedTaskIds: ReadonlySet<string>,
  /** Imported tasks listed without a workspace ({@link importedNotStartedIds}). */
  notStartedIds: ReadonlySet<string> = new Set(),
): SidebarRow[] {
  const byId = new Map<string, { task: Task; phase: TaskPhase }>();
  for (const column of columns) {
    for (const group of column.groups) {
      for (const task of group.tasks) {
        byId.set(task.id, { task, phase: taskPhase(task) });
      }
    }
  }
  const rows: SidebarRow[] = [];
  // An open workspace always gets a row (every open window is
  // listed), even an archived task, or it becomes an orphan pane with no way
  // to see or close it from the rail.
  for (const id of openedTaskIds) {
    const hit = byId.get(id);
    if (hit) rows.push({ ...hit, presence: presence[id] });
  }
  for (const id of notStartedIds) {
    const hit = byId.get(id);
    if (hit && !openedTaskIds.has(id)) {
      rows.push({ ...hit, presence: presence[id], notStarted: true });
    }
  }
  return rows;
}

/**
 * The dismissed set after taking `taskId` off the rail: only ids that could
 * still show are kept (opened, undone, Done or archived ones never come
 * back), so the stored set never grows.
 */
export function nextDismissedImported(
  current: ReadonlySet<string>,
  taskId: string,
  columns: BoardColumn[],
  openedTaskIds: ReadonlySet<string>,
): Set<string> {
  const eligible = importedNotStartedIds(columns, openedTaskIds, new Set());
  return new Set([...current, taskId].filter((id) => eligible.has(id)));
}

/**
 * Imported tasks the rail lists before they were ever opened (docs/import.md
 * "UI"): imported, untouched (`imported.touchedAt` unset: never opened or
 * changed), not Done or archived, not already open, not dismissed from
 * the rail.
 * Derived from core's task data, so it survives a restart without starting
 * anything, and an undone import's rows simply disappear.
 */
export function importedNotStartedIds(
  columns: BoardColumn[],
  openedTaskIds: ReadonlySet<string>,
  dismissed: ReadonlySet<string>,
): Set<string> {
  const ids = new Set<string>();
  for (const column of columns) {
    // A Done task (a rule landed a merged PR) is not work waiting to start.
    if (columnPhase(column) === "done") continue;
    for (const group of column.groups) {
      for (const task of group.tasks) {
        if (
          task.imported &&
          !task.imported.touchedAt &&
          !task.archivedAt &&
          !openedTaskIds.has(task.id) &&
          !dismissed.has(task.id)
        ) {
          ids.add(task.id);
        }
      }
    }
  }
  return ids;
}

/**
 * Case-insensitive substring match over title, branch, repository, and PR
 * number (`#123`); a pasted PR link matches the task with that repository and PR.
 */
export function matchesQuery(
  row: Pick<SidebarRow, "task">,
  query: string,
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const haystack = [
    row.task.title,
    row.task.branch ?? "",
    row.task.repositoryId ?? "",
    repoLabel(row.task),
    row.task.pr ? `#${row.task.pr.number}` : "",
  ]
    .join("\n")
    .toLowerCase();
  if (haystack.includes(needle)) return true;
  const link = parsePullRequestUrl(needle);
  return (
    link !== undefined &&
    link.number === row.task.pr?.number &&
    link.repositoryId === row.task.repositoryId?.toLowerCase()
  );
}

/**
 * The board's filter (`/`): every column stays (a drop target and its
 * header), holding only the tasks that match like the sidebar's rows;
 * groups left empty are dropped. An empty query returns `columns` as is.
 */
export function filterBoardColumns(
  columns: BoardColumn[],
  query: string,
): BoardColumn[] {
  if (!query.trim()) return columns;
  return columns.map((column) => ({
    ...column,
    groups: column.groups
      .map((group) => ({
        ...group,
        tasks: group.tasks.filter((task) => matchesQuery({ task }, query)),
      }))
      .filter((group) => group.tasks.length > 0),
  }));
}

/**
 * The rail's "Archived" section: every archived task on the board, most
 * recently archived first, filtered like the open rows (title, branch,
 * repository, PR).
 */
export function archivedTasks(columns: BoardColumn[], query: string): Task[] {
  const tasks: Task[] = [];
  for (const column of columns) {
    for (const group of column.groups) {
      for (const task of group.tasks) {
        if (task.archivedAt && matchesQuery({ task }, query)) tasks.push(task);
      }
    }
  }
  return tasks.sort((a, b) =>
    (b.archivedAt ?? "").localeCompare(a.archivedAt ?? ""),
  );
}

/**
 * Groups rows by short repository name. Groups sort by their index in
 * `groupOrder` (R5); labels it doesn't list come after, in the default order
 * (alphabetical, "scratch" last). Within a group rows sort by their index in
 * `taskOrder` (R2); unknown ids come after, in input order. No activity sort.
 */
export function groupRows(
  rows: SidebarRow[],
  taskOrder: readonly string[] = [],
  groupOrder: readonly string[] = [],
): SidebarGroup[] {
  const byLabel = new Map<string, SidebarRow[]>();
  for (const row of rows) {
    const label = repoLabel(row.task);
    const bucket = byLabel.get(label);
    if (bucket) bucket.push(row);
    else byLabel.set(label, [row]);
  }
  const defaultLabels = [...byLabel.keys()].sort((a, b) => {
    if (a === SCRATCH_GROUP) return b === SCRATCH_GROUP ? 0 : 1;
    if (b === SCRATCH_GROUP) return -1;
    return a.localeCompare(b);
  });
  const labels = sortByOrder(defaultLabels, groupOrder, (label) => label);
  return labels.map((label) => ({
    label,
    rows: sortByOrder(
      byLabel.get(label) ?? [],
      taskOrder,
      (row) => row.task.id,
    ),
  }));
}

/**
 * The lineage rule (lib/task-lineage.ts) on the rail: an open child whose
 * parent is open in another repo group moves into the parent's group, so
 * the family renders together there (nested by `layoutLineageRows`). Rows
 * re-sort by `taskOrder` in their new group (unknown ids after, input
 * order); emptied groups drop out, so a group's count is the rows it shows.
 * Callers pass the groups that render together — the unpinned ones, after
 * any search filter — so a pinned or filtered-out parent never hosts.
 */
export function nestChildrenUnderParents(
  groups: SidebarGroup[],
  taskOrder: readonly string[] = [],
): SidebarGroup[] {
  return hoistChildrenIntoParentGroups(groups, {
    items: (group) => group.rows,
    task: (row) => row.task,
    withItems: (group, rows) => ({
      ...group,
      rows: sortByOrder(rows, taskOrder, (row) => row.task.id),
    }),
  });
}

/** Visual tone of a stage chip; mirrors the board's per-phase colors. */
export type StateTone = TaskPhase;

/**
 * Board-position chip text: the task's stage label ("In review", "Waiting on
 * reply", "Deploying · staging"), or the phase title when it has no stage
 * yet. `types` supplies a type's own stage labels; without it the stage id
 * is humanized (which reads the same for the built-in stages).
 */
export function stateChipLabel(
  task: Task,
  phase: TaskPhase,
  types: readonly TaskTypeDefinition[] = [],
): string {
  if (task.stage === undefined) return TASK_PHASE_TITLES[phase];
  return stageLabel(task, types);
}

/**
 * The PR's GitHub page: the URL gh reported (refreshed into `task.pr.url`),
 * else one derived from a github.com repository id. Undefined when neither
 * is available — the chip then renders but cannot open anything.
 */
export function pullRequestUrl(task: Task): string | undefined {
  const pr = task.pr;
  if (!pr) return undefined;
  if (pr.url) return pr.url;
  const id = task.repositoryId;
  if (id?.startsWith("github.com/") && id.split("/").length >= 3) {
    return `https://${id}/pull/${pr.number}`;
  }
  return undefined;
}

/** The timestamp the relative-time column shows: live heartbeat, else last task update. */
export function activityTimestamp(row: SidebarRow): string {
  return lastInteractionTimestamp(row.task, row.presence);
}

/** Sidebar width bounds (px) for drag-resize; persisted widths are clamped into range. */
export const SIDEBAR_MIN_WIDTH = 220;
export const SIDEBAR_MAX_WIDTH = 480;
export const SIDEBAR_DEFAULT_WIDTH = 280;

export function clampSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) return SIDEBAR_DEFAULT_WIDTH;
  return Math.min(
    SIDEBAR_MAX_WIDTH,
    Math.max(SIDEBAR_MIN_WIDTH, Math.round(width)),
  );
}

/**
 * Splits `groups` into a "Pinned" section (Orca polish item 3) and the
 * remaining repo groups with pinned rows removed, so a pinned task never
 * renders twice. Pinned rows follow the global `taskOrder` (R28), not
 * board order or insertion-into-`pinnedIds` order, so re-pinning doesn't
 * reshuffle the section.
 */
export function partitionPinned(
  groups: SidebarGroup[],
  pinnedIds: ReadonlySet<string>,
  taskOrder: readonly string[] = [],
): { pinned: SidebarRow[]; rest: SidebarGroup[] } {
  if (pinnedIds.size === 0) return { pinned: [], rest: groups };
  const pinned: SidebarRow[] = [];
  const rest = groups
    .map((group) => {
      const keep: SidebarRow[] = [];
      for (const row of group.rows) {
        if (pinnedIds.has(row.task.id)) pinned.push(row);
        else keep.push(row);
      }
      return { ...group, rows: keep };
    })
    .filter((group) => group.rows.length > 0);
  return {
    pinned: sortByOrder(pinned, taskOrder, (row) => row.task.id),
    rest,
  };
}

/**
 * The rail's full top-to-bottom task id order (pinned section, then each
 * visible repo group in order) "-" what Cmd/Ctrl+Shift+Up/Down cycles
 * through (see lib/sidebar-cycle.ts) and what the reveal/scroll-to-current
 * feature scrolls within.
 */
export function visibleTaskOrder(
  pinned: SidebarRow[],
  groups: SidebarGroup[],
): string[] {
  return [
    ...pinned.map((row) => row.task.id),
    ...groups.flatMap((group) => group.rows.map((row) => row.task.id)),
  ];
}
