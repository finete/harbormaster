// Pure wording and shaping for the Automations page (docs/automations.md
// "UI", docs/rules-page.md for the rows and the sheet): type tiles (label,
// folder setup, stage chips by phase, counts), the type drill-in (starts
// with, stage flow, behavior notes), the General header, the "Not loaded"
// legacy files, row chips (`on` globs collapsed past two, `do` actions), the
// row dot (last outcome), relative "last fired", load-problem lines, the
// Activity tab's filtering and day groups. The renderer only displays what
// core computed; nothing here interprets an automation's condition. Free of
// React (tests/automations-format.test.ts).
import type {
  AuditActionEntry,
  AuditEntry,
  Automation,
  AutomationActionOutcome,
  AutomationActionSpec,
  AutomationActivity,
  AutomationFile,
  AutomationsListing,
  AutomationTypeEntry,
  StageDefinition,
  TaskFolderSetup,
  TaskPhase,
  TaskTypeDefinition,
  TaskTypeNeed,
} from "../../../preload/api";
import { folderWhere } from "./new-task-draft";
import { TASK_PHASE_TITLES } from "./task-stage";
import { relativeTime } from "./time-format";

// --- Phases, stage flow, tiles -------------------------------------------

/** Phase titles (core's `TASK_PHASE_TITLES`). */
export const PHASE_TITLES = TASK_PHASE_TITLES;

/** Tailwind classes of a stage chip per phase (status-* tokens only). */
export const PHASE_CHIP_CLASS: Readonly<Record<TaskPhase, string>> = {
  backlog: "border-border bg-muted text-muted-foreground",
  "in-progress":
    "border-status-running/45 bg-status-running/15 text-foreground",
  waiting: "border-status-needsYou/45 bg-status-needsYou/15 text-foreground",
  done: "border-status-ok/45 bg-status-ok/15 text-foreground",
};

/** Where a type's tasks run by default, as the tile says it. */
export const FOLDER_LABELS: Readonly<Record<TaskFolderSetup, string>> = {
  worktree: "Own worktree",
  "pr-checkout": "PR checkout",
  "in-place": "In place",
};

