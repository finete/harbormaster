// Renderer data layer over the narrow `window.harbormaster.core` IPC bridge
// (see /src/preload/api.ts and /src/main/index.ts). Replaces the old
// mock.ts: the board is now fetched from @harbormaster/core on mount and
// kept live via the "board-changed" push channel — no frontend reads or
// writes state files directly (see /docs/design-decisions.md "Core is
// headless").
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type {
  BoardColumn,
  BoardView,
  InboxItem,
  MessagingChangedPayload,
  PresenceBadge,
  PresenceChangedPayload,
  ReadyToLandEntry,
  Task,
  TaskMessage,
  TaskMessagingState,
  TaskPhase,
  TaskTypeDefinition,
} from "../../preload/api";
import { configValuesStore } from "./lib/config-values";
import {
  legacyNotificationsValue,
  NOTIFICATIONS_STORAGE_KEY,
  notificationsEnabled,
  notificationsMigration,
  notifyTransitionEvents,
} from "./lib/notifications";
import { createSharedStore } from "./lib/shared-store";
import { taskPhase } from "./lib/task-stage";
import { applyUnreadTransition, clearUnread } from "./lib/unread";

export type {
  BoardColumn,
  PresenceChangedPayload,
  PresenceSnapshot,
  Task,
  TaskPhase,
} from "../../preload/api";

/** One flattened sidebar row: a task plus the phase it currently sits in. */
export interface FlatTaskRow {
  task: Task;
  phase: TaskPhase;
}

/**
 * Every task of a board listing, in column order. The phase comes from the
 * task itself (`taskPhase`), not from the column: in a type's view the
 * columns are stages, and the sidebar / inbox / task verbs want the phase.
 */
export function flattenBoard(columns: BoardColumn[]): FlatTaskRow[] {
  return columns.flatMap((column) =>
    column.groups.flatMap((group) =>
      group.tasks.map((task) => ({ task, phase: taskPhase(task) })),
    ),
  );
}

/**
 * The one shared board subscription (see lib/shared-store.ts): fetched once
 * when the first `useBoard` caller mounts, then replaced wholesale on every
 * "board-changed" push (the core always sends the full column list, so there
 * is nothing to merge). Released when the last caller unmounts.
 */
const boardStore = createSharedStore<BoardColumn[]>([], (set) => {
  let pushed = false;
  void window.harbormaster.core.listBoard().then((cols) => {
    // A push that already landed is at least as fresh as this fetch.
    if (!pushed) set(cols);
  });
  return window.harbormaster.core.onBoardChanged((payload) => {
    pushed = true;
    set(payload.columns);
  });
});

/**
 * The one shared presence subscription to the ~5s main-process presence
 * poll (see /src/main/index.ts's `pollPresenceOnce`). Replaced wholesale on
 * every push (the main process always sends the full non-done-task map);
 * an unchanged push doesn't notify anyone.
 */
const presenceStore = createSharedStore<PresenceChangedPayload>({}, (set) =>
  window.harbormaster.core.onPresenceChanged((payload) => set(payload)),
);

/**
 * The one shared task-messaging subscription: awaiting-approval messages
 * plus derived per-task chip state, fetched once and then replaced wholesale
 * on every `core:messaging-changed` push (main dedupes unchanged payloads).
 */
const messagingStore = createSharedStore<MessagingChangedPayload>(
  { approvals: [], states: [] },
  (set) => {
    let pushed = false;
    const { core } = window.harbormaster;
    void Promise.all([core.listPendingApprovals(), core.getMessagingStates()])
      .then(([approvals, states]) => {
        // A push that already landed is at least as fresh as this fetch.
        if (!pushed) set({ approvals, states });
      })
      .catch((error: unknown) => {
        console.error("messaging fetch failed:", error);
      });
    return core.onMessagingChanged((payload) => {
      pushed = true;
      set(payload);
    });
  },
);

/** How often the inbox stores re-read core even without a push (snoozes expiring, rule retries). */
const INBOX_POLL_MS = 60_000;

/**
 * Persisted inbox items (rule `inbox` actions; docs/release-plan.md
 * "Inbox"): fetched on first use, re-read on every `core:inbox-changed`
 * push and once a minute (core hides snoozed items until their time).
 */
const inboxItemsStore = createSharedStore<InboxItem[]>([], (set) => {
  const { core } = window.harbormaster;
  const load = (): void => {
    void core
      .listInbox()
      .then(set)
      .catch((error: unknown) => {
        console.error("inbox fetch failed:", error);
      });
  };
  load();
  const unsubscribe = core.onInboxChanged(load);
  const timer = setInterval(load, INBOX_POLL_MS);
  return () => {
    unsubscribe();
    clearInterval(timer);
  };
});

