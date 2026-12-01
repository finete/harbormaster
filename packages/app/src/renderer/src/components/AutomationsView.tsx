// The Automations page (docs/automations.md "UI", docs/rules-page.md): a
// read-only view of the automations engine, a top-level view like the inbox
// (sidebar Automations row or Cmd/Ctrl+Shift+R; the sidebar stays). Top
// bar: Automations | Activity tabs, the Automations on/off switch
// (`setAutomationsEnabled`) and the Edit split button
// (AutomationsEditButton.tsx: Edit in chat, or open the automations folder
// in an app). The Automations tab is the tiles (one per type), General and
// the unloaded legacy files, or, drilled into a type, its starts-with
// chips, stage flow and automations (components/AutomationsList.tsx), with
// the selected automation in a non-modal sheet (AutomationSheet.tsx); the
// Activity tab is the audit log (AutomationsActivity.tsx). Data:
// `listAutomations()` on open and on every refresh tick (main's
// `core:refreshed` push); nothing else. The page's drill-in, selection, tab
// and filters live in App (`AutomationsPageMemory`) so they survive leaving
// and reopening the page within the session.
import { Workflow } from "lucide-react";
import type { JSX } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AuditEntry, AutomationsListing } from "../../../preload/api";
import { flattenBoard, useBoard } from "../core-client";
import {
  type ActivityFilter,
  type AutomationKey,
  automationKeyString,
  type automationsEditRequest,
  findAutomation,
  moveAutomationSelection,
  parseAutomationKey,
  sinceDaysAgo,
  typeOfFile,
  visibleOrder,
} from "../lib/automations-format";
import { isTypingTarget } from "../lib/keyboard-guard";
import { defaultOpenInApp } from "../lib/open-in";
import { useNow } from "../lib/use-now";
import {
  openPathIn,
  useLastOpenInAppId,
  useOpenInApps,
} from "../lib/use-open-in";
import { cn } from "../lib/utils";
import { describeThrown, pushToast } from "../toast";
import {
  AUTOMATION_SHEET_MENU_OWNER,
  AutomationSheet,
} from "./AutomationSheet";
import { AutomationsActivity } from "./AutomationsActivity";
import { AutomationsEditButton } from "./AutomationsEditButton";
import { AutomationsList } from "./AutomationsList";
import { SidebarRevealButton } from "./SidebarReveal";
import { Kbd } from "./ui/kbd";
import { Segmented } from "./ui/segmented";

export type AutomationsTab = "automations" | "activity";

/** What the page remembers across leaving and reopening it (App owns it). */
export interface AutomationsPageMemory {
  tab: AutomationsTab;
  /** The drilled-in type's id; `null` = the top level (tiles, General). */
  drill: string | null;
  selected: AutomationKey | null;
  filter: ActivityFilter;
  showEvents: boolean;
}

export const INITIAL_AUTOMATIONS_PAGE: AutomationsPageMemory = {
  tab: "automations",
  drill: null,
  selected: null,
  filter: {},
  showEvents: false,
};

const ACTIVITY_LIMIT = 5000;