export function folderLabel(folder: TaskFolderSetup): string {
  return FOLDER_LABELS[folder] ?? folder;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

export function automationCount(count: number): string {
  return plural(count, "automation", "automations");
}

export function taskCount(count: number): string {
  return plural(count, "task", "tasks");
}

/** One tile on the Automations page's top level. */
export interface TypeTile {
  id: string;
  label: string;
  description: string | undefined;
  folder: string;
  stages: Array<{ id: string; label: string; phase: TaskPhase }>;
  automationCount: number;
  taskCount: number;
  /** The type's file has load problems (a built-in then runs on its shipped definition). */
  broken: boolean;
}

export function typeTile(entry: AutomationTypeEntry): TypeTile {
  return {
    id: entry.type.id,
    label: entry.type.label,
    description: entry.type.description,
    folder: folderLabel(entry.type.folder),
    stages: entry.type.stages.map((stage) => ({
      id: stage.id,
      label: stage.label,
      phase: stage.phase,
    })),
    automationCount: entry.file.automations.length,
    taskCount: entry.taskCount,
    broken: entry.file.problems.length > 0,
  };
}

/** What a stage's behavior does on entry (the awaiting kinds, re-homed); the stage's own description otherwise. */
export function behaviorNote(
  stage: Pick<StageDefinition, "behavior" | "description">,
): string {
  switch (stage.behavior) {
    case "review":
      return "Pushes the branch and opens or reuses the PR";
    case "slack":
      return "Takes an optional Slack link";
    case "deploy":
      return "Squash-merges the PR, then waits in each deploy environment";
    case "author-response":
      return "Waits for the PR author";
    default:
      return stage.description ?? (stage.behavior ? stage.behavior : "");
  }
}

/** One step of the drill-in's stage flow. */
export interface FlowStage {
  id: string;
  label: string;
  phase: TaskPhase;
  phaseLabel: string;
  note: string;
}

export function stageFlow(
  type: Pick<TaskTypeDefinition, "stages">,
): FlowStage[] {
  return type.stages.map((stage) => ({
    id: stage.id,
    label: stage.label,
    phase: stage.phase,
    phaseLabel: PHASE_TITLES[stage.phase] ?? stage.phase,
    note: behaviorNote(stage),
  }));
}

/** What a type's tasks need before they can start (docs/language.md C8). */
const NEED_LABELS: Readonly<Record<TaskTypeNeed, string>> = {
  branch: "a git branch",
  "pull-request": "a pull request",
  nothing: "nothing",
};

/** One chip of the drill-in's "Starts with" row. */
export interface StartsWithChip {
  kind: "folder" | "needs" | "agent" | "model" | "thinking" | "prompt";
  label: string;
  /** Tooltip: the full text (the prompt template can be long). */
  title?: string;
}

/**
 * How a task of this type starts, read from its definition: where it runs
 * (`folder`), what it needs (`needs`) and the defaults it gives (`defaults`:
 * agent, model, thinking level, prompt template). Unset defaults read
 * "default" (the repository / app choice applies).
 */
export function startsWithChips(
  type: Pick<TaskTypeDefinition, "folder" | "needs" | "defaults">,
): StartsWithChip[] {
  const defaults = type.defaults ?? {};
  const chips: StartsWithChip[] = [
    { kind: "folder", label: `Folder: ${folderLabel(type.folder)}` },
    { kind: "needs", label: `Needs: ${NEED_LABELS[type.needs] ?? type.needs}` },
    { kind: "agent", label: `Agent: ${defaults.agent ?? "default"}` },
    { kind: "model", label: `Model: ${defaults.model ?? "default"}` },
  ];
  if (defaults.thinking) {
    chips.push({ kind: "thinking", label: `Thinking: ${defaults.thinking}` });
  }
  const prompt = defaults.prompt?.trim();
  chips.push(
    prompt
      ? { kind: "prompt", label: "Prompt template", title: prompt }
      : { kind: "prompt", label: "No prompt template" },
  );
  return chips;
}

// --- File headers --------------------------------------------------------

/** One run of header text; `strong` runs are bold. */
export interface HeaderSegment {
  text: string;
  strong?: boolean;
}

/** The header text after General's file name, as segments. */
export function generalHeaderSegments(
  file: Pick<AutomationFile, "problems" | "automations">,
): HeaderSegment[] {
  if (file.problems.length > 0) {
    return [
      { text: "· not loaded · " },
      { text: "General automations currently do not run", strong: true },
    ];
  }
  return [
    {
      text: `· ${automationCount(file.automations.length)} · not tied to one type, run for every task`,
    },
  ];
}

/** The header as plain text (tests, tooltips). */
export function generalHeaderText(
  file: Pick<AutomationFile, "problems" | "automations">,
): string {
  return generalHeaderSegments(file)
    .map((segment) => segment.text)
    .join("");
}

/** Why a moved-aside per-repository file is not loaded when core gave no problem text. */
export const LEGACY_REASON =
  "Per-repository files are no longer loaded: move what you need into General or a type, or use repository settings";

/** The "Not loaded" row's reason: core's problems, else the standard one. */
export function legacyReason(file: Pick<AutomationFile, "problems">): string {
  return file.problems.length > 0 ? file.problems.join("; ") : LEGACY_REASON;
}

/**
 * A load problem as `line N · message`. Core reports `file:line: message`
 * (or `file: message` for YAML/schema errors without a line); anything
 * else is shown verbatim.
 */
export function problemLine(problem: string, file: string): string {
  const prefix = `${file}:`;
  const rest = problem.startsWith(prefix)
    ? problem.slice(prefix.length)
    : problem;
  const withLine = /^(\d+):\s*(.*)$/s.exec(rest);
  if (withLine) return `line ${withLine[1]} · ${withLine[2]}`;
  return rest === problem ? problem : rest.trimStart();
}

// --- The top bar's Edit split button ------------------------------------

/** What the Edit button's main part does: open the composer, or open the folder in an app. */
export type AutomationsEditChoice = "chat" | "app";

/** localStorage key of the Edit button's last-used choice. */
export const AUTOMATIONS_EDIT_CHOICE_KEY = "harbormaster.automations.editWith";

/** The pre-rename key (docs/language.md "Renderer localStorage"): copied once on read. */
export const LEGACY_RULES_EDIT_CHOICE_KEY = "harbormaster.rules.editWith";

type ChoiceStorage = Pick<Storage, "getItem" | "setItem">;

/**
 * The last-used choice; Edit in chat until something else was used. The old
 * `harbormaster.rules.editWith` value is copied to the new key the first
 * time (the old key is left in place).
 */
export function readAutomationsEditChoice(
  storage: ChoiceStorage,
): AutomationsEditChoice {
  try {
    let value = storage.getItem(AUTOMATIONS_EDIT_CHOICE_KEY);
    if (value === null) {
      value = storage.getItem(LEGACY_RULES_EDIT_CHOICE_KEY);
      if (value !== null) storage.setItem(AUTOMATIONS_EDIT_CHOICE_KEY, value);
    }
    return value === "app" ? "app" : "chat";
  } catch {
    return "chat";
  }
}

export function writeAutomationsEditChoice(
  storage: ChoiceStorage,
  choice: AutomationsEditChoice,
): void {
  try {
    storage.setItem(AUTOMATIONS_EDIT_CHOICE_KEY, choice);
  } catch {
    // Storage full/blocked: the choice just isn't remembered.
  }
}

/** The New task composer's prefill for "Edit in chat": a Chat in the automations folder (the user reviews and launches it). */
export function automationsEditRequest(folder: string): {
  where: string;
  title: string;
  prompt: string;
  type: "chat";
} {
  return {
    type: "chat",
    where: folderWhere(folder),
    title: "Edit automations",
    prompt: `Edit my Harbormaster automations in ${folder} (general.yaml and types/*.yaml). Read AGENTS.md in this folder first; it documents the automations language. After editing, validate with \`harbormaster automations list\` and \`harbormaster automations check\`.`,
  };
}

// --- Row chips -----------------------------------------------------------

/** `on` chips: at most two globs, the rest as `+N`. */
export function onChips(on: readonly string[]): {
  shown: string[];
  more: number;
} {
  return { shown: on.slice(0, 2), more: Math.max(0, on.length - 2) };
}

/** A `do` chip: `move → in-review` (a stage id), `inbox`, `createTask`, `message`, `js:…`. */
export function doChipText(
  spec: Pick<AutomationActionSpec, "action" | "with">,
): string {
  if (spec.action !== "move") return spec.action;
  const to = typeof spec.with?.to === "string" ? spec.with.to : "?";
  return `move → ${to}`;
}

function shortValue(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const flat = (text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > 60 ? `${flat.slice(0, 59)}…` : flat;
}

/** The sheet's `with` summary: `to: in-review · enter: true` (values flattened, long ones cut). */
export function withSummary(spec: Pick<AutomationActionSpec, "with">): string {
  if (!spec.with) return "";
  return Object.entries(spec.with)
    .map(([key, value]) => `${key}: ${shortValue(value)}`)
    .join(" · ");
}

// --- Dot and times -------------------------------------------------------

/** The row dot: mint applied, amber stayed/superseded, red failed, grey otherwise. */
export type AutomationDot = "ok" | "needsYou" | "error" | "none";

export function outcomeDot(
  outcome: AutomationActionOutcome | undefined,
): AutomationDot {
  switch (outcome) {
    case "applied":
      return "ok";
    case "stayed":
    case "superseded":
      return "needsYou";
    case "failed":
      return "error";
    default:
      return "none";
  }
}

export function automationDot(
  activity: AutomationActivity | undefined,
): AutomationDot {
  return outcomeDot(activity?.lastOutcome);
}

/** Tailwind classes per dot (status-* tokens only). */
export const DOT_CLASS: Record<AutomationDot, string> = {
  ok: "bg-status-ok",
  needsYou: "bg-status-needsYou",
  error: "bg-status-error",
  none: "bg-muted-foreground/40",
};

export const DOT_TITLE: Record<AutomationDot, string> = {
  ok: "Last run applied",
  needsYou: "Last run did not apply (stayed or superseded)",
  error: "Last run failed",
  none: "Did nothing in the activity window",
};

/** "2h ago" / "just now" / "never". */
export function lastFiredText(
  activity: AutomationActivity | undefined,
  now: number,
): string {
  if (!activity) return "never";
  const age = relativeTime(activity.lastAt, now);
  if (!age) return "";
  return age === "now" ? "just now" : `${age} ago`;
}

// --- Selection -----------------------------------------------------------

/** An automation's identity on the page: ids repeat across files. */
export interface AutomationKey {
  file: string;
  automationId: string;
}

export function automationKeyString(key: AutomationKey): string {
  return `${key.file}#${key.automationId}`;
}

export function parseAutomationKey(key: string): AutomationKey {
  const hash = key.lastIndexOf("#");
  return { file: key.slice(0, hash), automationId: key.slice(hash + 1) };
}

/** ↑/↓ in the flat row order; from nothing, ↓ picks the first and ↑ the last. */
export function moveAutomationSelection(
  order: readonly string[],
  current: string | null,
  delta: 1 | -1,
): string | null {
  if (order.length === 0) return null;
  const index = current ? order.indexOf(current) : -1;
  if (index < 0)
    return delta === 1 ? (order[0] ?? null) : (order.at(-1) ?? null);
  const next = Math.min(order.length - 1, Math.max(0, index + delta));
  return order[next] ?? null;
}

// --- Activity tab --------------------------------------------------------

export interface ActivityFilter {
  automation?: AutomationKey;
  taskId?: string;
  outcome?: AutomationActionOutcome;
}

/**
 * Activity rows, newest first: actions and warnings, plus raw events when
 * `showEvents`. Filters (automation, task, outcome) are client-side; an
 * outcome filter keeps actions and commands with that outcome, an
 * automation filter keeps that automation's actions, commands and warnings.
 */
export function activityEntries(
  entries: readonly AuditEntry[],
  filter: ActivityFilter,
  showEvents: boolean,
): AuditEntry[] {
  return entries
    .filter((entry) => {
      if (entry.kind === "event" && !showEvents) return false;
      if (filter.taskId) {
        const about =
          entry.taskId === filter.taskId ||
          (entry.kind === "event" &&
            entry.event.subject === `task/${filter.taskId}`);
        if (!about) return false;
      }
      if (filter.automation) {
        if (entry.kind === "event") return false;
        // A `run` action's command names the automation (and its file) as caller.
        // Audit entries keep their stored `ruleId` field (docs/automations.md "Commands").
        const [automationId, file] =
          entry.kind === "command"
            ? [entry.caller.automationId, entry.caller.automationFile]
            : [entry.ruleId, entry.file];
        if (automationId !== filter.automation.automationId) return false;
        if (file !== undefined && file !== filter.automation.file) {
          return false;
        }
      }
      if (filter.outcome) {
        if (
          (entry.kind !== "action" && entry.kind !== "command") ||
          entry.outcome !== filter.outcome
        ) {
          return false;
        }
      }
      return true;
    })
    .reverse();
}

/** The triggering event of an action, by `eventId`, from the same result set. */
export function triggeringEvent(
  action: AuditActionEntry,
  entries: readonly AuditEntry[],
): AuditEntry | undefined {
  return entries.find(
    (entry) => entry.kind === "event" && entry.event.id === action.eventId,
  );
}

/** Local `YYYY-MM-DD` of an ISO time (day group key). */
export function dayKey(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

/** "Today" / "Yesterday" / "Mon, Nov 10". */
export function dayLabel(key: string, now: number): string {
  if (key === dayKey(new Date(now).toISOString())) return "Today";
  if (key === dayKey(new Date(now - 86_400_000).toISOString())) {
    return "Yesterday";
  }
  const [year, month, day] = key.split("-").map(Number);
  if (!year || !month || !day) return key;
  return new Date(year, month - 1, day).toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
}

/** Group newest-first entries by local day, keeping order. */
export function groupByDay<T extends { at: string }>(
  entries: readonly T[],
): Array<{ day: string; entries: T[] }> {
  const groups: Array<{ day: string; entries: T[] }> = [];
  for (const entry of entries) {
    const day = dayKey(entry.at);
    const last = groups.at(-1);
    if (last && last.day === day) last.entries.push(entry);
    else groups.push({ day, entries: [entry] });
  }
  return groups;
}

/** ISO time `days` days before `now` (the Activity tab's `since`). */
export function sinceDaysAgo(now: number, days: number): string {
  return new Date(now - days * 86_400_000).toISOString();
}

/** What the page shows instead of (or above) the tiles. */
export type AutomationsPageState = "no-files" | "only-broken" | "list";

/**
 * No type loaded at all = no files (core falls back to a built-in type's
 * shipped definition when its file is broken, so this means nothing was
 * ever written); every file with problems = only broken.
 */
export function automationsPageState(
  listing: Pick<AutomationsListing, "types" | "general">,
): AutomationsPageState {
  if (listing.types.length === 0) return "no-files";
  const files = [...listing.types.map((entry) => entry.file), listing.general];
  return files.every((file) => file.problems.length > 0)
    ? "only-broken"
    : "list";
}

/** Every loaded file in page order: types, then General (legacy files are never loaded). */
export function loadedFiles(
  listing: Pick<AutomationsListing, "types" | "general">,
): AutomationFile[] {
  return [...listing.types.map((entry) => entry.file), listing.general];
}

/** Find an automation (and its file) by key among the loaded files. */
export function findAutomation(
  listing: Pick<AutomationsListing, "types" | "general">,
  key: AutomationKey | null,
): { file: AutomationFile; automation: Automation } | undefined {
  if (!key) return undefined;
  for (const file of loadedFiles(listing)) {
    if (file.file !== key.file) continue;
    const automation = file.automations.find(
      (entry) => entry.id === key.automationId,
    );
    if (automation) return { file, automation };
  }
  return undefined;
}

/** The drill-in a key belongs to: its type id, or `null` for General. */
export function typeOfFile(file: AutomationFile): string | null {
  return file.scope.kind === "type" ? file.scope.typeId : null;
}

/** Rows in the order the page shows them, as keys (for ↑/↓): a type's own automations in a drill-in, General's at the top level. */
export function visibleOrder(
  listing: Pick<AutomationsListing, "types" | "general">,
  drill: string | null,
): string[] {
  const file = drill
    ? listing.types.find((entry) => entry.type.id === drill)?.file
    : listing.general;
  return (file?.automations ?? []).map((automation) =>
    automationKeyString({ file: automation.file, automationId: automation.id }),
  );
}