/**
 * Tasks a rule could not land ("deployed and ready to land"): re-read when
 * the board changes, after every refresh warning, and once a minute.
 */
const readyToLandStore = createSharedStore<ReadyToLandEntry[]>([], (set) => {
  const { core } = window.harbormaster;
  const load = (): void => {
    void core
      .listReadyToLand()
      .then(set)
      .catch(() => {});
  };
  load();
  const offBoard = core.onBoardChanged(load);
  const offWarning = core.onRefreshWarning(load);
  const timer = setInterval(load, INBOX_POLL_MS);
  return () => {
    offBoard();
    offWarning();
    clearInterval(timer);
  };
});

/** Persisted inbox items, newest pushes first (shared across every caller). */
export function useInboxItems(): readonly InboxItem[] {
  return useSyncExternalStore(
    inboxItemsStore.subscribe,
    inboxItemsStore.getSnapshot,
  );
}

/** Tasks waiting to be marked Done after a refused auto-landing. */
export function useReadyToLand(): readonly ReadyToLandEntry[] {
  return useSyncExternalStore(
    readyToLandStore.subscribe,
    readyToLandStore.getSnapshot,
  );
}

/** Subscribes to the live board (shared across every caller). */
export function useBoard(): BoardColumn[] {
  return useSyncExternalStore(boardStore.subscribe, boardStore.getSnapshot);
}

/**
 * The board for one view. All tasks is the shared board store (every other
 * surface reads it); a type's view is fetched with `listBoard(view)` and
 * re-fetched whenever the shared board changes (a push means some task
 * moved), keeping the last listing on screen while it reloads.
 */
export function useBoardView(view: BoardView): BoardColumn[] {
  const all = useBoard();
  const viewKey = view.kind === "all" ? "all" : `type:${view.typeId}`;
  const [loaded, setLoaded] = useState<{
    key: string;
    columns: BoardColumn[];
  } | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `all` is the re-fetch trigger (a new snapshot = the board changed); `view` is captured by `viewKey`.
  useEffect(() => {
    if (view.kind === "all") return;
    let cancelled = false;
    void window.harbormaster.core
      .listBoard(view)
      .then((columns) => {
        if (!cancelled) setLoaded({ key: viewKey, columns });
      })
      .catch((error: unknown) => {
        console.error("board view fetch failed:", error);
      });
    return () => {
      cancelled = true;
    };
  }, [viewKey, all]);
  if (view.kind === "all") return all;
  return loaded?.key === viewKey ? loaded.columns : EMPTY_COLUMNS;
}

const EMPTY_COLUMNS: BoardColumn[] = [];

/**
 * Every loaded task type (built-in first, then user types): fetched on first
 * use and re-read on a board or config change (type files are automations
 * files; core re-reads them on the same refresh).
 */
const taskTypesStore = createSharedStore<TaskTypeDefinition[]>([], (set) => {
  const { core } = window.harbormaster;
  const load = (): void => {
    void core
      .listTaskTypes()
      .then(set)
      .catch((error: unknown) => {
        console.error("task types fetch failed:", error);
      });
  };
  load();
  const offBoard = core.onBoardChanged(load);
  const offConfig = core.onConfigChanged(load);
  return () => {
    offBoard();
    offConfig();
  };
});

/** The loaded task types (shared across every caller); empty until the first fetch lands. */
export function useTaskTypes(): readonly TaskTypeDefinition[] {
  return useSyncExternalStore(
    taskTypesStore.subscribe,
    taskTypesStore.getSnapshot,
  );
}

/** Subscribes to the live presence map (shared across every caller). */
export function usePresenceMap(): PresenceChangedPayload {
  return useSyncExternalStore(
    presenceStore.subscribe,
    presenceStore.getSnapshot,
  );
}

/** One task's last pushed presence, without subscribing. */
export function presenceNow(taskId: string): PresenceBadge | undefined {
  return presenceStore.getSnapshot()[taskId];
}

/** Messages awaiting the user's approval, oldest first (shared across every caller). */
export function useApprovals(): readonly TaskMessage[] {
  const payload = useSyncExternalStore(
    messagingStore.subscribe,
    messagingStore.getSnapshot,
  );
  return payload.approvals;
}

