// Pure localStorage-shaped persistence helpers for the sidebar's saved
// group-collapse state (Orca polish item 2) and pinned task ids (item 3).
// Kept free of `window` (a `Storage`-shaped param is threaded through
// instead) so the read/write/merge logic is unit-testable under plain
// vitest (see tests/sidebar-persistence.test.ts); Sidebar.tsx is the only
// caller that ever passes the real `window.localStorage`.

import type { BoardView } from "../../../preload/api";

/** Minimal `Storage` surface these helpers need. */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const SIDEBAR_COLLAPSED_GROUPS_KEY =
  "harbormaster.sidebar.collapsedGroups";
export const SIDEBAR_PINNED_TASKS_KEY = "harbormaster.sidebar.pinnedTaskIds";
/** Global user-owned task order: task ids, top to bottom (/docs/design-decisions.md "sidebar rail order" R2). */
export const SIDEBAR_TASK_ORDER_KEY = "harbormaster.sidebar.taskOrder";
/** User-owned repo-group order: `repoLabel` strings (R5). */
export const SIDEBAR_GROUP_ORDER_KEY = "harbormaster.sidebar.groupOrder";
/** Children dragged out of their parent's block, rendered top-level (R12). */
export const SIDEBAR_DETACHED_CHILDREN_KEY =
  "harbormaster.sidebar.detachedChildIds";
/** Board group-collapse state: `boardGroupKey(column, group)` entries (see board-selection.ts). */
export const BOARD_COLLAPSED_GROUPS_KEY = "harbormaster.board.collapsedGroups";
/**
 * Board column-collapse (slim rail) state: column ids (a phase in All tasks,
 * a stage id in a type's view), independent of group collapse. Entries saved
 * before the language rename hold the old state ids (`working`, `awaiting`);
 * `readBoardCollapsedColumns` maps them (docs/language.md "Renderer localStorage").
 */
export const BOARD_COLLAPSED_COLUMNS_KEY =
  "harbormaster.board.collapsedColumns";
/** The selected board view (`BoardView` as JSON); absent = All tasks. */
export const BOARD_VIEW_KEY = "harbormaster.board.view";
/**
 * Lineage "N children" chip collapse state: parent task ids whose nested
 * children are currently hidden (see lib/task-lineage.ts). One shared key
 * for both the board and the sidebar — the same conceptual toggle, kept in
 * sync between the two views rather than tracked twice.
 */
export const LINEAGE_COLLAPSED_PARENTS_KEY =
  "harbormaster.lineage.collapsedParents";

