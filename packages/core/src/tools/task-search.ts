// Pure logic behind the `find_tasks` / `send_to_task` catalog tools (see
// /docs/task-messaging.md): result formatting, sender derivation and
// attachment-path resolution. No I/O: `catalog.ts` wires it to
// `findTasks` / `sendTaskMessage`.

import { isAbsolute, resolve } from "node:path";
import type {
  MessageSender,
  TaskSearchResult,
} from "../contracts/messaging.js";
import type { TaskTypeDefinition } from "../contracts/stages.js";
import {
  describePlacement,
  formatPlacement,
  type PlacedTask,
  placementDetails,
  type TaskPlacement,
} from "./task-placement.js";

/** Human label for a find result's run state (matches `subtask_status`'s wording). */
const RUN_LABELS: Record<TaskSearchResult["run"], string> = {
  running: "running",
  "your-move": "your move",
  queued: "queued",
  "not-running": "not running",
};

/**
 * One `find_tasks` match as the tool reports it: the search result without its
 * legacy `state` column, plus where the task sits (`type`, `stage` label,
 * `phase`, and the Done `ending`). `placement` is absent when the task could
 * not be read back.
 */
export type TaskSearchEntry = Omit<TaskSearchResult, "state"> &
  Partial<ReturnType<typeof placementDetails>> & { typeLabel?: string };

/** Attach each result's placement (looked up through `lookup`, e.g. `commands.getTask`) among the loaded `types`. */
export async function placeSearchResults(
  results: readonly TaskSearchResult[],
  lookup: (taskId: string) => Promise<PlacedTask | undefined>,
  types: readonly TaskTypeDefinition[],
): Promise<TaskSearchEntry[]> {
  return Promise.all(
    results.map(async (result): Promise<TaskSearchEntry> => {
      // The legacy `state` column is not reported: type / stage / phase say it.
      const base: Record<string, unknown> = { ...result };
      delete base.state;
      const rest = base as Omit<TaskSearchResult, "state">;
      const task = await lookup(result.id);
      if (!task) return rest;
      const placement = describePlacement(task, types);
      return {
        ...rest,
        typeLabel: placement.typeLabel,
        ...placementDetails(placement),
      };
    }),
  );
}

function placementOf(entry: TaskSearchEntry): TaskPlacement | undefined {
  if (!entry.type || !entry.stage || !entry.phase) return undefined;
  return {
    type: entry.type,
    typeLabel: entry.typeLabel ?? entry.type,
    stageId: entry.stageId ?? entry.stage,
    stage: entry.stage,
    phase: entry.phase,
    ...(entry.environment ? { environment: entry.environment } : {}),
    ...(entry.ending ? { ending: entry.ending } : {}),
  };
}

/** One match: `"<title>" (<id>) · <Type> · <stage> (<Phase>) · <run state> · <relation> · <direct | needs approval>[ · <repo>[@<branch>]][ · PR #n]`. */
export function formatTaskSearchLine(result: TaskSearchEntry): string {
  const placement = placementOf(result);
  const parts: string[] = [
    `"${result.title}" (${result.id})`,
    ...(placement ? [formatPlacement(placement)] : []),
    RUN_LABELS[result.run],
    result.relation === "none" ? "unrelated" : result.relation,
  ];
  if (result.send) {
    parts.push(result.send === "direct" ? "direct" : "needs approval");
  }
  if (result.repositoryId) {
    parts.push(
      result.branch
        ? `${result.repositoryId}@${result.branch}`
        : result.repositoryId,
    );
  } else if (result.branch) {
    parts.push(result.branch);
  }
  if (result.prNumber !== undefined) parts.push(`PR #${result.prNumber}`);
  return parts.join(" · ");
}

/** Plain readable text for every match, one per line; a hint when there are none. */
export function formatTaskSearchText(
  results: readonly TaskSearchEntry[],
  query: string,
): string {
  if (!results.length) {
    return `No tasks match "${query}". Try fewer or different words, or set includeDone to also search finished tasks.`;
  }
  return results.map(formatTaskSearchLine).join("\n");
}

/** What `deriveMessageSender` needs from the running session (all resolved at execution time). */
export interface SenderContext {
  /** True only in the pane's own task session (never a nested/subagent one). */
  sessionIsTask: boolean;
  taskId: string | undefined;
  cwd: string;
  sessionId?: string;
}

/**
 * The sender core records for a send: this task, but only in the pane's own
 * task session; any other session (a plain Pi session, or a nested subagent
 * inheriting the task env) is a non-task `session` sender, which core always
 * routes through user approval. Never derived from tool arguments.
 */
export function deriveMessageSender(context: SenderContext): MessageSender {
  if (context.sessionIsTask && context.taskId) {
    return { kind: "task", taskId: context.taskId };
  }
  return {
    kind: "session",
    cwd: context.cwd,
    ...(context.sessionId ? { sessionId: context.sessionId } : {}),
  };
}

/** Resolves relative attachment paths against `cwd` (core copies from absolute paths only). */
export function resolveAttachmentPaths(
  paths: readonly string[] | undefined,
  cwd: string,
): string[] | undefined {
  if (!paths?.length) return undefined;
  return paths.map((path) => (isAbsolute(path) ? path : resolve(cwd, path)));
}
