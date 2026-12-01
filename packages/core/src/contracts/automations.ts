// Contracts for the automations rework (docs/automations.md). Types only.
// Rules → Automations (docs/language.md N6, N7): one automation is one
// when / if / then rule, living in a type's file or in General. The rule
// shape (`Rule`, `RuleActionSpec`, conditions, activity) carries over
// unchanged; only where automations live and how `move` addresses a target
// change. Child B renames the `Rule*` types to `Automation*` (aliases kept
// where cheap) and replaces `RulesListing` with `AutomationsListing`.

import type { Rule, RulesCheckInput, RulesCheckResult } from "./rules.js";
import type { TaskTypeDefinition, TaskTypeId } from "./stages.js";

/** One automation (today's `Rule`), plus where it lives. */
export type Automation = Rule & {
  /** The type whose file holds it; absent = General. */
  typeId?: TaskTypeId;
};

/** Where an automations file sits in `<stateDir>/automations/`. */
export type AutomationFileScope =
  /** `general.yaml`: automations not tied to a type (C6, N7). */
  | { kind: "general" }
  /** `types/<id>.yaml`: a type's definition (stages, defaults) + its automations. */
  | { kind: "type"; typeId: TaskTypeId }
  /**
   * `legacy-repos/<repo>.yaml`: a pre-rework per-repository override moved
   * aside by the migration (C6). Listed, never loaded.
   */
  | { kind: "legacy-repo"; repositoryId: string };

/** One parsed automations file. */
export interface AutomationFile {
  /** Automations-dir-relative path (`general.yaml`, `types/development.yaml`). */
  file: string;
  /** Absolute path, for "Open in editor". */
  path: string;
  scope: AutomationFileScope;
  automations: Automation[];
  /** Load/validation problems; a file with problems contributes nothing (a broken type file falls back to its built-in definition when it is a built-in type). */
  problems: string[];
}

/** One type as the Automations page shows it: its definition and its file. */
export interface AutomationTypeEntry {
  type: TaskTypeDefinition;
  file: AutomationFile;
  /** Tasks of this type on the board (not archived), for the tile. */
  taskCount: number;
}

/** `listAutomations` result (replaces `RulesListing`). */
export interface AutomationsListing {
  /** Built-in types first (Development, Review, Chat), then user types by label. */
  types: AutomationTypeEntry[];
  general: AutomationFile;
  /** Moved-aside per-repository overrides; empty when there were none. */
  legacy: AutomationFile[];
  /** `config.automation`: whether automations run at all. */
  enabled: boolean;
  /** Days of audit log folded into each automation's `activity` (30). */
  activityWindowDays: number;
  /** Absolute path of `<stateDir>/automations/` (Edit in chat, Open folder). */
  dir: string;
}

/** Dry-run input/result keep today's shapes (`rules check` → `automations check`). */
export type AutomationsCheckInput = RulesCheckInput;
export type AutomationsCheckResult = RulesCheckResult;

/**
 * `move` action input after the rework (docs/automations.md "Automation
 * language"). `to` is a stage id of the task's own type, or a phase id
 * meaning "the type's first stage in that phase" (stage ids win when both
 * match; in the built-in types they coincide). Replaces
 * `{ to: working | awaiting | done, kind }`.
 */
export interface StageMoveActionInput {
  to: string;
  /** Stage inputs (e.g. `permalink`). */
  input?: Record<string, string>;
  /** For a deploy stage: the environment id to enter (default: the first). */
  environment?: string;
  /** Run the stage behavior's on-entry action. Default false: automations only move. */
  enter?: boolean;
  /** Ending when `to` is the done stage/phase (default `completed`). */
  outcome?: "completed" | "dropped";
}

/**
 * Automation commands. `CoreCommands` gets these (child B), replacing
 * `listRules` / `setRulesEnabled` / `rulesCheck` / `ensureDefaultRules`.
 */
export interface AutomationCommandsContract {
  listAutomations(): Promise<AutomationsListing>;
  /** Flip `config.automation`; the next refresh honours it. */
  setAutomationsEnabled(enabled: boolean): Promise<void>;
  automationsCheck(
    input?: AutomationsCheckInput,
  ): Promise<AutomationsCheckResult>;
  /** Write the shipped `general.yaml` and built-in type files that are missing (never overwrites). */
  ensureDefaultAutomations(): Promise<{ created: string[] }>;
}
