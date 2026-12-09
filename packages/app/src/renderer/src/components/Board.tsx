import {
  type Announcements,
  type CollisionDetection,
  DndContext,
  type DragEndEvent,
  DragOverlay,
  type DragStartEvent,
  getClientRect,
  type MeasuringConfiguration,
  MeasuringStrategy,
  PointerSensor,
  pointerWithin,
  rectIntersection,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { Search, X } from "lucide-react";
import type { JSX, RefObject } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { BoardColumn as BoardColumnData } from "../../../preload/api";
import { isConfirmOpen } from "../confirm";
import {
  flattenBoard,
  useBoard,
  useBoardView,
  useManualRefresh,
  usePresenceMap,
  useTaskTypes,
  useUnreadTaskIds,
} from "../core-client";
import {
  boardGroupKey,
  buildSelectionGrid,
  moveSelection,
  resolveSelection,
  visibleGroupsForColumn,
} from "../lib/board-selection";
import {
  type BoardViewChoice,
  boardViewChoices,
  boardViewKey,
  effectiveBoardView,
  resolveDrop,
} from "../lib/board-view";
import { isOutsideKeyScope, isTypingTarget } from "../lib/keyboard-guard";
import {
  readBoardCollapsedColumns,
  readBoardCollapsedGroups,
  readBoardView,
  readCollapsedLineageParents,
  storeBoardCollapsedColumns,
  storeBoardCollapsedGroups,
  storeBoardView,
  storeCollapsedLineageParents,
} from "../lib/sidebar-persistence";
import { buildLineageIndex } from "../lib/task-lineage";
import {
  archiveTaskMutation,
  canArchive,
  canDone,
  canDrop,
  canMoveTo,
  canStart,
  dropTaskMutation,
  moveTaskMutation,
  reopenTaskMutation,
  startTaskMutation,
  toDoneMutation,
} from "../lib/task-mutations";
import { columnId } from "../lib/task-stage";
import { topUsageTaskIds } from "../lib/usage";
import { useDragGuards } from "../lib/use-drag-guards";
import { BoardColumn } from "./BoardColumn";
import { BoardKeyLegend } from "./BoardKeyLegend";
import { BoardViewSwitch } from "./BoardViewSwitch";
import { type MoveChoice, MoveToDialog } from "./MoveToDialog";
import { filterBoardColumns } from "./sidebar-model";
import { TaskCard } from "./TaskCard";

/**
 * Column-level drops (every droppable is a whole column): the pointer's
 * column wins (`pointerWithin`, dnd-kit's multi-container recommendation —
 * it never picks a neighbour just because the wide card overlaps it more).
 * When the pointer is in a gutter between columns or the board padding,
 * fall back to the drag preview's best rect overlap (`rectIntersection`,
 * the same fallback dnd-kit's multiple-containers example uses). Unlike a
 * `closestCorners`/`closestCenter` fallback this can still return nothing,
 * so releasing over the sidebar/toolbar cancels instead of committing a
 * move — a Done drop runs the destructive worktree cleanup. The fallback is
 * limited to the columns' own vertical span: with the pointer above or
 * below every column (the toolbar), a tall drag preview that still
 * overlaps a column must not turn the release into a drop.
 */
const columnCollisionDetection: CollisionDetection = (args) => {
  const pointerCollisions = pointerWithin(args);
  if (pointerCollisions.length > 0) return pointerCollisions;
  const pointer = args.pointerCoordinates;
  if (pointer) {
    let top = Number.POSITIVE_INFINITY;
    let bottom = Number.NEGATIVE_INFINITY;
    for (const rect of args.droppableRects.values()) {
      top = Math.min(top, rect.top);
      bottom = Math.max(bottom, rect.bottom);
    }
    if (pointer.y < top || pointer.y > bottom) return [];
  }
  return rectIntersection(args);
};

/**
 * Droppables are re-measured on every render while dragging
 * (`MeasuringStrategy.Always`): columns scroll (auto-scroll) and groups can
 * collapse mid-drag, and stale rects would mis-target drops. Each droppable
 * node sits inside its column's cards scroller (see BoardColumn.tsx — that
 * is what lets the auto-scroller find the scroller), so `measure` resolves
 * the full column element for the hit area.
 */
const boardMeasuring: MeasuringConfiguration = {
  droppable: {
    strategy: MeasuringStrategy.Always,
    measure: (node) =>
      getClientRect(node.closest("[data-board-column]") ?? node, {
        ignoreTransform: true,
      }),
  },
};

/**
 * Kanban board — renders @harbormaster/core's live board projection exactly
 * as returned (columns -> groups -> tasks; see /packages/core/src/engines
 * /board-grouping.ts). The board never holds its own copy of task
 * placement: every drag routes through the same verb its key uses
 * (`moveTask` for a stage, the Move to… picker for a stage that acts on
 * entry, `toDone` for Done, `reopenTask` for Done -> In progress; see
 * lib/board-view.ts's `resolveDrop`) and waits for the
 * "board-changed" push to re-render, so there is nothing to roll back if a
 * move is rejected (e.g. an illegal transition): the UI simply doesn't
 * change and the error surfaces as a toast. Cards carry no buttons.
 *
 * Also owns the pi-home-style TUI keymap (see lib/board-selection.ts):
 * arrow keys move a keyboard-selected card, Enter opens it, s/r/x drive
 * the start/move/done/drop verbs (r opens the Move to… picker with the
 * suggested next stage preselected), n/g/a, Escape returns to the workspace
 * view. The header's view switch picks All tasks (columns = phases) or one
 * type (columns = its stages); the choice persists. Only
 * live while `active` (the board is the visible view, per App.tsx) and
 * never while a dialog is open, focus is in a text field/the terminal
 * (lib/keyboard-guard.ts) or outside `keyScopeRef`, or something focused
 * already handled the key.
 */
export function Board({
  onSelectTask,
  onNewTask,
  active = true,
  keyScopeRef,
  onBackToWorkspace,
  focusedTaskId = null,
}: {
  onSelectTask: (taskId: string) => void;
  /** `n`: open/focus the new-task draft (App.tsx leaves the board for the workspace view). */
  onNewTask: () => void;
  /** Whether the board is the currently-visible view; gates the single-key TUI shortcuts. */
  active?: boolean;
  /** The part of the window whose focus the keymap serves; keys aimed elsewhere are left alone. */
  keyScopeRef?: RefObject<HTMLElement | null>;
  /** Escape: back to the workspace view (App.tsx owns the view switch). */
  onBackToWorkspace?: () => void;
  /** App's currently-focused task (see core-client.ts's useUnreadTaskIds); absent outside the workspace view's own tracking. */
  focusedTaskId?: string | null;
}): JSX.Element {
  // The pool of every task (All tasks): lookups, lineage and usage always
  // read it, whatever view the columns show.
  const pool = useBoard();
  const types = useTaskTypes();
  const [storedView, setStoredView] = useState(() =>
    readBoardView(window.localStorage),
  );
  const view = useMemo(
    () => effectiveBoardView(storedView, types),
    [storedView, types],
  );
  const viewChoices = useMemo(() => boardViewChoices(types), [types]);
  const viewColumns = useBoardView(view);
  // The header's filter (`/`): every consumer below (render, keyboard
  // grid, usage pins, drops) reads the filtered columns, so they agree on
  // what is on screen.
  const [query, setQuery] = useState("");
  const filterRef = useRef<HTMLInputElement>(null);
  const columns = useMemo(
    () => filterBoardColumns(viewColumns, query),
    [viewColumns, query],
  );
  const filtering = query.trim().length > 0;
  const presence = usePresenceMap();
  const manualRefresh = useManualRefresh();
  const unreadTaskIds = useUnreadTaskIds(focusedTaskId);
  // The task the Move to… picker is open for (`r`, or a drop on a stage that
  // acts on entry) and the stage a drop preselects.
  const [moveTo, setMoveTo] = useState<{
    taskId: string;
    preselect?: string;
  } | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  // Done-column-only toggle (see BoardColumn.tsx); archived tasks are hidden
  // by default, sidebar excludes them always regardless of this.
  const [showArchived, setShowArchived] = useState(false);
  // Board group collapse (rail parity): `boardGroupKey(column, group)` ids,
  // persisted with the sidebar's localStorage pattern so it survives relaunch.
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() =>
    readBoardCollapsedGroups(window.localStorage),
  );
  // Whole-column collapse (the slim rail), persisted the same way as group
  // collapse but under its own key (sidebar-persistence.ts) since it's an
  // independent axis: a column can be collapsed with its groups left alone.
  const [collapsedColumns, setCollapsedColumns] = useState<Set<string>>(() =>
    readBoardCollapsedColumns(window.localStorage),
  );
  // Columns the current drag has auto-expanded for a peek (Azure DevOps-
  // style hover-to-reveal, see BoardColumn.tsx's onAutoExpandPeek): an
  // override on top of `collapsedColumns`, cleared on drag end/cancel so
  // the column snaps back to collapsed without touching the saved state.
  const [peekedColumns, setPeekedColumns] = useState<Set<string>>(new Set());
  // The card being dragged, rendered as the portaled DragOverlay preview.
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  // Lineage "N children" chip collapse state (see lib/task-lineage.ts),
  // shared with the sidebar via the same localStorage key.
  const [collapsedLineageParents, setCollapsedLineageParents] = useState<
    Set<string>
  >(() => readCollapsedLineageParents(window.localStorage));
  const lineageIndex = useMemo(
    () => buildLineageIndex(flattenBoard(pool).map((row) => row.task)),
    [pool],
  );

  function toggleLineageChildren(parentTaskId: string): void {
    setCollapsedLineageParents((current) => {
      const next = new Set(current);
      if (next.has(parentTaskId)) next.delete(parentTaskId);
      else next.add(parentTaskId);
      storeCollapsedLineageParents(window.localStorage, next);
      return next;
    });
  }

  function selectView(choice: BoardViewChoice): void {
    setStoredView(choice.view);
    storeBoardView(window.localStorage, choice.view);
  }

  function toggleGroup(columnKey: string, groupId: string): void {
    setCollapsedGroups((current) => {
      const key = boardGroupKey(columnKey, groupId);
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      storeBoardCollapsedGroups(window.localStorage, next);
      return next;
    });
  }

  function toggleColumn(columnKey: string): void {
    setCollapsedColumns((current) => {
      const next = new Set(current);
      if (next.has(columnKey)) next.delete(columnKey);
      else next.add(columnKey);
      storeBoardCollapsedColumns(window.localStorage, next);
      return next;
    });
  }

  function autoExpandPeek(columnKey: string): void {
    setPeekedColumns((current) => {
      if (current.has(columnKey)) return current;
      const next = new Set(current);
      next.add(columnKey);
      return next;
    });
  }

  // What's actually rendered collapsed right now: saved-collapsed minus any
  // mid-drag peek override. Recomputed each render (cheap, small sets) so
  // every consumer (the grid, the column list) always agrees.
  const effectiveCollapsedColumns = new Set(
    [...collapsedColumns].filter((id) => !peekedColumns.has(id)),
  );

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
  );

  // Click-after-drag suppression + Escape key guard (shared with the
  // sidebar, see lib/use-drag-guards.ts). A plain click (never reaching
  // onDragStart) still selects normally.
  const { dragKeyGuardRef, beginDrag, endDrag, consumeDragClick } =
    useDragGuards();

  function handleDragStart(event: DragStartEvent): void {
    beginDrag();
    setActiveTaskId(String(event.active.id));
  }

  function handleDragCancel(): void {
    setActiveTaskId(null);
    setPeekedColumns(new Set());
    endDrag();
  }

  function handleSelectTask(taskId: string): void {
    if (consumeDragClick()) return;
    onSelectTask(taskId);
  }

  function handleDragEnd(event: DragEndEvent): void {
    setActiveTaskId(null);
    setPeekedColumns(new Set());
    endDrag();
    const { active, over } = event;
    if (!over) return;

    const column = columns.find((entry) => columnId(entry) === over.id);
    const taskId = active.id as string;
    const task = flattenBoard(pool).find((row) => row.task.id === taskId)?.task;
    if (!column || !task) return;

    const action = resolveDrop({ view, column, task, types });
    switch (action.kind) {
      case "none":
        return;
      // A drop on Done is the same gesture as the Done button / `x`: the
      // safe cleanup path (worktree + merged branch) with its warning toast,
      // never a bare column move that would leave the workspace behind.
      case "done":
        void toDoneMutation(taskId);
        return;
      // Done -> In progress is the Reopen verb (without its objective
      // question): a Done task has no worktree (cleanup removed it, or it
      // went Done straight from Backlog), so a bare move would leave an In
      // progress task with nowhere to run and no conversation to resume.
      // Core joins a reopen already in flight, so a repeated drop never
      // starts a second cycle.
      case "reopen":
        void reopenTaskMutation(taskId, "");
        return;
      // A stage that acts on entry (push + PR, merge, a Slack link) asks
      // first, with the dropped-on stage preselected.
      case "moveTo":
        setMoveTo({ taskId, preselect: action.stageId });
        return;
      // Backlog -> In progress is "start this task": core's Start path
      // creates the parked task's branch + worktree + binding when it has a
      // repository but no workspace yet, and degrades to a plain move
      // otherwise.
      case "move":
        void moveTaskMutation(taskId, action.stageId);
        return;
    }
  }

  /** The stage a drop of the dragged card on `column` lands in (to place the preview in its stage group). */
  function dropStageFor(column: BoardColumnData): string | undefined {
    if (!activeTask) return undefined;
    const action = resolveDrop({ view, column, task: activeTask, types });
    return action.kind === "move" || action.kind === "moveTo"
      ? action.stageId
      : undefined;
  }

  function confirmMoveTo(choice: MoveChoice): void {
    const target = moveTo;
    setMoveTo(null);
    if (!target) return;
    void moveTaskMutation(target.taskId, choice.stageId, choice.options);
  }

  // Keyboard selection follows the live board: starts at the first card,
  // stays on the same task across re-renders (e.g. after x/r/s moves it to
  // another column), and resets to the first card if that task disappears
  // (archived-hidden, moved to a filtered-out state, etc) — see
  // lib/board-selection.ts's resolveSelection.
  // biome-ignore lint/correctness/useExhaustiveDependencies: effectiveCollapsedColumns is derived fresh every render from collapsedColumns/peekedColumns (a new Set each time, never reference-equal); depending on those two directly is what actually governs when this needs to re-run.
  useEffect(() => {
    const grid = buildSelectionGrid(
      columns,
      showArchived,
      collapsedGroups,
      effectiveCollapsedColumns,
      collapsedLineageParents,
    );
    setSelectedTaskId((previous) => resolveSelection(grid, previous));
  }, [
    columns,
    showArchived,
    collapsedGroups,
    collapsedColumns,
    peekedColumns,
    collapsedLineageParents,
  ]);

  // Board-axis scrolling (item 12): trackpads and horizontal wheels scroll
  // the column row natively; Shift+wheel is only converted to horizontal
  // scrolling by some platforms (macOS does it in the OS, so its events
  // already arrive with deltaX). Map a purely vertical Shift+wheel onto the
  // row so it works everywhere; a non-passive native listener, since
  // React's onWheel is passive and can't stop the column's vertical scroll.
  const columnsRowRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const row = columnsRowRef.current;
    if (!row) return;
    function onWheel(event: WheelEvent): void {
      if (!event.shiftKey || event.deltaX !== 0 || event.deltaY === 0) return;
      if (!row) return;
      event.preventDefault();
      row.scrollLeft += event.deltaY;
    }
    row.addEventListener("wheel", onWheel, { passive: false });
    return () => row.removeEventListener("wheel", onWheel);
  }, []);

  // The board's top cards by tokens among those actually rendered
  // (decision 7b): their usage line stays visible, the rest show it on
  // hover. Same visibility rules as the keyboard grid.
  // biome-ignore lint/correctness/useExhaustiveDependencies: collapsedColumns/peekedColumns stand in for the per-render effectiveCollapsedColumns Set (see the selection effect above).
  const pinnedUsageTaskIds = useMemo(
    () =>
      topUsageTaskIds(
        flattenBoard(pool).map((row) => row.task),
        buildSelectionGrid(
          columns,
          showArchived,
          collapsedGroups,
          effectiveCollapsedColumns,
          collapsedLineageParents,
        ).flatMap((column) => column.taskIds),
      ),
    [
      columns,
      showArchived,
      collapsedGroups,
      collapsedColumns,
      peekedColumns,
      collapsedLineageParents,
    ],
  );

  const selectedTask = flattenBoard(pool).find(
    (row) => row.task.id === selectedTaskId,
  )?.task;
  const activeTask = activeTaskId
    ? flattenBoard(pool).find((row) => row.task.id === activeTaskId)?.task
    : undefined;

  // Screen-reader announcements (item 15) in board terms — task titles and
  // column names instead of dnd-kit's default raw draggable/droppable ids.
  const taskTitle = (id: string | number): string =>
    flattenBoard(pool).find((row) => row.task.id === String(id))?.task.title ??
    "task";
  const columnTitle = (id: string | number | undefined): string =>
    columns.find((column) => columnId(column) === id)?.title ?? String(id);
  const announcements: Announcements = {
    onDragStart: ({ active }) => `Picked up ${taskTitle(active.id)}.`,
    onDragOver: ({ active, over }) =>
      over
        ? `${taskTitle(active.id)} is over the ${columnTitle(over.id)} column.`
        : `${taskTitle(active.id)} is no longer over a column.`,
    onDragEnd: ({ active, over }) =>
      over
        ? `${taskTitle(active.id)} dropped on the ${columnTitle(over.id)} column.`
        : `${taskTitle(active.id)} dropped outside the board; nothing moved.`,
    onDragCancel: ({ active }) =>
      `Moving ${taskTitle(active.id)} was cancelled; nothing moved.`,
  };

  // The TUI-style single-key board keymap (pi-home parity, see
  // lib/board-selection.ts and AGENTS.md's "port the spirit" brief): only
  // live while this board is the visible view, no dialog is open, and focus
  // isn't in a text field, the terminal or the sidebar beside the board
  // (lib/keyboard-guard.ts) — the xterm terminal must receive every
  // keystroke verbatim when focused.
  // biome-ignore lint/correctness/useExhaustiveDependencies: collapsedColumns/peekedColumns are listed directly (not the derived effectiveCollapsedColumns the callback reads) since that Set is recreated every render and would never let this settle.
  useEffect(() => {
    if (!active) return;
    function onKeyDown(event: KeyboardEvent): void {
      if (moveTo || isConfirmOpen()) return;
      if (dragKeyGuardRef.current) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.defaultPrevented) return;
      if (isTypingTarget(event.target)) return;
      if (isOutsideKeyScope(event.target, keyScopeRef?.current ?? null)) {
        return;
      }

      const grid = buildSelectionGrid(
        columns,
        showArchived,
        collapsedGroups,
        effectiveCollapsedColumns,
        collapsedLineageParents,
      );
      switch (event.key) {
        case "ArrowLeft":
          event.preventDefault();
          setSelectedTaskId((current) => moveSelection(grid, current, "left"));
          return;
        case "ArrowRight":
          event.preventDefault();
          setSelectedTaskId((current) => moveSelection(grid, current, "right"));
          return;
        case "ArrowUp":
          event.preventDefault();
          setSelectedTaskId((current) => moveSelection(grid, current, "up"));
          return;
        case "ArrowDown":
          event.preventDefault();
          setSelectedTaskId((current) => moveSelection(grid, current, "down"));
          return;
        case "Enter":
          if (selectedTaskId) {
            event.preventDefault();
            onSelectTask(selectedTaskId);
          }
          return;
        case "n":
          event.preventDefault();
          onNewTask();
          return;
        case "g":
          event.preventDefault();
          manualRefresh.refresh();
          return;
        case "a":
          event.preventDefault();
          setShowArchived((prev) => !prev);
          return;
        case "/":
          event.preventDefault();
          filterRef.current?.focus();
          filterRef.current?.select();
          return;
        case "x":
          if (selectedTask && canDone(selectedTask)) {
            event.preventDefault();
            void toDoneMutation(selectedTask.id);
          }
          return;
        case "d":
          if (selectedTask && canDrop(selectedTask)) {
            event.preventDefault();
            void dropTaskMutation(selectedTask.id);
          }
          return;
        case "e":
          if (selectedTask && canArchive(selectedTask)) {
            event.preventDefault();
            void archiveTaskMutation(selectedTask.id);
          }
          return;
        case "r":
          // Muscle-memory fast path: opens the Move to… picker with core's
          // suggested stage preselected (r, Enter) — never a hardwired stage.
          if (selectedTask && canMoveTo(selectedTask)) {
            event.preventDefault();
            setMoveTo({ taskId: selectedTask.id });
          }
          return;
        case "s":
          if (selectedTask && canStart(selectedTask)) {
            event.preventDefault();
            void startTaskMutation(selectedTask, types);
          }
          return;
        case "Escape":
          if (onBackToWorkspace) {
            event.preventDefault();
            onBackToWorkspace();
          }
          return;
        default:
          return;
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    active,
    keyScopeRef,
    onNewTask,
    moveTo,
    types,
    pool,
    columns,
    showArchived,
    collapsedGroups,
    collapsedColumns,
    peekedColumns,
    collapsedLineageParents,
    selectedTaskId,
    selectedTask,
    onSelectTask,
    onBackToWorkspace,
    manualRefresh,
  ]);

  return (
    <div className="relative flex h-full flex-col">
      <BoardKeyLegend />
      <div
        className="flex shrink-0 items-center gap-2 px-3 pt-3"
        data-testid="board-header"
      >
        <BoardViewSwitch
          choices={viewChoices}
          selectedKey={boardViewKey(view)}
          onSelect={selectView}
        />
        <div className="relative ml-auto w-56">
          <Search
            className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <input
            ref={filterRef}
            type="text"
            data-testid="board-filter"
            aria-label="Filter tasks"
            placeholder="Filter tasks…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              // Esc clears the filter, then a second Esc leaves the field
              // (back to the board's keys). Enter returns to the board keys.
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                if (query) setQuery("");
                else event.currentTarget.blur();
              } else if (event.key === "Enter") {
                event.preventDefault();
                event.currentTarget.blur();
              }
            }}
            spellCheck={false}
            className="h-8 w-full rounded-lg border border-input bg-background pl-8 pr-7 text-[13px] text-foreground transition-colors duration-[120ms] ease-out placeholder:text-muted-foreground/70 focus-visible:border-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          />
          {query && (
            <button
              type="button"
              data-testid="board-filter-clear"
              aria-label="Clear filter"
              title="Clear (Esc)"
              onClick={() => {
                setQuery("");
                filterRef.current?.focus();
              }}
              className="absolute right-1.5 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <X className="h-3 w-3" aria-hidden />
            </button>
          )}
        </div>
      </div>
      {filtering &&
        columns.every(
          (column) => visibleGroupsForColumn(column, showArchived).length === 0,
        ) && (
          <p
            data-testid="board-filter-empty"
            className="px-3 pt-2 text-[13px] text-muted-foreground"
          >
            No tasks match "{query.trim()}".
          </p>
        )}
      <DndContext
        sensors={sensors}
        collisionDetection={columnCollisionDetection}
        measuring={boardMeasuring}
        accessibility={{
          announcements,
          screenReaderInstructions: {
            draggable:
              "Drag with a pointer to move this task to another column; Escape cancels. From the keyboard, arrow keys select a card and s, r, x, d, e start, move, finish, drop or archive it.",
          },
        }}
        onDragStart={handleDragStart}
        onDragEnd={handleDragEnd}
        onDragCancel={handleDragCancel}
      >
        <div
          ref={columnsRowRef}
          className="flex min-h-0 flex-1 gap-3 overflow-x-auto p-3 [justify-content:safe_center]"
          data-testid="board-columns"
        >
          {columns.map((column) => (
            <BoardColumn
              key={columnId(column)}
              column={column}
              presence={presence}
              onSelectTask={handleSelectTask}
              showArchived={showArchived}
              onToggleArchived={() => setShowArchived((prev) => !prev)}
              selectedTaskId={selectedTaskId}
              unreadTaskIds={unreadTaskIds}
              collapsedGroups={collapsedGroups}
              onToggleGroup={(groupId) =>
                toggleGroup(columnId(column), groupId)
              }
              dragTask={activeTask}
              collapsed={effectiveCollapsedColumns.has(columnId(column))}
              onToggleCollapse={() => toggleColumn(columnId(column))}
              onAutoExpandPeek={() => autoExpandPeek(columnId(column))}
              lineageIndex={lineageIndex}
              collapsedLineageParents={collapsedLineageParents}
              onToggleLineageChildren={toggleLineageChildren}
              pinnedUsageTaskIds={pinnedUsageTaskIds}
              dropStageId={dropStageFor(column)}
            />
          ))}
        </div>
        {/* dnd-kit's canonical drag preview, portaled out of every column's
          overflow scroller so it is never clipped and never stretches a
          scroll container (the in-flow card just dims; see TaskCard.tsx). */}
        {createPortal(
          <DragOverlay>
            {activeTask ? (
              <TaskCard
                overlay
                task={activeTask}
                presence={presence[activeTask.id]}
                unread={unreadTaskIds.has(activeTask.id)}
              />
            ) : null}
          </DragOverlay>,
          document.body,
        )}
      </DndContext>
      <MoveToDialog
        taskId={moveTo?.taskId ?? null}
        {...(moveTo?.preselect ? { preselect: moveTo.preselect } : {})}
        onCancel={() => setMoveTo(null)}
        onConfirm={confirmMoveTo}
      />
    </div>
  );
}
