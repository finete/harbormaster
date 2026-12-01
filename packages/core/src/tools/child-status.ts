// Pure logic behind the `subtask_status` catalog tool: deriving a child
// task's run state from its `launch` status and harness presence (see
// /docs/design-decisions.md "Launching tasks from an agent"), and formatting
// the per-child status text. No I/O: `catalog.ts` fetches children and
// presence through the command API and hands plain values in.

import type { PresenceStatus } from "../contracts/harness.js";
import type { Task, TaskPullRequest } from "../contracts/model.js";
import type {
  TaskOutcome,
  TaskPhase,
  TaskTypeDefinition,
} from "../contracts/stages.js";
import {
  describePlacement,
  formatPlacement,
  placementDetails,
  type TaskPlacement,
} from "./task-placement.js";

/** A child's run state, derived from `task.launch` and its harness presence — independent of stage and phase. */
export type ChildRunState =
  | "queued"
  | "interrupted"
  | "running"
  | "your move"
  | "not running";

/**
 * `queued`/`interrupted` come straight off `task.launch.status` (the
 * background-launch queue/run state, see `TaskLaunch`); otherwise liveness
 * decides: a live, mid-turn session is `running`, live-but-idle is `your
 * move` (a finished/blocked/asking child is exactly as attention-worthy as
 * any task), and no live presence at all is `not running`.
 */
export function deriveChildRunState(
  task: Task,
  presence: PresenceStatus,
): ChildRunState {
  if (task.launch?.status === "queued") return "queued";
  if (task.launch?.status === "interrupted") return "interrupted";
  if (presence.live) return presence.runningTurn ? "running" : "your move";
  return "not running";
}

/** Reported outcome to show for a child: the live `outcome` while attached, else the terminal `ended` verdict, if any. */
export interface ChildOutcome {
  status: "done" | "blocked" | "unreported";
  note?: string;
}

export function deriveChildOutcome(
  presence: PresenceStatus,
): ChildOutcome | undefined {
  const record = presence.record;
  if (!record) return undefined;
  if (presence.live) {
    return record.outcome
      ? {
          status: record.outcome.status,
          ...(record.outcome.note ? { note: record.outcome.note } : {}),
        }
      : undefined;
  }
  return record.ended
    ? {
        status: record.ended.status,
        ...(record.ended.note ? { note: record.ended.note } : {}),
      }
    : undefined;
}

/** A question a child stopped to ask the user directly (the inbox's "agent asked"). */
export interface ChildOpenQuestion {
  question: string;
  at: string;
}

/**
 * The child's open question for the USER: it is live, not running a turn, and
 * its last program-status report is `blocked` with a message, with no
 * reported outcome at or after that report (an outcome supersedes it, as in
 * the inbox). `undefined` otherwise. Direct children only: callers never
 * pass a grandchild.
 */
export function deriveWaitingOnUser(
  presence: PresenceStatus,
): ChildOpenQuestion | undefined {
  if (!presence.live || presence.runningTurn) return undefined;
  const status = presence.record?.status;
  const question = status?.message?.trim();
  if (status?.state !== "blocked" || !question) return undefined;
  const outcome = presence.record?.outcome;
  if (outcome && outcome.at >= status.at) return undefined;
  return { question, at: status.at };
}

export interface ChildStatusEntry {
  id: string;
  title: string;
  /** The task's type id. */
  type: string;
  /** The stage's label ("In review"). */
  stage: string;
  stageId: string;
  /** backlog | in-progress | waiting | done. */
  phase: TaskPhase;
  /** Deploy environment label while in a deploy stage. */
  environment?: string;
  /** How a Done task ended (`completed` | `dropped`); absent until Done. */
  ending?: TaskOutcome;
  /** Label of the type, for the text line. */
  typeLabel: string;
  pr?: { number: number; state: TaskPullRequest["state"]; url?: string };
  runState: ChildRunState;
  outcome?: ChildOutcome;
  /** Tasks below this child (any depth) that are not Done yet; absent when none. */
  activeBelow?: number;
  waitingOnUser?: ChildOpenQuestion;
}

/** Build one child's structured status, for both the tool's plain text and its `details`. */
export function buildChildStatusEntry(
  task: Task,
  presence: PresenceStatus,
  activeBelow = 0,
  types: readonly TaskTypeDefinition[] = [],
): ChildStatusEntry {
  const placement = describePlacement(task, types);
  const outcome = deriveChildOutcome(presence);
  const waitingOnUser = deriveWaitingOnUser(presence);
  return {
    id: task.id,
    title: task.title,
    typeLabel: placement.typeLabel,
    ...placementDetails(placement),
    ...(task.pr
      ? {
          pr: {
            number: task.pr.number,
            state: task.pr.state,
            ...(task.pr.url ? { url: task.pr.url } : {}),
          },
        }
      : {}),
    runState: deriveChildRunState(task, presence),
    ...(outcome ? { outcome } : {}),
    ...(activeBelow > 0 ? { activeBelow } : {}),
    ...(waitingOnUser ? { waitingOnUser } : {}),
  };
}

/** How many of `descendants` (every task below a child, any depth) are not Done. */
export function countActiveTasks(
  descendants: readonly Pick<Task, "phase">[],
): number {
  return descendants.filter((task) => task.phase !== "done").length;
}

/** One child line: `"<title>" (<id>) · <Type> · <stage> (<Phase>)[ (dropped)] · <run state>[ · PR #n <state> <url>][ · outcome: <status>[ — <note>]][ · N tasks below not done yet][ · waiting on the user: <question>]`. */
export function formatChildStatusLine(entry: ChildStatusEntry): string {
  const parts: string[] = [`"${entry.title}" (${entry.id})`];
  parts.push(formatPlacement(placementOf(entry)));
  parts.push(entry.runState);
  if (entry.pr) {
    parts.push(
      `PR #${entry.pr.number} ${entry.pr.state}${entry.pr.url ? ` ${entry.pr.url}` : ""}`,
    );
  }
  if (entry.outcome) {
    parts.push(
      `outcome: ${entry.outcome.status}${entry.outcome.note ? ` — ${entry.outcome.note}` : ""}`,
    );
  }
  if (entry.activeBelow) {
    parts.push(
      `${entry.activeBelow} task${entry.activeBelow === 1 ? "" : "s"} below not done yet`,
    );
  }
  if (entry.waitingOnUser) {
    parts.push(`waiting on the user: ${entry.waitingOnUser.question}`);
  }
  return parts.join(" · ");
}

function placementOf(entry: ChildStatusEntry): TaskPlacement {
  return {
    type: entry.type,
    typeLabel: entry.typeLabel,
    stageId: entry.stageId,
    stage: entry.stage,
    phase: entry.phase,
    ...(entry.environment ? { environment: entry.environment } : {}),
    ...(entry.ending ? { ending: entry.ending } : {}),
  };
}

/** Plain readable text for every child, one per line; `"No child tasks."` when there are none. */
export function formatChildStatusText(
  entries: readonly ChildStatusEntry[],
): string {
  if (!entries.length) return "No child tasks.";
  return entries.map(formatChildStatusLine).join("\n");
}
