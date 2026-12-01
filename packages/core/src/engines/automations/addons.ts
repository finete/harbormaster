// Engine: validate addons found under `<stateDir>/addons/<name>/`
// (`addon.json` + `source.mjs`). A broken addon (bad manifest, module that
// fails to load, a source that is not what it declares) is skipped with a
// problem, never fatal; an addon may not shadow a built-in (or an earlier
// addon's) source or stage-behavior id. Suggested automations are only
// reported, never activated. `provides.stages` (was `provides.awaitingKinds`,
// still read for one release with a deprecation warning). Pure: discovery/import is AddonAccess's job.

import type {
  AddonInfo,
  AddonStage,
  DiscoveredAddon,
  Source,
} from "../../contracts/automations.js";

export interface ValidatedAddons {
  /** Sources from addons that loaded, in discovery order. */
  sources: Source[];
  infos: AddonInfo[];
  /** One line per skipped addon / problem, for warnings. */
  problems: string[];
  /** Deprecation notes of addons that did load (reported once). */
  warnings: string[];
}

export function validateAddons(
  discovered: readonly DiscoveredAddon[],
  reservedSourceIds: ReadonlySet<string>,
  reservedBehaviorIds: ReadonlySet<string>,
): ValidatedAddons {
  const sources: Source[] = [];
  const infos: AddonInfo[] = [];
  const problems: string[] = [];
  const warnings: string[] = [];
  const takenSources = new Set(reservedSourceIds);
  const takenBehaviors = new Set(reservedBehaviorIds);

  for (const addon of discovered) {
    const result = validateOne(addon, takenSources, takenBehaviors);
    infos.push(result.info);
    if (result.info.loaded) {
      for (const source of result.sources) {
        takenSources.add(source.id);
        sources.push(source);
      }
      for (const stage of result.info.stages) takenBehaviors.add(stage.id);
      for (const warning of result.info.warnings ?? []) {
        warnings.push(`Addon ${result.info.name}: ${warning}`);
      }
    } else {
      problems.push(
        `Addon ${result.info.name} skipped: ${result.info.problems.join("; ")}`,
      );
    }
  }
  return { sources, infos, problems, warnings };
}

function validateOne(
  addon: DiscoveredAddon,
  takenSources: ReadonlySet<string>,
  takenBehaviors: ReadonlySet<string>,
): { info: AddonInfo; sources: Source[] } {
  const problems = [...addon.problems];
  const manifest = isRecord(addon.manifest) ? addon.manifest : undefined;
  if (!manifest && addon.problems.length === 0) {
    problems.push("addon.json is not an object");
  }
  const name =
    typeof manifest?.name === "string" && manifest.name.trim()
      ? manifest.name.trim()
      : addon.dirName;
  const version =
    typeof manifest?.version === "string" ? manifest.version : "0.0.0";
  if (manifest && typeof manifest.version !== "string") {
    problems.push("addon.json version must be a string");
  }
  const provides = isRecord(manifest?.provides) ? manifest.provides : {};
  if (manifest && !isRecord(manifest.provides)) {
    problems.push("addon.json provides must be an object");
  }

  const declaredSources = stringList(
    provides.sources,
    "provides.sources",
    problems,
  );
  const warnings: string[] = [];
  if (provides.awaitingKinds !== undefined && provides.stages === undefined) {
    warnings.push(
      "provides.awaitingKinds is deprecated: rename it to provides.stages (read as stages for one more release)",
    );
  }
  const stages = stageList(
    provides.stages !== undefined ? provides.stages : provides.awaitingKinds,
    provides.stages !== undefined
      ? "provides.stages"
      : "provides.awaitingKinds",
    problems,
  );
  for (const stage of stages) {
    if (takenBehaviors.has(stage.id)) {
      problems.push(`stage behavior "${stage.id}" shadows an existing one`);
    }
  }

  const exported = exportedSources(addon.module, problems);
  const sources: Source[] = [];
  for (const id of declaredSources) {
    if (takenSources.has(id)) {
      problems.push(`source "${id}" shadows an existing source`);
      continue;
    }
    const source = exported.find((candidate) => candidate.id === id);
    if (!source) {
      problems.push(`source.mjs does not export source "${id}"`);
      continue;
    }
    if (
      typeof source.snapshot !== "function" &&
      typeof source.subscribe !== "function"
    ) {
      problems.push(`source "${id}" has neither snapshot() nor subscribe()`);
      continue;
    }
    if (
      source.interval !== undefined &&
      (typeof source.interval !== "number" || source.interval < 0)
    ) {
      problems.push(`source "${id}" interval must be a non-negative number`);
      continue;
    }
    sources.push(source);
  }
  for (const source of exported) {
    if (!declaredSources.includes(source.id)) {
      problems.push(
        `source.mjs exports undeclared source "${source.id}" (list it in provides.sources)`,
      );
    }
  }

  const loaded = problems.length === 0;
  return {
    info: {
      name,
      version,
      ...(typeof manifest?.description === "string"
        ? { description: manifest.description }
        : {}),
      builtin: false,
      readOnly: false,
      sources: sources.map((source) => ({
        id: source.id,
        ...(typeof source.title === "string" && source.title.trim()
          ? { title: source.title.trim() }
          : {}),
        ...(source.interval !== undefined ? { interval: source.interval } : {}),
        ...(source.settingsSchema
          ? { settingsSchema: source.settingsSchema }
          : {}),
      })),
      stages,
      ...(addon.suggestedRules !== undefined
        ? { suggestedRules: addon.suggestedRules }
        : {}),
      loaded,
      problems,
      ...(warnings.length > 0 ? { warnings } : {}),
    },
    sources: loaded ? sources : [],
  };
}

/** `export default source | [sources]`, `export const sources = [...]`, or `export const source`. */
function exportedSources(
  module: Record<string, unknown> | undefined,
  problems: string[],
): Source[] {
  if (!module) return [];
  const candidates: unknown[] = [];
  for (const key of ["default", "sources", "source"]) {
    const value = module[key];
    if (value === undefined) continue;
    if (Array.isArray(value)) candidates.push(...value);
    else candidates.push(value);
  }
  const sources: Source[] = [];
  for (const candidate of candidates) {
    if (isRecord(candidate) && typeof candidate.id === "string") {
      if (!sources.some((source) => source.id === candidate.id)) {
        sources.push(candidate as unknown as Source);
      }
    } else {
      problems.push("source.mjs exports something that is not a source");
    }
  }
  return sources;
}

function stringList(value: unknown, at: string, problems: string[]): string[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.some((entry) => typeof entry !== "string" || !entry.trim())
  ) {
    problems.push(`${at} must be a list of non-empty strings`);
    return [];
  }
  return value as string[];
}

function stageList(
  value: unknown,
  at: string,
  problems: string[],
): AddonStage[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    problems.push(`${at} must be a list`);
    return [];
  }
  const stages: AddonStage[] = [];
  for (const entry of value) {
    if (
      !isRecord(entry) ||
      typeof entry.id !== "string" ||
      typeof entry.label !== "string"
    ) {
      problems.push(`${at} entries need an id and a label`);
      continue;
    }
    stages.push({
      id: entry.id,
      label: entry.label,
      ...(typeof entry.description === "string"
        ? { description: entry.description }
        : {}),
    });
  }
  return stages;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
