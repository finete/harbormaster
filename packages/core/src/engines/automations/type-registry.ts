// Engine: the task-type registry as the automations folder defines it
// (docs/automations.md A1-A3) and the Automations page listing built from
// it. Pure: parsed files in, definitions / listing out.
//
// A built-in type file that is missing or fails to load falls back to its
// shipped definition (its automations do not load, its file shows the
// problems): a broken file never takes the type away (A2). A user type file
// that fails to load contributes nothing; its tasks keep their stored
// `type` / `stage` and show under All tasks with the stage id as label.

import type {
  AutomationFile,
  AutomationsListing,
  AutomationTypeEntry,
} from "../../contracts/automations.js";
import type { Task } from "../../contracts/model.js";
import type { TaskTypeDefinition } from "../../contracts/stages.js";
import {
  BUILTIN_TASK_TYPE_IDS,
  type ParsedAutomationFile,
  typeFileName,
} from "./automation-files.js";
import { shippedTypeDefinitions } from "./default-files.js";
import { taskTypeOf } from "./views.js";

/**
 * Every loaded type, built-in ones first in their fixed order (Development,
 * Review, Chat) then user types by label. Built-ins whose file did not load
 * come from the shipped definitions.
 */
export function resolveTaskTypes(
  files: readonly ParsedAutomationFile[],
): TaskTypeDefinition[] {
  const loaded = new Map<string, TaskTypeDefinition>();
  for (const file of files) {
    if (file.definition) loaded.set(file.definition.id, file.definition);
  }
  const builtins = BUILTIN_TASK_TYPE_IDS.map(
    (id) =>
      loaded.get(id) ?? shippedTypeDefinitions().find((type) => type.id === id),
  ).filter((type): type is TaskTypeDefinition => type !== undefined);
  const users = [...loaded.values()]
    .filter((type) => !BUILTIN_TASK_TYPE_IDS.includes(type.id))
    .sort((a, b) => a.label.localeCompare(b.label));
  return [...builtins, ...users];
}

/** The file entry for a built-in type whose file is not on disk. */
function missingTypeFile(typeId: string, dir: string): AutomationFile {
  const file = typeFileName(typeId);
  return {
    file,
    path: dir ? `${dir}/${file}` : file,
    scope: { kind: "type", typeId },
    automations: [],
    problems: [
      `${file}: the file is missing (the shipped definition is used; "Restore defaults" writes it back)`,
    ],
  };
}

/** The General file entry when `general.yaml` is not on disk. */
function missingGeneralFile(dir: string): AutomationFile {
  return {
    file: "general.yaml",
    path: dir ? `${dir}/general.yaml` : "general.yaml",
    scope: { kind: "general" },
    automations: [],
    problems: [
      'general.yaml: the file is missing ("Restore defaults" writes it back)',
    ],
  };
}

/**
 * The Automations page's listing (without activity, enabled and window,
 * which the manager fills): a tile per type with its file and task count,
 * General, the moved-aside legacy files, and user type files that did not
 * load.
 */
export function buildAutomationsListing(
  files: readonly ParsedAutomationFile[],
  tasks: readonly Task[],
  dir: string,
): Pick<AutomationsListing, "types" | "general" | "legacy" | "broken" | "dir"> {
  const types = resolveTaskTypes(files);
  const counts = new Map<string, number>();
  for (const task of tasks) {
    if (task.archivedAt) continue;
    const id = taskTypeOf(task);
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const entries: AutomationTypeEntry[] = types.map((type) => ({
    type,
    file:
      files.find(
        (file) => file.scope.kind === "type" && file.scope.typeId === type.id,
      ) ?? missingTypeFile(type.id, dir),
    taskCount: counts.get(type.id) ?? 0,
  }));
  const loadedIds = new Set(types.map((type) => type.id));
  const broken = files
    .filter(
      (file) =>
        file.scope.kind === "type" &&
        !loadedIds.has(file.scope.typeId) &&
        !BUILTIN_TASK_TYPE_IDS.includes(file.scope.typeId),
    )
    .map(stripDefinition);
  return {
    types: entries.map((entry) => ({
      ...entry,
      file: stripDefinition(entry.file),
    })),
    general: stripDefinition(
      files.find((file) => file.scope.kind === "general") ??
        missingGeneralFile(dir),
    ),
    legacy: files
      .filter(
        (file) =>
          file.scope.kind === "legacy-repo" ||
          file.scope.kind === "untranslated",
      )
      .map(stripDefinition),
    broken,
    dir,
  };
}

function stripDefinition(file: AutomationFile): AutomationFile {
  const { definition: _definition, ...rest } = file as ParsedAutomationFile;
  return rest;
}
