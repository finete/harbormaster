// Engine: parse and validate automations files (YAML → `Automation[]` with
// file and line numbers; a type file also yields its `TaskTypeDefinition`),
// and pick the active list for a task. Pure: the files' text comes from
// AutomationsFileAccess.
//
// Files (docs/automations.md A1-A3): `general.yaml` (automations tied to no
// type), `types/<id>.yaml` (definition + automations; the file name must be
// `<id>.yaml`) and `legacy-repos/**` (moved-aside pre-rework overrides:
// listed, never loaded).

import { Ajv, type ErrorObject } from "ajv";
import { isMap, isSeq, LineCounter, parseDocument } from "yaml";
import type {
  AddonStage,
  Automation,
  AutomationActionSpec,
  AutomationFile,
  AutomationFileText,
} from "../../contracts/automations.js";
import type {
  StageDefinition,
  TaskTypeDefinition,
} from "../../contracts/stages.js";
import { GENERAL_FILE_SCHEMA, TYPE_FILE_SCHEMA } from "./automations-schema.js";
import { automationConditionView } from "./outline.js";

const ajv = new Ajv({ allErrors: true, strict: false });
const validateGeneral = ajv.compile(GENERAL_FILE_SCHEMA as object);
const validateType = ajv.compile(TYPE_FILE_SCHEMA as object);

/** The General file, relative to the automations dir. */
export const GENERAL_AUTOMATIONS_FILE = "general.yaml";
/** The folder of type files, relative to the automations dir. */
export const TYPES_DIR = "types";
/** The folder of moved-aside per-repository overrides. */
export const LEGACY_REPOS_DIR = "legacy-repos";
/** Rules the migration could not translate (docs/automations.md A10): listed, never loaded. */
export const UNTRANSLATED_AUTOMATIONS_FILE = "untranslated.yaml";

/** `types/<id>.yaml` for a type id. */
export function typeFileName(typeId: string): string {
  return `${TYPES_DIR}/${typeId}.yaml`;
}

/** The three shipped types' ids (their files are written from the defaults, C11). */
export const BUILTIN_TASK_TYPE_IDS: readonly string[] = [
  "development",
  "review",
  "chat",
];

/**
 * The stage behaviors core registers (today's awaiting kinds, A4). Mirrors
 * `engines/stage-behaviors.ts`; addons add more ids (the runtime passes the
 * full set to `parseAutomationFile`).
 */
export const BUILTIN_STAGE_BEHAVIORS: readonly AddonStage[] = [
  {
    id: "review",
    label: "Review",
    description: "Waiting on a pull-request review",
  },
  {
    id: "slack",
    label: "Waiting on reply",
    description: "Waiting on a reply in a Slack thread",
  },
  {
    id: "deploy",
    label: "Deployment",
    description: "Merged; waiting for the change to roll out",
  },
  {
    id: "author-response",
    label: "Waiting on author",
    description: "Reviewed; waiting on the PR author to push or reply",
  },
];

/** Ids of `BUILTIN_STAGE_BEHAVIORS`. */
export const BUILTIN_STAGE_BEHAVIOR_IDS: readonly string[] =
  BUILTIN_STAGE_BEHAVIORS.map((behavior) => behavior.id);

export interface ParseAutomationFileOptions {
  /** Registered stage behavior ids (default: the built-ins). */
  behaviorIds?: ReadonlySet<string>;
}

/** A parsed file: the contract shape plus, for a valid type file, its definition. */
export interface ParsedAutomationFile extends AutomationFile {
  /** Present only when a type file loaded without problems. */
  definition?: TaskTypeDefinition;
}

/** Why a legacy per-repository override is never loaded. */
export const UNTRANSLATED_PROBLEM =
  "Rules the migration could not translate; this file is not loaded. Fix each one (see its Migration: comment), then move it into general.yaml or a type file.";

export const LEGACY_REPO_PROBLEM =
  "Per-repository files are not loaded any more (automations live in a type or in General). Copy what you still need into general.yaml or a type file.";