export function AutomationsView({
  active,
  memory,
  onMemoryChange,
  onOpenTask,
  onBack,
  onEditInChat,
}: {
  /** The page is showing and no dialog is up: keys are live. */
  active: boolean;
  memory: AutomationsPageMemory;
  onMemoryChange: (
    update: (memory: AutomationsPageMemory) => AutomationsPageMemory,
  ) => void;
  onOpenTask: (taskId: string) => void;
  /** Esc with no sheet open and no type open: back to the previous view. */
  onBack: () => void;
  /** "Edit in chat": open the New task composer with this prefill. */
  onEditInChat: (request: ReturnType<typeof automationsEditRequest>) => void;
}): JSX.Element {
  const now = useNow();
  const [listing, setListing] = useState<AutomationsListing | null>(null);
  const [revision, setRevision] = useState(0);
  const [activity, setActivity] = useState<AuditEntry[] | null>(null);
  const apps = useOpenInApps();
  const lastAppId = useLastOpenInAppId();
  const columns = useBoard();

  const load = useCallback(() => {
    void window.harbormaster.core
      .listAutomations()
      .then((next) => {
        setListing(next);
        setRevision((count) => count + 1);
      })
      .catch((error: unknown) =>
        pushToast(`Could not read the automations: ${describeThrown(error)}`),
      );
  }, []);

  // On open, and on every refresh tick.
  useEffect(() => {
    load();
    return window.harbormaster.core.onRefreshed(load);
  }, [load]);

  // The Activity tab's window, re-read with the listing.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `revision` is a re-read trigger.
  useEffect(() => {
    if (memory.tab !== "activity") return;
    let cancelled = false;
    const days = listing?.activityWindowDays ?? 30;
    void window.harbormaster.core
      .listEvents({
        since: sinceDaysAgo(Date.now(), days),
        limit: ACTIVITY_LIMIT,
      })
      .then((entries) => {
        if (!cancelled) setActivity(entries);
      })
      .catch(() => {
        if (!cancelled) setActivity([]);
      });
    return () => {
      cancelled = true;
    };
  }, [memory.tab, revision]);

  const tasks = useMemo(() => {
    const titles = new Map<string, string>();
    for (const { task } of flattenBoard(columns))
      titles.set(task.id, task.title);
    return titles;
  }, [columns]);
  const taskTitle = useCallback((taskId: string) => tasks.get(taskId), [tasks]);

  // A drilled type that no longer loads falls back to the top level.
  const drill =
    listing && memory.drill
      ? listing.types.some((entry) => entry.type.id === memory.drill)
        ? memory.drill
        : null
      : null;
  const order = useMemo(
    () => (listing ? visibleOrder(listing, drill) : []),
    [listing, drill],
  );
  const selectedKey = memory.selected
    ? automationKeyString(memory.selected)
    : null;
  const selectedEntry = listing
    ? findAutomation(listing, memory.selected)
    : undefined;
  const selectedFile = selectedEntry?.file;
  const selectedAutomation = selectedEntry?.automation;
  const folder = listing?.dir || undefined;

  const openWithDefault = useCallback(
    (path: string) => {
      const app = defaultOpenInApp(apps, lastAppId);
      if (!app) {
        pushToast("No app to open it in");
        return;
      }
      void openPathIn(path, app);
    },
    [apps, lastAppId],
  );

  const select = useCallback(
    (key: AutomationKey | null) =>
      onMemoryChange((current) => ({ ...current, selected: key })),
    [onMemoryChange],
  );
  const setTab = useCallback(
    (tab: AutomationsTab) => onMemoryChange((current) => ({ ...current, tab })),
    [onMemoryChange],
  );
  const setDrill = useCallback(
    (typeId: string | null) =>
      onMemoryChange((current) => ({
        ...current,
        drill: typeId,
        selected: null,
      })),
    [onMemoryChange],
  );
  /** Show an automation: drill into its type (or the top level for General), select it. */
  const showAutomation = useCallback(
    (key: AutomationKey) => {
      const found = listing ? findAutomation(listing, key) : undefined;
      onMemoryChange((current) => ({
        ...current,
        tab: "automations",
        drill: found ? typeOfFile(found.file) : current.drill,
        selected: key,
      }));
    },
    [listing, onMemoryChange],
  );

  const setEnabled = useCallback(
    (enabled: boolean) => {
      setListing((current) => (current ? { ...current, enabled } : current));
      void window.harbormaster.core
        .setAutomationsEnabled(enabled)
        .catch((error: unknown) =>
          pushToast(
            `Could not turn automations ${enabled ? "on" : "off"}: ${describeThrown(error)}`,
          ),
        )
        .finally(load);
    },
    [load],
  );

  const restoreDefaults = useCallback(() => {
    void window.harbormaster.onboarding
      .ensureDefaultAutomations()
      .catch((error: unknown) =>
        pushToast(
          `Could not restore the default automations: ${describeThrown(error)}`,
        ),
      )
      .finally(load);
  }, [load]);

  useEffect(() => {
    if (!active) return;
    function onKeyDown(event: KeyboardEvent): void {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.defaultPrevented) return;
      if (document.querySelector("[data-radix-popper-content-wrapper]")) {
        return;
      }
      if (event.key === "Escape") {
        if (isTypingTarget(event.target)) {
          (event.target as HTMLElement).blur();
          return;
        }
        event.preventDefault();
        if (memory.tab === "automations" && memory.selected) select(null);
        else if (memory.tab === "automations" && drill) setDrill(null);
        else onBack();
        return;
      }
      if (isTypingTarget(event.target)) return;
      if (memory.tab !== "automations") return;
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.preventDefault();
      const next = moveAutomationSelection(
        order,
        selectedKey,
        event.key === "ArrowDown" ? 1 : -1,
      );
      if (!next) return;
      select(parseAutomationKey(next));
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    active,
    memory.tab,
    memory.selected,
    drill,
    order,
    selectedKey,
    select,
    setDrill,
    onBack,
  ]);

  // Click outside closes the sheet (docs/rules-page.md #10): a pointerdown
  // anywhere but the sheet or an automation row (rows swap it in place). The
  // sheet's own Open-in menu is portaled out of it, so it is recognised by
  // its `data-menu-owner`; while that menu is open, an outside click only
  // dismisses the menu.
  const sheetRef = useRef<HTMLElement>(null);
  const sheetOpen = Boolean(selectedAutomation && selectedFile);
  useEffect(() => {
    if (!active || memory.tab !== "automations" || !sheetOpen) return;
    const ownMenu = `[data-menu-owner="${AUTOMATION_SHEET_MENU_OWNER}"]`;
    function onPointerDown(event: PointerEvent): void {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (sheetRef.current?.contains(target)) return;
      if (document.querySelector(ownMenu)) return;
      const element = target instanceof Element ? target : target.parentElement;
      if (element?.closest('[data-testid^="automation-row-"]')) return;
      select(null);
    }
    document.addEventListener("pointerdown", onPointerDown, true);
    return () =>
      document.removeEventListener("pointerdown", onPointerDown, true);
  }, [active, memory.tab, sheetOpen, select]);

  // Keep the selected row in view as ↑/↓ move it.
  useEffect(() => {
    if (!selectedKey) return;
    document
      .querySelector(`[data-automation-key="${CSS.escape(selectedKey)}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [selectedKey]);

  const enabled = listing?.enabled ?? true;
  return (
    <div
      data-testid="automations-view"
      data-tab={memory.tab}
      data-drill={drill ?? undefined}
      className="flex h-full min-w-0 flex-1 flex-col outline-none"
    >
      <header className="flex h-11 shrink-0 items-center gap-2 border-b border-border bg-card px-3">
        <SidebarRevealButton />
        <Workflow className="h-4 w-4 text-foreground" aria-hidden />
        <span className="text-sm font-medium" data-testid="automations-title">
          Automations
        </span>
        <Segmented
          ariaLabel="Automations tabs"
          size="sm"
          className="ml-2"
          value={memory.tab}
          onValueChange={setTab}
          options={[
            {
              value: "automations",
              label: "Automations",
              testId: "automations-tab-automations",
            },
            {
              value: "activity",
              label: "Activity",
              testId: "automations-tab-activity",
            },
          ]}
        />
        <div className="ml-auto flex items-center gap-3">
          <span className="hidden text-[11px] text-muted-foreground lg:inline">
            <Kbd>↑</Kbd>/<Kbd>↓</Kbd> move · <Kbd>Esc</Kbd> close
          </span>
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            Automations {enabled ? "on" : "off"}
            <button
              type="button"
              role="switch"
              aria-checked={enabled}
              aria-label="Automations on/off"
              data-testid="automations-enabled-switch"
              disabled={!listing}
              title={
                enabled
                  ? "Automations are on: turn them off"
                  : "Automations are off: turn them on"
              }
              onClick={() => setEnabled(!enabled)}
              className={cn(
                "relative h-4 w-7 shrink-0 rounded-full border transition-colors duration-[120ms] ease-out disabled:opacity-50",
                enabled
                  ? "border-primary bg-primary"
                  : "border-border bg-muted",
              )}
            >
              <span
                className={cn(
                  "absolute top-1/2 h-3 w-3 -translate-y-1/2 rounded-full transition-[left] duration-[120ms] ease-out",
                  enabled
                    ? "left-[calc(100%-0.8125rem)] bg-primary-foreground"
                    : "left-px bg-muted-foreground",
                )}
              />
            </button>
          </label>
          <AutomationsEditButton folder={folder} onEditInChat={onEditInChat} />
        </div>
      </header>
      <div className="relative flex min-h-0 flex-1 flex-col">
        {memory.tab === "automations" ? (
          listing ? (
            <>
              <AutomationsList
                listing={listing}
                drill={drill}
                selected={selectedKey}
                now={now}
                onSelect={showAutomation}
                onOpenType={setDrill}
                onBack={() => setDrill(null)}
                onOpenFile={openWithDefault}
                onOpenFolder={
                  folder ? () => openWithDefault(folder) : undefined
                }
                onRestoreDefaults={restoreDefaults}
                onTurnOn={() => setEnabled(true)}
              />
              {selectedAutomation && selectedFile && (
                <AutomationSheet
                  key={selectedKey}
                  sheetRef={sheetRef}
                  automation={selectedAutomation}
                  path={selectedFile.path}
                  now={now}
                  revision={revision}
                  taskTitle={taskTitle}
                  onOpenTask={onOpenTask}
                  onClose={() => select(null)}
                  onViewAllActivity={(automation) =>
                    onMemoryChange((current) => ({
                      ...current,
                      tab: "activity",
                      filter: { automation },
                    }))
                  }
                />
              )}
            </>
          ) : null
        ) : (
          <AutomationsActivity
            entries={activity}
            listing={listing}
            filter={memory.filter}
            onFilterChange={(filter) =>
              onMemoryChange((current) => ({ ...current, filter }))
            }
            showEvents={memory.showEvents}
            onShowEventsChange={(showEvents) =>
              onMemoryChange((current) => ({ ...current, showEvents }))
            }
            now={now}
            taskTitle={taskTitle}
            onOpenTask={onOpenTask}
            onOpenAutomation={showAutomation}
          />
        )}
      </div>
    </div>
  );
}
