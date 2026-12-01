// Engine: the pure planner of the one-time rules → automations folder
// migration (docs/automations.md A10). The access layer reads the old
// `rules/` folder and writes what this returns; nothing here touches disk.
//
//   rules.yaml byte-equal to a shipped default     → the new default files
//   (any released DEFAULT_RULES_YAML, or a `movers` variant: only that
//   variant's automations)
//   rules.yaml otherwise                           → each rule translated
//   mechanically (translate.ts) into general.yaml; the built-in type files
//   are written from the defaults minus every default rule id the user's file
//   deleted or edited (an edited default stays in general.yaml, translated;
//   a deleted one is not re-added)
//   repos/**                                       → legacy-repos/ (listed,
//   never loaded)

import { parseDocument } from "yaml";
import type {
  AutomationsMigrationPlan,
  LegacyRulesFolder,
} from "../../contracts/automations.js";
import {
  GENERAL_AUTOMATIONS_FILE,
  LEGACY_REPOS_DIR,
  typeFileName,
} from "./automation-files.js";
import {
  DEFAULT_GENERAL_HEADER,
  defaultAutomationBlocks,
  defaultAutomationFiles,
  defaultTypeYaml,
} from "./default-files.js";
import {
  legacyDefaultRuleBlocks,
  shippedDefaultMovers,
} from "./legacy-defaults.js";
import { translateRulesYaml } from "./translate.js";

/** What the planner decided, for the plan's writer and for tests. */
export interface MigrationPlanResult {
  plan: AutomationsMigrationPlan;
  /** `rules.yaml` was byte-equal to a shipped default (or absent): the new defaults replace it. */
  defaultsReplaced: boolean;
  /** Default rule ids the user's file deleted. */
  deletedDefaults: string[];
  /** Default rule ids the user's file edited (kept in general.yaml, translated). */
  editedDefaults: string[];
  /** What the translator kept verbatim (empty when everything translated). */
  problems: string[];
  /** The legacy per-repository files moved to `legacy-repos/` (new-folder-relative). */
  legacyRepoFiles: string[];
}

/** Rule ids the pre-rename defaults shipped (the new defaults keep them). */
function legacyDefaultRules(): Map<string, unknown> {
  const rules = new Map<string, unknown>();
  for (const block of legacyDefaultRuleBlocks()) {
    const list = parseDocument(`rules:\n${block.yaml}`).toJS() as {
      rules?: Array<{ id?: string }>;
    };
    for (const rule of list.rules ?? []) {
      if (rule.id) rules.set(rule.id, normalizeRule(rule));
    }
  }
  return rules;
}

/** A rule's meaningful content (whitespace in a folded condition does not count as an edit). */
function normalizeRule(rule: unknown): unknown {
  if (!rule || typeof rule !== "object") return rule;
  const {
    id,
    label,
    description,
    on,
    if: condition,
    do: actions,
  } = rule as Record<string, unknown>;
  return {
    id,
    label,
    description,
    on: Array.isArray(on) ? on : [on],
    if:
      typeof condition === "string"
        ? condition.replace(/\s+/g, " ").trim()
        : condition,
    do: actions,
  };
}

/** Plan the migration of the old rules folder. `date` is `YYYYMMDD`. */
export function planRulesMigration(
  legacy: LegacyRulesFolder,
  date: string,
): MigrationPlanResult {
  const legacyRepos: Record<string, string> = {};
  for (const repo of legacy.repos) {
    const relative = repo.file.replace(/^repos\//, "");
    legacyRepos[`${LEGACY_REPOS_DIR}/${relative}`] = repo.text;
  }
  const base = {
    deletedDefaults: [] as string[],
    editedDefaults: [] as string[],
    problems: [] as string[],
    legacyRepoFiles: Object.keys(legacyRepos),
  };
  const text = legacy.rulesYaml;

  // Absent, or byte-equal to a shipped default: the new defaults.
  const shipped = text === undefined ? undefined : shippedDefaultMovers(text);
  if (text === undefined || shipped) {
    return {
      ...base,
      plan: {
        date,
        files: defaultAutomationFiles(shipped ? { movers: shipped } : {}),
        legacyRepos,
      },
      defaultsReplaced: true,
    };
  }

  // Edited: translate what the user has, keep their defaults they edited,
  // and do not bring back the defaults they removed.
  const known = legacyDefaultRules();
  const userRules = userRuleList(text);
  const unedited = new Set<string>();
  const edited: string[] = [];
  if (userRules) {
    for (const rule of userRules) {
      const id = (rule as { id?: unknown }).id;
      if (typeof id !== "string" || !known.has(id)) continue;
      if (
        JSON.stringify(normalizeRule(rule)) === JSON.stringify(known.get(id))
      ) {
        unedited.add(id);
      } else {
        edited.push(id);
      }
    }
  }
  const present = new Set([...unedited, ...edited]);
  // Only meaningful when the file parsed as a rules list; otherwise nothing
  // can be said about deletions and the type files get their full defaults.
  const deleted = userRules
    ? [...known.keys()].filter((id) => !present.has(id))
    : [];
  const typeScoped = new Set(
    defaultAutomationBlocks()
      .filter((block) => block.scope !== "general")
      .map((block) => block.id),
  );
  // The type files supply the unedited defaults; they leave out what the
  // user deleted or edited.
  const exclude = new Set(
    [...edited, ...deleted].filter((id) => typeScoped.has(id)),
  );
  const dropIds = new Set([...unedited].filter((id) => typeScoped.has(id)));

  const files: Record<string, string> = {};
  for (const id of ["development", "review", "chat"]) {
    files[typeFileName(id)] = defaultTypeYaml(id, { exclude }) as string;
  }
  const note = `# Migrated from rules/rules.yaml (backup: rules.bak-${date}/). The default rules you had not changed now live in the type files (types/); everything else is here, translated.`;
  const translated = translateRulesYaml(text, {
    dropIds,
    header: `${DEFAULT_GENERAL_HEADER}#\n${note}`,
  });
  files[GENERAL_AUTOMATIONS_FILE] = translated.changed
    ? translated.yaml
    : `${note}\n# Not translated: ${translated.problems.join("; ")}\n${text}`;
  return {
    ...base,
    plan: { date, files, legacyRepos },
    defaultsReplaced: false,
    deletedDefaults: deleted,
    editedDefaults: edited,
    problems: translated.problems,
  };
}

/** The rule objects of a rules file, `undefined` when it is not a parsable rules list. */
function userRuleList(text: string): unknown[] | undefined {
  const document = parseDocument(text);
  if (document.errors.length > 0) return undefined;
  const data = document.toJS() as { rules?: unknown } | null;
  return Array.isArray(data?.rules) ? data.rules : undefined;
}

/** Marker text for the inbox item that tells the user about moved-aside per-repository files. */
export function legacyReposInboxText(files: readonly string[]): {
  title: string;
  body: string;
} {
  return {
    title: "Per-repository rules were moved aside",
    body: `Automations no longer have per-repository files. ${files.length} file${
      files.length === 1 ? " was" : "s were"
    } moved to automations/legacy-repos/ and are not loaded: ${files
      .map((file) => file.replace(`${LEGACY_REPOS_DIR}/`, ""))
      .join(", ")}. Copy what you still need into general.yaml or a type file.`,
  };
}
