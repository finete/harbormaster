// Engine: what each automation last did, folded from the audit log for the
// Automations page (docs/rules-page.md decision 13). Pure: the manager reads the
// window from AuditLogAccess and hands the entries in.

import type {
  AuditEntry,
  AutomationActivity,
} from "../../contracts/automations.js";

/** Days of audit log the Automations page summarizes. */
export const AUTOMATION_ACTIVITY_WINDOW_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The start of the activity window ending at `now`, as an ISO time. */
export function automationActivitySince(now: Date, windowDays: number): string {
  return new Date(now.getTime() - windowDays * DAY_MS).toISOString();
}

/** Map key of an automation's activity: automations-dir-relative file + automation id. */
export function automationActivityKey(file: string, ruleId: string): string {
  return `${file}\u0000${ruleId}`;
}

/**
 * Per `(file, ruleId)` (see `automationActivityKey`): the latest audited action's
 * time, outcome, detail and task, plus how many actions the rule had in the
 * window `[now - windowDays, now]`. Events and warnings are ignored; entries
 * outside the window (or with an unparsable time) do not count. Ties on
 * time go to the later entry in log order.
 */
export function foldAutomationActivity(
  entries: readonly AuditEntry[],
  now: Date,
  windowDays: number,
): Map<string, AutomationActivity> {
  const end = now.getTime();
  const start = end - windowDays * DAY_MS;
  const activity = new Map<string, AutomationActivity>();
  for (const entry of entries) {
    if (entry.kind !== "action") continue;
    const at = Date.parse(entry.at);
    if (!Number.isFinite(at) || at < start || at > end) continue;
    const key = automationActivityKey(entry.file, entry.ruleId);
    const previous = activity.get(key);
    const count = (previous?.count ?? 0) + 1;
    if (previous && Date.parse(previous.lastAt) > at) {
      previous.count = count;
      continue;
    }
    activity.set(key, {
      lastAt: entry.at,
      lastOutcome: entry.outcome,
      ...(entry.detail !== undefined ? { lastDetail: entry.detail } : {}),
      ...(entry.taskId !== undefined ? { lastTaskId: entry.taskId } : {}),
      count,
    });
  }
  return activity;
}
