// Task types for the renderer's "+ New task ▾" menu and the composer's type
// switch (docs/language.md N9, docs/automations.md "UI"): core's
// `listTaskTypes` (built-in types first, then the user's), shared by one
// subscription per window and re-read on every refresh tick (a type file
// edited by hand shows up). Until the first read lands (or when core cannot
// answer) the three built-in types stand in, so the menu and the switch are
// never empty. Pure helpers (`typeSwitchStyle`, `defaultTypeId`) are free of
// React (tests/new-task-type.test.ts).

import { useSyncExternalStore } from "react";
import type { TaskFolderSetup, TaskTypeDefinition } from "../../../preload/api";
import { configValuesStore } from "./config-values";
import { createSharedStore } from "./shared-store";

/** What the menu and the switch need of a type (a `TaskTypeDefinition` satisfies it). */
export type TypeChoice = Pick<
  TaskTypeDefinition,
  "id" | "label" | "description" | "folder"
>;

/** The shipped types, as `engines/task-types.ts` defines them, until core answers. */
export const FALLBACK_TYPES: readonly TypeChoice[] = [
  {
    id: "development",
    label: "Development",
    description: "Its own branch and worktree, through review and merge",
    folder: "worktree",
  },
  {
    id: "review",
    label: "Review",
    description: "Check out a pull request and review it",
    folder: "pr-checkout",
  },
  {
    id: "chat",
    label: "Chat",
    description: "Ask questions in place, no branch or worktree",
    folder: "in-place",
  },
];

/** At most this many types are a segmented control; beyond it, a dropdown (docs/language.md N9). */
export const MAX_SEGMENTED_TYPES = 3;

export type TypeSwitchStyle = "segmented" | "dropdown";

export function typeSwitchStyle(count: number): TypeSwitchStyle {
  return count <= MAX_SEGMENTED_TYPES ? "segmented" : "dropdown";
}

/** The hint a type's switch option and menu row carry: its description, else its folder setup. */
export function typeHint(type: TypeChoice): string {
  return type.description ?? FOLDER_HINTS[type.folder];
}

const FOLDER_HINTS: Readonly<Record<TaskFolderSetup, string>> = {
  worktree: "Its own branch + worktree",
  "pr-checkout": "Checks out a pull request's head branch",
  "in-place": "Runs in place: no branch or worktree",
};

/**
 * The type "+ New task" opens on: `launch.defaultType` when it names a
 * loaded type, else Development (docs/language.md "config.json").
 */
export function defaultTypeId(
  configured: unknown,
  types: readonly Pick<TaskTypeDefinition, "id">[],
): string {
  if (
    typeof configured === "string" &&
    types.some((type) => type.id === configured)
  ) {
    return configured;
  }
  return "development";
}

const typesStore = createSharedStore<readonly TypeChoice[]>(
  FALLBACK_TYPES,
  (set) => {
    const core = window.harbormaster?.core;
    if (!core?.listTaskTypes) return () => {};
    let seq = 0;
    const read = (): void => {
      const mine = ++seq;
      core
        .listTaskTypes()
        .then((types) => {
          if (mine === seq && types.length > 0) set(types);
        })
        .catch(() => {
          // Keep what we have (the built-ins at first).
        });
    };
    read();
    return core.onRefreshed(read);
  },
);

/** Every loaded task type (the built-ins until core answers). */
export function useTaskTypes(): readonly TypeChoice[] {
  return useSyncExternalStore(typesStore.subscribe, typesStore.getSnapshot);
}

/** The type id "+ New task" opens on (`launch.defaultType`, read from the live settings). */
export function useDefaultTypeId(): string {
  const types = useTaskTypes();
  const values = useSyncExternalStore(
    configValuesStore.subscribe,
    configValuesStore.getSnapshot,
  )?.values;
  return defaultTypeId(values?.["launch.defaultType"], types);
}