/** Parse one automations file. A file with any problem contributes no automations (and no type). */
export function parseAutomationFile(
  source: AutomationFileText,
  options: ParseAutomationFileOptions = {},
): ParsedAutomationFile {
  const base = {
    file: source.file,
    path: source.path,
    scope: source.scope,
  };
  if (source.scope.kind === "legacy-repo") {
    return {
      ...base,
      automations: [],
      problems: [`${source.file}: ${LEGACY_REPO_PROBLEM}`],
    };
  }
  if (source.scope.kind === "untranslated") {
    return {
      ...base,
      automations: [],
      problems: [`${source.file}: ${UNTRANSLATED_PROBLEM}`],
    };
  }
  const lineCounter = new LineCounter();
  const document = parseDocument(source.text, {
    lineCounter,
    prettyErrors: true,
  });
  if (document.errors.length > 0) {
    return {
      ...base,
      automations: [],
      problems: document.errors.map(
        (error) => `${source.file}: ${firstLine(error.message)}`,
      ),
    };
  }
  const data: unknown = document.toJS() ?? {};
  const isType = source.scope.kind === "type";
  const validate = isType ? validateType : validateGeneral;
  const automationNodes = document.get("automations", true);
  const lineOf = (node: unknown): number => {
    const range = (node as { range?: [number, number, number] } | undefined)
      ?.range;
    return range ? lineCounter.linePos(range[0]).line : 0;
  };
  if (!validate(data)) {
    return {
      ...base,
      automations: [],
      problems: (validate.errors ?? []).map((error) => {
        const missingLabel = missingLabelAutomation(error);
        if (missingLabel === undefined) {
          return `${source.file}: ${describeSchemaError(error)}`;
        }
        const node = isSeq(automationNodes)
          ? automationNodes.items[missingLabel]
          : undefined;
        const id = (data as { automations?: Array<{ id?: unknown }> })
          .automations?.[missingLabel]?.id;
        const name = typeof id === "string" ? id : `#${missingLabel + 1}`;
        return `${source.file}:${lineOf(node)}: automation "${name}": label is required`;
      }),
    };
  }
  const raw = data as RawFile;
  const problems: string[] = [];

  let definition: TaskTypeDefinition | undefined;
  if (source.scope.kind === "type") {
    if (raw.id !== source.scope.typeId) {
      problems.push(
        `${source.file}: the file is named for type "${source.scope.typeId}" but its id is "${raw.id}" (rename the file to ${typeFileName(String(raw.id))} or fix the id)`,
      );
    }
    const stagesNode = document.get("stages", true);
    const stageProblems = typeDefinitionProblems(
      raw,
      options.behaviorIds ?? new Set(BUILTIN_STAGE_BEHAVIOR_IDS),
      (index) =>
        lineOf(isSeq(stagesNode) ? stagesNode.items[index] : undefined),
    );
    problems.push(...stageProblems.map((p) => `${source.file}${p}`));
    if (problems.length === 0) definition = toDefinition(raw);
  }

  const typeId = source.scope.kind === "type" ? source.scope.typeId : undefined;
  const seen = new Set<string>();
  const automations: Automation[] = (raw.automations ?? []).map(
    (entry, index) => {
      const node = isSeq(automationNodes)
        ? automationNodes.items[index]
        : undefined;
      const doNodes = isMap(node) ? node.get("do", true) : undefined;
      const line = lineOf(node);
      if (seen.has(entry.id)) {
        problems.push(
          `${source.file}:${line}: duplicate automation id "${entry.id}"`,
        );
      }
      seen.add(entry.id);
      const condition = automationConditionView(entry.if);
      if (condition.kind === "cel-invalid") {
        problems.push(
          `${source.file}:${line}: automation "${entry.id}" has an invalid condition: ${condition.error}`,
        );
      }
      const on = Array.isArray(entry.on) ? entry.on : [entry.on];
      for (const retired of retiredReferences({
        if: entry.if,
        on,
        do: entry.do,
      })) {
        problems.push(
          `${source.file}:${line}: automation "${entry.id}" ${retired}`,
        );
      }
      const actions: AutomationActionSpec[] = entry.do.map(
        (action, actionIndex) => {
          const actionNode = isSeq(doNodes)
            ? doNodes.items[actionIndex]
            : undefined;
          const actionLine = lineOf(actionNode);
          return {
            action: action.action,
            ...(action.with ? { with: action.with } : {}),
            ...(actionLine ? { line: actionLine } : {}),
          };
        },
      );
      return {
        id: entry.id,
        label: entry.label,
        on,
        ...(entry.if !== undefined ? { if: entry.if } : {}),
        do: actions,
        file: source.file,
        line,
        condition,
        ...(typeId ? { typeId } : {}),
      };
    },
  );
  if (problems.length > 0) return { ...base, automations: [], problems };
  return {
    ...base,
    automations,
    problems: [],
    ...(definition ? { definition } : {}),
  };
}