function readStringArray(storage: StorageLike, key: string): string[] {
  try {
    const raw = storage.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

function writeStringArray(
  storage: StorageLike,
  key: string,
  values: Iterable<string>,
): void {
  try {
    storage.setItem(key, JSON.stringify([...values]));
  } catch {
    // Storage unavailable/full: this session just won't persist it.
  }
}

/** Restores the collapsed-group label set persisted by `storeCollapsedGroups`. */
export function readCollapsedGroups(storage: StorageLike): Set<string> {
  return new Set(readStringArray(storage, SIDEBAR_COLLAPSED_GROUPS_KEY));
}

/** Persists the full collapsed-group label set (same pattern as rail width/collapse). */
export function storeCollapsedGroups(
  storage: StorageLike,
  collapsed: ReadonlySet<string>,
): void {
  writeStringArray(storage, SIDEBAR_COLLAPSED_GROUPS_KEY, collapsed);
}

/** Old board column ids (the `TaskState` the board used to key columns by) and the phase ids that replaced them. */
const LEGACY_COLUMN_IDS: Readonly<Record<string, string>> = {
  working: "in-progress",
  awaiting: "waiting",
};

/** Maps a saved column id to its current id (`working` → `in-progress`, `awaiting` → `waiting`); anything else is kept. */
export function migrateBoardColumnId(id: string): string {
  return LEGACY_COLUMN_IDS[id] ?? id;
}

/**
 * Maps one saved board group key (`<column id>:<group id>`). The old
 * Awaiting column's groups were keyed by awaiting kind (`awaiting:Review::repo`);
 * those groups no longer exist (stage groups replace them), so the key is
 * dropped (cosmetic: the group just starts expanded). Other keys keep their
 * group part and get the new column id.
 */
export function migrateBoardGroupKey(key: string): string | undefined {
  const at = key.indexOf(":");
  if (at < 0) return key;
  const column = key.slice(0, at);
  if (column === "awaiting") return undefined;
  return `${migrateBoardColumnId(column)}${key.slice(at)}`;
}

/** Restores the board's collapsed column+group key set persisted by `storeBoardCollapsedGroups` (old column ids migrated). */
export function readBoardCollapsedGroups(storage: StorageLike): Set<string> {
  const keys = new Set<string>();
  for (const key of readStringArray(storage, BOARD_COLLAPSED_GROUPS_KEY)) {
    const migrated = migrateBoardGroupKey(key);
    if (migrated !== undefined) keys.add(migrated);
  }
  return keys;
}

/** Persists the board's full collapsed column+group key set (rail-parity pattern, separate key). */
export function storeBoardCollapsedGroups(
  storage: StorageLike,
  collapsed: ReadonlySet<string>,
): void {
  writeStringArray(storage, BOARD_COLLAPSED_GROUPS_KEY, collapsed);
}

/** Restores the board's collapsed column (rail) set persisted by `storeBoardCollapsedColumns` (old column ids migrated). */
export function readBoardCollapsedColumns(storage: StorageLike): Set<string> {
  return new Set(
    readStringArray(storage, BOARD_COLLAPSED_COLUMNS_KEY).map(
      migrateBoardColumnId,
    ),
  );
}

/** Persists the board's full collapsed-column (rail) set. */
export function storeBoardCollapsedColumns(
  storage: StorageLike,
  collapsed: ReadonlySet<string>,
): void {
  writeStringArray(storage, BOARD_COLLAPSED_COLUMNS_KEY, collapsed);
}

/** The persisted board view; All tasks when absent or malformed. */
export function readBoardView(storage: StorageLike): BoardView {
  try {
    const raw = storage.getItem(BOARD_VIEW_KEY);
    if (!raw) return { kind: "all" };
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null) {
      const view = parsed as { kind?: unknown; typeId?: unknown };
      if (
        view.kind === "type" &&
        typeof view.typeId === "string" &&
        view.typeId.length > 0
      ) {
        return { kind: "type", typeId: view.typeId };
      }
    }
  } catch {
    // Fall through to the default.
  }
  return { kind: "all" };
}

/** Persists the selected board view. */
export function storeBoardView(storage: StorageLike, view: BoardView): void {
  try {
    storage.setItem(BOARD_VIEW_KEY, JSON.stringify(view));
  } catch {
    // Storage unavailable/full: this session just won't persist it.
  }
}

/** Restores the pinned task id set persisted by `storePinnedTaskIds`. */
export function readPinnedTaskIds(storage: StorageLike): Set<string> {
  return new Set(readStringArray(storage, SIDEBAR_PINNED_TASKS_KEY));
}

/** Persists the full pinned task id set. */
export function storePinnedTaskIds(
  storage: StorageLike,
  pinned: ReadonlySet<string>,
): void {
  writeStringArray(storage, SIDEBAR_PINNED_TASKS_KEY, pinned);
}

/** Toggles `taskId`'s pinned membership, returning the new set (never mutates `current`). */
export function togglePinned(
  current: ReadonlySet<string>,
  taskId: string,
): Set<string> {
  const next = new Set(current);
  if (next.has(taskId)) next.delete(taskId);
  else next.add(taskId);
  return next;
}

/** Restores the collapsed-parent task id set persisted by `storeCollapsedLineageParents`. */
export function readCollapsedLineageParents(storage: StorageLike): Set<string> {
  return new Set(readStringArray(storage, LINEAGE_COLLAPSED_PARENTS_KEY));
}

/** Persists the full collapsed-parent task id set (see `LINEAGE_COLLAPSED_PARENTS_KEY`). */
export function storeCollapsedLineageParents(
  storage: StorageLike,
  collapsed: ReadonlySet<string>,
): void {
  writeStringArray(storage, LINEAGE_COLLAPSED_PARENTS_KEY, collapsed);
}

function dedupe(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/** Restores the global task order persisted by `storeTaskOrder`. */
export function readTaskOrder(storage: StorageLike): string[] {
  return dedupe(readStringArray(storage, SIDEBAR_TASK_ORDER_KEY));
}

/** Persists the global task order. */
export function storeTaskOrder(
  storage: StorageLike,
  order: readonly string[],
): void {
  writeStringArray(storage, SIDEBAR_TASK_ORDER_KEY, order);
}

/** Restores the repo-group label order persisted by `storeGroupOrder`. */
export function readGroupOrder(storage: StorageLike): string[] {
  return dedupe(readStringArray(storage, SIDEBAR_GROUP_ORDER_KEY));
}

/** Persists the repo-group label order. */
export function storeGroupOrder(
  storage: StorageLike,
  order: readonly string[],
): void {
  writeStringArray(storage, SIDEBAR_GROUP_ORDER_KEY, order);
}

/** Restores the detached-child id set persisted by `storeDetachedChildIds`. */
export function readDetachedChildIds(storage: StorageLike): Set<string> {
  return new Set(readStringArray(storage, SIDEBAR_DETACHED_CHILDREN_KEY));
}

/** Persists the detached-child id set. */
export function storeDetachedChildIds(
  storage: StorageLike,
  detached: ReadonlySet<string>,
): void {
  writeStringArray(storage, SIDEBAR_DETACHED_CHILDREN_KEY, detached);
}
