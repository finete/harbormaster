// Deprecated: the rules contracts became the automations contracts
// (docs/language.md N6; contracts/automations.ts). This file re-exports
// everything under its new names and keeps the pre-rename names that mean the
// same thing as deprecated aliases, so files that have not been renamed yet
// keep compiling. Names whose shape changed (`RuleFile`, `RulesListing`,
// `MoveActionInput`, `RulesFileAccess`, `RuleTaskView`, ...) have no alias:
// use the `Automation*` types.

export * from "./automations.js";

import type {
  Automation,
  AutomationActionOutcome,
  AutomationActionSpec,
  AutomationActivity,
  AutomationConditionView,
  AutomationsCheckInput,
  AutomationsCheckPlan,
  AutomationsCheckResult,
  AutomationVariables,
  PendingAutomationMove,
} from "./automations.js";

/** @deprecated use `Automation`. */
export type Rule = Automation;
/** @deprecated use `AutomationActionSpec`. */
export type RuleActionSpec = AutomationActionSpec;
/** @deprecated use `AutomationConditionView`. */
export type RuleConditionView = AutomationConditionView;
/** @deprecated use `AutomationActivity`. */
export type RuleActivity = AutomationActivity;
/** @deprecated use `AutomationActionOutcome`. */
export type RuleActionOutcome = AutomationActionOutcome;
/** @deprecated use `AutomationVariables`. */
export type RuleVariables = AutomationVariables;
/** @deprecated use `AutomationsCheckInput`. */
export type RulesCheckInput = AutomationsCheckInput;
/** @deprecated use `AutomationsCheckPlan`. */
export type RulesCheckPlan = AutomationsCheckPlan;
/** @deprecated use `AutomationsCheckResult`. */
export type RulesCheckResult = AutomationsCheckResult;
/** @deprecated use `PendingAutomationMove`. */
export type PendingRuleMove = PendingAutomationMove;
