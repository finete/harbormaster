// The Resume… picker's open state and its result channel (docs/import.md R4):
// a tiny module-level bus like import-dialog.ts, so "+ New task ▾" opens the
// one dialog the app shell hosts, and a picked session reaches the shell's
// `selectTask` (the takeover-offer guard applies, AGENTS.md "Attachment
// safety") without threading a prop through the menu.

type Listener = (open: boolean) => void;

let isOpen = false;
const listeners = new Set<Listener>();

function setOpen(next: boolean): void {
  if (isOpen === next) return;
  isOpen = next;
  for (const listener of listeners) listener(next);
}

export function openResumeDialog(): void {
  setOpen(true);
}

export function closeResumeDialog(): void {
  setOpen(false);
}

export function subscribeResumeDialog(listener: Listener): () => void {
  listeners.add(listener);
  listener(isOpen);
  return () => {
    listeners.delete(listener);
  };
}

type ResumedListener = (taskId: string) => void;
const resumedListeners = new Set<ResumedListener>();

/** A conversation was resumed (or already was a task): the shell opens and focuses it. */
export function announceResumed(taskId: string): void {
  for (const listener of resumedListeners) listener(taskId);
}

export function subscribeResumed(listener: ResumedListener): () => void {
  resumedListeners.add(listener);
  return () => {
    resumedListeners.delete(listener);
  };
}
