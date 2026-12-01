// The built-in types exist twice: as code (engines/task-types.ts, the
// manager's fallback before any type file loads) and as the shipped YAML
// (engines/automations/default-files.ts, written to automations/types/).
// They must describe the same types, or a fresh install and a broken type
// file would behave differently.
import { describe, expect, it } from "vitest";
import { shippedTypeDefinitions } from "../src/engines/automations/default-files.js";
import { builtinTaskTypes } from "../src/engines/task-types.js";

function shape(types: readonly ReturnType<typeof builtinTaskTypes>[number][]) {
  return types.map((type) => ({
    id: type.id,
    label: type.label,
    folder: type.folder,
    needs: type.needs,
    builtIn: type.builtIn,
    stages: type.stages.map((stage) => ({
      id: stage.id,
      label: stage.label,
      phase: stage.phase,
      behavior: stage.behavior ?? null,
    })),
  }));
}

describe("built-in types", () => {
  it("the code definitions and the shipped type files agree", () => {
    expect(shape(shippedTypeDefinitions())).toEqual(shape(builtinTaskTypes()));
  });
});
