import type { JSX, ReactNode } from "react";
import { SidebarRevealButton } from "./SidebarReveal";
import { TaskWorkspace } from "./TaskWorkspace";

/**
 * Main area of the workspace view: holds one `TaskWorkspace` (dockview
 * instance) per task that has ever been focused, lazily created and never
 * torn down, so switching between tasks (or to the board and back) does not
 * kill running terminal sessions. Only the focused task's workspace is
 * visible; the rest are `display: none` but stay mounted.
 *
 * `openedTaskIds` is owned by `App.tsx` (not computed here) because the
 * takeover guard needs the same "has this task's pane already been opened by
 * this app" answer before it decides whether live presence needs a dialog.
 */
export function WorkspaceView({
  focusedTaskId,
  visible = true,
  openedTaskIds,
  onCloseTask,
  onOpenCatchUpSettings,
  composer = null,
}: {
  focusedTaskId: string;
  /** The workspace view is on screen with no dialog over it (focus may move into the focused task's workspace). */
  visible?: boolean;
  openedTaskIds: ReadonlySet<string>;
  onCloseTask: (taskId: string) => void;
  onOpenCatchUpSettings: () => void;
  /**
   * The new-task composer while the draft row is focused. It takes the whole
   * pane (flat, no overlay); `focusedTaskId` is "" then, so every task
   * workspace is hidden but stays mounted.
   */
  composer?: ReactNode;
}): JSX.Element {
  // No task header on screen (composer, empty state): the hidden sidebar's
  // "Show sidebar" button floats in the corner instead.
  const floatingReveal = (composer || !openedTaskIds.has(focusedTaskId)) && (
    <SidebarRevealButton className="absolute left-2 top-2.5 z-20" />
  );
  if (openedTaskIds.size === 0) {
    if (composer) {
      return (
        <div data-testid="workspace-main" className="relative h-full flex-1">
          {floatingReveal}
          {composer}
        </div>
      );
    }
    return (
      <div data-testid="workspace-main" className="relative h-full flex-1">
        {floatingReveal}
        <div
          data-testid="workspace-empty-hint"
          className="flex h-full items-center justify-center text-sm text-muted-foreground"
        >
          No task selected — create or pick a task from the sidebar.
        </div>
      </div>
    );
  }

  return (
    <div data-testid="workspace-main" className="relative h-full flex-1">
      {Array.from(openedTaskIds).map((taskId) => (
        <div
          key={taskId}
          data-testid={`task-workspace-${taskId}`}
          className="absolute inset-0 h-full w-full"
          style={{ display: taskId === focusedTaskId ? "block" : "none" }}
        >
          <TaskWorkspace
            taskId={taskId}
            active={visible && taskId === focusedTaskId}
            onCloseTask={onCloseTask}
            onOpenCatchUpSettings={onOpenCatchUpSettings}
          />
        </div>
      ))}
      {composer && <div className="absolute inset-0 z-10 flex">{composer}</div>}
      {floatingReveal}
    </div>
  );
}