/** Derived messaging chip state by task id (shared across every caller); tasks with nothing to report are absent. */
export function useMessagingStates(): ReadonlyMap<string, TaskMessagingState> {
  const payload = useSyncExternalStore(
    messagingStore.subscribe,
    messagingStore.getSnapshot,
  );
  return useMemo(
    () => new Map(payload.states.map((state) => [state.taskId, state])),
    [payload.states],
  );
}

/**
 * Manual "refresh now": invokes the same `core:refresh` command main's 30s
 * automation loop runs (PR status + movers + archive sweep; warnings are
 * pushed through the shared refresh-warning channel). `busy` stays set for
 * at least a beat so the spinner is visible even for an instant refresh.
 */
/**
 * Session-local "finished while you weren't looking" tracking (Orca polish
 * item 7): subscribes to the same ~5s presence push `usePresenceMap` does,
 * folding each push through the pure transition rule in `lib/unread.ts`.
 * Each caller keeps its own unread Set (sidebar rows and board cards don't
 * fight over one state), but all ride the single shared presence store.
 * Never persisted "-" a fresh launch starts clean.
 */
export function useUnreadTaskIds(
  focusedTaskId: string | null,
): ReadonlySet<string> {
  const [unread, setUnread] = useState<ReadonlySet<string>>(() => new Set());
  const previousRef = useRef<PresenceChangedPayload>({});
  const focusedTaskIdRef = useRef(focusedTaskId);
  focusedTaskIdRef.current = focusedTaskId;
  const windowFocusedRef = useRef(
    typeof document === "undefined" ? true : document.hasFocus(),
  );

  useEffect(() => {
    function onFocus(): void {
      windowFocusedRef.current = true;
      const current = focusedTaskIdRef.current;
      if (current) setUnread((prev) => clearUnread(prev, current));
    }
    function onBlur(): void {
      windowFocusedRef.current = false;
    }
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  useEffect(() => {
    // Rides the shared presence store (one IPC subscription app-wide); it
    // only notifies on a *changed* push, so an idle 5s poll costs nothing.
    // Baseline = whatever the shared store already holds, so a late mount
    // doesn't treat already-blocked tasks as fresh transitions.
    previousRef.current = presenceStore.getSnapshot();
    const unsubscribe = presenceStore.subscribe(() => {
      const payload = presenceStore.getSnapshot();
      // Capture the pre-push snapshot *before* touching the ref: React's
      // `setUnread` updater below can run after this callback returns
      // (it isn't a React-originated event, so updates aren't
      // synchronously flushed), and by then `previousRef.current =
      // payload` would already have overwritten it "-" comparing the new
      // push against itself and never seeing a transition.
      const previous = previousRef.current;
      previousRef.current = payload;
      const focused = focusedTaskIdRef.current;
      setUnread((current) =>
        applyUnreadTransition(current, {
          previous,
          next: payload,
          focusedTaskId: focused,
          windowFocused: windowFocusedRef.current,
        }),
      );
    });
    return unsubscribe;
  }, []);

  // The task that just gained focus is, by definition, being looked at now.
  useEffect(() => {
    if (!focusedTaskId) return;
    setUnread((current) => clearUnread(current, focusedTaskId));
  }, [focusedTaskId]);

  return unread;
}

/**
 * OS-notification half of the "finished while you weren't looking" feature
 * (daily-driver switch, task B): a separate listener on the same shared
 * ~5s presence store `useUnreadTaskIds` watches, folding each push
 * through `notifyTransitionEvents` (lib/notifications.ts "- the exact same
 * transition edges the unread dot lights up on) and calling `app.notify`
 * for each. Deliberately a separate listener rather than a callback
 * threaded through `useUnreadTaskIds`, matching that hook's own
 * self-contained pattern "- callers never fight over shared subscription
 * state. Call once (e.g. from App.tsx), not per sidebar row/board card.
 */
export function useTaskNotifications(
  focusedTaskId: string | null,
  getTaskTitle: (taskId: string) => string,
): void {
  const previousRef = useRef<PresenceChangedPayload>({});
  const focusedTaskIdRef = useRef(focusedTaskId);
  focusedTaskIdRef.current = focusedTaskId;
  const windowFocusedRef = useRef(
    typeof document === "undefined" ? true : document.hasFocus(),
  );
  const getTaskTitleRef = useRef(getTaskTitle);
  getTaskTitleRef.current = getTaskTitle;

  useEffect(() => {
    function onFocus(): void {
      windowFocusedRef.current = true;
    }
    function onBlur(): void {
      windowFocusedRef.current = false;
    }
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  // The `notifications.enabled` setting (docs/settings.md S11), live; and
  // the one-time migration of the retired localStorage escape hatch once
  // the first settings read lands.
  useEffect(() => {
    let migrated = false;
    const migrate = (): void => {
      const config = configValuesStore.getSnapshot();
      if (migrated || !config) return;
      migrated = true;
      const storage = safeLocalStorage();
      const decision = notificationsMigration(
        legacyNotificationsValue(storage),
        config.explicit.includes("notifications.enabled"),
      );
      const clear = (): void => {
        try {
          storage?.removeItem(NOTIFICATIONS_STORAGE_KEY);
        } catch {
          // best effort
        }
      };
      if (decision.writeOff) {
        window.harbormaster.core
          .updateSettings({ "notifications.enabled": false })
          .then(clear)
          .catch(() => {
            // Keep the legacy value; the next launch tries again.
          });
      } else if (decision.clearLegacy) {
        clear();
      }
    };
    const unsubscribe = configValuesStore.subscribe(migrate);
    migrate();
    return unsubscribe;
  }, []);

  useEffect(() => {
    previousRef.current = presenceStore.getSnapshot();
    const unsubscribe = presenceStore.subscribe(() => {
      const payload = presenceStore.getSnapshot();
      const previous = previousRef.current;
      previousRef.current = payload;
      const config = configValuesStore.getSnapshot();
      const enabled = notificationsEnabled(
        {
          value: config?.values["notifications.enabled"],
          configured:
            config?.explicit.includes("notifications.enabled") ?? false,
        },
        legacyNotificationsValue(safeLocalStorage()),
      );
      if (!enabled) return;
      const events = notifyTransitionEvents({
        previous,
        next: payload,
        focusedTaskId: focusedTaskIdRef.current,
        windowFocused: windowFocusedRef.current,
      });
      for (const event of events) {
        void window.harbormaster.app.notify({
          taskId: event.taskId,
          title: getTaskTitleRef.current(event.taskId),
          body: event.body,
        });
      }
    });
    return unsubscribe;
  }, []);
}

function safeLocalStorage(): Storage | undefined {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

export function useManualRefresh(): { busy: boolean; refresh: () => void } {
  const [busy, setBusy] = useState(false);
  const refresh = useCallback(() => {
    if (busy) return;
    setBusy(true);
    const minimum = new Promise((resolve) => setTimeout(resolve, 400));
    void Promise.allSettled([window.harbormaster.core.refresh(), minimum]).then(
      () => setBusy(false),
    );
  }, [busy]);
  return { busy, refresh };
}

/** What the connectivity banner should render; "hidden" renders nothing (the common, healthy case). */
export type ConnectivityBannerState =
  | "hidden"
  | "offline"
  | "reconnecting"
  | "restored";

/**
 * Drives the one neutral offline banner (see ConnectivityBanner.tsx): the
 * main process's offline/reconnecting/restored push channel is the source
 * of truth (it is the one that actually talked, or failed to talk, to gh),
 * but the renderer's own `window` online/offline events are layered on top
 * as a fast local hint so the banner appears the instant the OS reports no
 * network, without waiting for the next ~10s offline-poll tick. "restored"
 * auto-hides itself after a few seconds; every other visible state stays
 * until main says otherwise.
 */
export function useConnectivity(): ConnectivityBannerState {
  const [mainState, setMainState] = useState<
    "online" | "offline" | "reconnecting" | "restored"
  >("online");
  const [localOffline, setLocalOffline] = useState(() =>
    typeof navigator === "undefined" ? false : !navigator.onLine,
  );
  const [restoredHidden, setRestoredHidden] = useState(false);

  useEffect(
    () =>
      window.harbormaster.core.onConnectivityChanged((state) => {
        setMainState(state);
        if (state === "restored") setRestoredHidden(false);
      }),
    [],
  );

  useEffect(() => {
    const onOffline = (): void => setLocalOffline(true);
    const onOnline = (): void => setLocalOffline(false);
    window.addEventListener("offline", onOffline);
    window.addEventListener("online", onOnline);
    return () => {
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("online", onOnline);
    };
  }, []);

  useEffect(() => {
    if (mainState !== "restored") return;
    const timer = window.setTimeout(() => setRestoredHidden(true), 3_000);
    return () => window.clearTimeout(timer);
  }, [mainState]);

  if (mainState === "restored") {
    return restoredHidden ? "hidden" : "restored";
  }
  if (mainState === "reconnecting") return "reconnecting";
  if (mainState === "offline" || localOffline) return "offline";
  return "hidden";
}
