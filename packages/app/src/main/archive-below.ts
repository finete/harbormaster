// Which tasks below an archived task go with it (docs/task-trees.md decision
// 12). Every one not yet archived does, except the ones that stay on the
// board (`keep`: the active tasks when "Also archive" is unticked, else the
// ones whose agent could not be stopped) and every ancestor of those up to
// the archived task, so no kept task is left nested under an archived one.

export interface TaskBelow {
  id: string;
  parentTaskId?: string;
  archivedAt?: string;
}

export function tasksToArchiveBelow<T extends TaskBelow>(
  rootId: string,
  descendants: readonly T[],
  keep: Iterable<string>,
): T[] {
  const byId = new Map(descendants.map((task) => [task.id, task]));
  const kept = new Set<string>();
  for (const id of keep) {
    let current = byId.get(id);
    while (current && current.id !== rootId && !kept.has(current.id)) {
      kept.add(current.id);
      current = current.parentTaskId
        ? byId.get(current.parentTaskId)
        : undefined;
    }
  }
  return descendants.filter((task) => !kept.has(task.id) && !task.archivedAt);
}