interface RawStage {
  id: string;
  label: string;
  phase: StageDefinition["phase"];
  description?: string;
  behavior?: string;
  prompt?: string;
  agent?: string;
  model?: string;
  startAgent?: boolean;
}

interface RawFile {
  id?: string;
  label?: string;
  description?: string;
  icon?: string;
  folder?: TaskTypeDefinition["folder"];
  needs?: TaskTypeDefinition["needs"];
  defaults?: TaskTypeDefinition["defaults"];
  stages?: RawStage[];
  automations?: RawAutomation[];
}

interface RawAutomation {
  id: string;
  label: string;
  on: string | string[];
  if?: string;
  do: Array<{ action: string; with?: Record<string, unknown> }>;
}

function toDefinition(raw: RawFile): TaskTypeDefinition {
  return {
    id: String(raw.id),
    label: String(raw.label),
    ...(raw.description ? { description: raw.description } : {}),
    ...(raw.icon ? { icon: raw.icon } : {}),
    folder: raw.folder as TaskTypeDefinition["folder"],
    needs: raw.needs as TaskTypeDefinition["needs"],
    ...(raw.defaults && Object.keys(raw.defaults).length > 0
      ? { defaults: raw.defaults }
      : {}),
    stages: (raw.stages ?? []).map((stage) => ({
      id: stage.id,
      label: stage.label,
      phase: stage.phase,
      ...(stage.description ? { description: stage.description } : {}),
      ...(stage.behavior ? { behavior: stage.behavior } : {}),
      ...(stage.prompt !== undefined ? { prompt: stage.prompt } : {}),
      ...(stage.agent ? { agent: stage.agent } : {}),
      ...(stage.model ? { model: stage.model } : {}),
      ...(stage.startAgent !== undefined
        ? { startAgent: stage.startAgent }
        : {}),
    })),
    builtIn: BUILTIN_TASK_TYPE_IDS.includes(String(raw.id)),
  };
}

/**
 * Semantic problems of a type file's stages (the schema already checked the
 * shapes): unique ids, at least one stage in backlog / in-progress / done,
 * exactly one done, registered behaviors. Each starts with `:<line>: ` (or
 * `: ` without a line) so the caller prefixes the file name.
 */
function typeDefinitionProblems(
  raw: RawFile,
  behaviorIds: ReadonlySet<string>,
  lineOfStage: (index: number) => number,
): string[] {
  const problems: string[] = [];
  const at = (index: number) => {
    const line = lineOfStage(index);
    return line ? `:${line}:` : ":";
  };
  const stages = raw.stages ?? [];
  const seen = new Set<string>();
  stages.forEach((stage, index) => {
    if (seen.has(stage.id)) {
      problems.push(`${at(index)} duplicate stage id "${stage.id}"`);
    }
    seen.add(stage.id);
    if (stage.behavior && !behaviorIds.has(stage.behavior)) {
      problems.push(
        `${at(index)} stage "${stage.id}" uses unknown behavior "${stage.behavior}" (known: ${[...behaviorIds].join(", ")})`,
      );
    }
  });
  for (const phase of ["backlog", "in-progress"] as const) {
    if (!stages.some((stage) => stage.phase === phase)) {
      problems.push(`: needs at least one stage in the ${phase} phase`);
    }
  }
  const done = stages.filter((stage) => stage.phase === "done");
  if (done.length === 0) {
    problems.push(": needs exactly one stage in the done phase (none found)");
  } else if (done.length > 1) {
    problems.push(
      `: needs exactly one stage in the done phase (found ${done.map((stage) => stage.id).join(", ")})`,
    );
  }
  return problems;
}

