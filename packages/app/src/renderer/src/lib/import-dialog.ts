// The Import… dialog's open state: a tiny module-level bus (like confirm.ts)
// so the "+ New" menu and Settings → General open the one dialog the app
// shell hosts, without threading a prop through both.

type Listener = (open: boolean) => void;

let isOpen = false;
const listeners = new Set<Listener>();

export function openImportDialog(): void {
  setOpen(true);
}

export function closeImportDialog(): void {
  setOpen(false);
}

function setOpen(next: boolean): void {
  if (isOpen === next) return;
  isOpen = next;
  for (const listener of listeners) listener(next);
}

/**
 * "These tasks just came in" (the Import… dialog or the wizard step): the
 * app shows the board with them highlighted. Held until a subscriber takes
 * it, because the wizard finishes before the app is mounted.
 */
let pendingImported: string[] | undefined;
const importedListeners = new Set<(taskIds: string[]) => void>();

export function announceImported(taskIds: readonly string[]): void {
  if (taskIds.length === 0) return;
  const ids = [...taskIds];
  if (importedListeners.size === 0) {
    pendingImported = [...(pendingImported ?? []), ...ids];
    return;
  }
  for (const listener of importedListeners) listener(ids);
}

/** Whether an announcement is waiting for the app (the wizard skips its composer then). */
export function hasPendingImported(): boolean {
  return pendingImported !== undefined;
}

export function subscribeImported(
  listener: (taskIds: string[]) => void,
): () => void {
  importedListeners.add(listener);
  if (pendingImported) {
    const ids = pendingImported;
    pendingImported = undefined;
    listener(ids);
  }
  return () => {
    importedListeners.delete(listener);
  };
}

export function subscribeImportDialog(listener: Listener): () => void {
  listeners.add(listener);
  listener(isOpen);
  return () => {
    listeners.delete(listener);
  };
}
