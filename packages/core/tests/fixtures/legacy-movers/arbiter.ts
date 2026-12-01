// Engine: the generic core of automatic movement. Ported from pi-home's
// src/engines/transition-machine.ts `arbitrateMove`. It owns no domain
// rules: movers propose moves, the arbiter runs them in configured order,
// checks legality against the transition engine, and picks the first legal
// non-stay proposal. The manager executes it, so a task moves at most one
// step per `refresh()` and every intermediate state is persisted. A mover
// error means "stay" plus a warning, never a movement — errors never move
// anything.

import type { TaskPhase } from "../../../src/contracts/stages.js";
import { isAllowedTransition } from "../../../src/engines/task-transitions.js";
import { phaseOfLegacyState } from "../../../src/utilities/legacy-task-state.js";
import {
  type BoardMove,
  fromLegacyTaskState,
  type MoverHelpers,
  type MoverInput,
  type TaskMover,
} from "./addons.js";

export interface ArbiterDecision {
  move: BoardMove;
  /** Name of the mover whose proposal won, when one did. */
  mover?: string;
  /** Mover failures and illegal proposals from this call; never fatal. */
  warnings: string[];
}

// The boundary out: a pi-home move type names Harbormaster's phase.
const TARGET_PHASE: Record<Exclude<BoardMove["type"], "stay">, TaskPhase> = {
  dev: "in-progress",
  review: "waiting",
  deploy: "waiting",
  done: "done",
};

export async function arbitrateMove(
  input: MoverInput,
  helpers: MoverHelpers,
  movers: readonly (readonly [string, TaskMover])[],
): Promise<ArbiterDecision> {
  const warnings: string[] = [];
  for (const [name, mover] of movers) {
    let move: BoardMove;
    try {
      move = await mover.decide(input, helpers);
    } catch (error) {
      warnings.push(
        `Mover ${name}: ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }
    if (move.type === "stay") continue;
    const target = TARGET_PHASE[move.type];
    const from = phaseOfLegacyState(fromLegacyTaskState(input.task.state));
    if (!from || !isAllowedTransition(from, target)) {
      warnings.push(`Mover ${name} proposed an illegal ${move.type} move`);
      continue;
    }
    return { move, mover: name, warnings };
  }
  return { move: { type: "stay" }, warnings };
}