/**
 * The ordered automation list for a task: its type file's automations first,
 * then General's (docs/automations.md A6). `typeId` is `undefined` for an
 * event with no task (only General applies). A file with problems has no
 * automations, so a broken type file simply contributes nothing.
 */
export function activeAutomations(
  files: readonly AutomationFile[],
  typeId: string | undefined,
): readonly Automation[] {
  const own = typeId
    ? files.find(
        (file) => file.scope.kind === "type" && file.scope.typeId === typeId,
      )
    : undefined;
  const general = files.find((file) => file.scope.kind === "general");
  return [...(own?.automations ?? []), ...(general?.automations ?? [])];
}

/**
 * Whether an event type matches an `on` pattern: exact, or a glob where
 * `*` matches one dot-separated segment (or the rest of one) and `**`
 * matches anything.
 */
export function matchesEventType(pattern: string, type: string): boolean {
  if (pattern === type) return true;
  if (!pattern.includes("*")) return false;
  const regex = pattern
    .split("**")
    .map((part) =>
      part
        .split("*")
        .map((literal) => literal.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join("[^.]*"),
    )
    .join(".*");
  return new RegExp(`^${regex}$`).test(type);
}

// --- Retired names ------------------------------------------------------
//
// CEL compares plain strings and reads absent map keys leniently, so a
// leftover `task.state == "working"` would never error: it would just never
// match and the automation would silently stop firing. The migration
// translates the old names (translate.ts); after it, the loader rejects them
// with a pointer to the new ones (docs/automations.md A8, never silently).

/** Phase names that were column names before the rename (and the older dev/await). */
const RETIRED_PHASE_NAMES: Record<string, string> = {
  working: "in-progress",
  awaiting: "waiting",
  dev: "in-progress",
  await: "waiting",
};

const RETIRED_CEL_REFERENCES: ReadonlyArray<{
  pattern: RegExp;
  message: string;
}> = [
  {
    pattern: /\btask\s*\.\s*\??\s*state\b/,
    message:
      'reads task.state, which is now task.phase ("backlog" | "in-progress" | "waiting" | "done"); task.stage is the finer step',
  },
  {
    pattern: /\btask\s*\.\s*\??\s*awaiting\b/,
    message:
      'reads task.awaiting, which is gone: use task.stage (for example "in-review") and task.environment',
  },
  {
    pattern: /\bdeployment\s*\.\s*\??\s*stages\b/,
    message:
      "reads repo.deployment.stages, which is now repo.deployment.environments",
  },
  {
    pattern: /\btask\s*\.\s*\??\s*stateChangedAt\b/,
    message: "reads task.stateChangedAt, which is now task.phaseChangedAt",
  },
  {
    pattern:
      /\bfacts\s*\.\s*harbormaster\s*\.\s*(state|awaitingKind|stageId)\b/,
    message:
      "reads facts.harbormaster.state / awaitingKind / stageId, which are now phase / stage / environment (also type and outcome)",
  },
];

const RETIRED_EVENTS: Record<string, string> = {
  "harbormaster.task.stateChanged": "harbormaster.task.phaseChanged",
  "harbormaster.task.awaitingKindChanged": "harbormaster.task.stageChanged",
  "harbormaster.task.stageIdChanged": "harbormaster.task.environmentChanged",
};

const STRING_LITERAL = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g;

/**
 * The retired phase name a CEL condition compares a `.phase` against
 * (`x.phase == "working"`, `"working" != x.phase`, `x.phase in [..., "working"]`),
 * if any. Other string literals (a branch named `dev`) are left alone.
 */
export function retiredPhaseLiteral(source: string): string | undefined {
  const names = Object.keys(RETIRED_PHASE_NAMES).join("|");
  const patterns = [
    new RegExp(`\\.phase\\s*[!=]=\\s*(["'])(${names})\\1`),
    new RegExp(`(["'])(${names})\\1\\s*[!=]=\\s*[\\w.?\\[\\]"'-]*\\.phase\\b`),
    new RegExp(`\\.phase\\s+in\\s*\\[[^\\]]*(["'])(${names})\\1`),
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(source);
    if (match) return match[2];
  }
  return undefined;
}

/** The replacement for a retired phase name. */
export function currentPhaseName(retired: string): string | undefined {
  return RETIRED_PHASE_NAMES[retired];
}

/** Pointers for every retired name in one CEL expression (empty when clean). */
export function retiredCelReferences(source: string): string[] {
  const withoutStrings = source.replace(STRING_LITERAL, '""');
  const found: string[] = [];
  for (const { pattern, message } of RETIRED_CEL_REFERENCES) {
    if (pattern.test(withoutStrings)) found.push(message);
  }
  const phase = retiredPhaseLiteral(source);
  if (phase) {
    found.push(
      `compares a phase with "${phase}", which is no longer a phase name (use "${RETIRED_PHASE_NAMES[phase]}")`,
    );
  }
  return found;
}

/** Every retired name in an automation as written: its `on`, `if`, templates and `move` actions. */
function retiredReferences(entry: {
  if?: string | undefined;
  on: readonly string[];
  do: ReadonlyArray<{ action: string; with?: Record<string, unknown> }>;
}): string[] {
  const found: string[] = [];
  for (const pattern of entry.on) {
    const replacement = RETIRED_EVENTS[pattern];
    if (replacement) {
      found.push(`listens to ${pattern}, which is now ${replacement}`);
    }
  }
  if (entry.if && !entry.if.startsWith("js:")) {
    found.push(...retiredCelReferences(entry.if));
  }
  for (const action of entry.do) {
    for (const template of templateBodies(action.with)) {
      found.push(...retiredCelReferences(template));
    }
    if (action.action !== "move" || !action.with) continue;
    const input = action.with;
    const to = typeof input.to === "string" ? input.to : undefined;
    if (to && !to.includes("${") && RETIRED_PHASE_NAMES[to]) {
      found.push(
        to === "awaiting" || to === "await"
          ? `moves to "${to}": name the stage instead (in-review, waiting-on-reply, deploying, waiting-on-author) or the phase "waiting"`
          : `moves to "${to}", which is now "${RETIRED_PHASE_NAMES[to]}"`,
      );
    }
    const inputs = input.input;
    if (
      inputs &&
      typeof inputs === "object" &&
      !Array.isArray(inputs) &&
      "stage" in inputs
    ) {
      found.push(
        "passes `input.stage` to a move: the deploy environment is now `environment`",
      );
    }
  }
  return found;
}

/** The `${…}` bodies inside every string of a `with` value. */
function templateBodies(value: unknown): string[] {
  if (typeof value === "string") {
    return [...value.matchAll(/\$\{([^}]+)\}/g)].map((match) => match[1] ?? "");
  }
  if (Array.isArray(value)) return value.flatMap(templateBodies);
  if (value && typeof value === "object") {
    return Object.values(value).flatMap(templateBodies);
  }
  return [];
}

/** The automation index a schema error reports a missing (or empty) `label` for. */
function missingLabelAutomation(error: ErrorObject): number | undefined {
  const missing =
    error.keyword === "required" &&
    (error.params as { missingProperty?: string }).missingProperty === "label"
      ? error.instancePath.match(/^\/automations\/(\d+)$/)
      : error.keyword === "minLength"
        ? error.instancePath.match(/^\/automations\/(\d+)\/label$/)
        : null;
  return missing?.[1] !== undefined ? Number(missing[1]) : undefined;
}

function describeSchemaError(error: ErrorObject): string {
  const at = error.instancePath || "(root)";
  if (error.keyword === "additionalProperties") {
    const property = String(
      (error.params as { additionalProperty?: string }).additionalProperty,
    );
    if (at === "(root)" && property === "rules") {
      return `${at}: unknown property "rules" (this folder uses "automations:")`;
    }
    if (property === "kind" && at.endsWith("/with")) {
      return `${at}: unknown property "kind" (a move names its target stage in "to", for example to: in-review)`;
    }
    return `${at}: unknown property "${property}"`;
  }
  if (error.keyword === "enum") {
    return `${at} ${error.message ?? "is invalid"}: ${JSON.stringify(
      (error.params as { allowedValues?: unknown }).allowedValues,
    )}`;
  }
  return `${at} ${error.message ?? "is invalid"}`;
}

function firstLine(text: string): string {
  return text.split("\n")[0] ?? text;
}
