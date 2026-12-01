// The built-in types are defined once, in engines/task-types.ts; the shipped
// type files (engines/automations/default-files.ts) are written from them.
// The loader must read those files back into the same definitions, or a
// fresh install and a broken type file would behave differently.
import { describe, expect, it } from "vitest";
import { shippedTypeDefinitions } from "../src/engines/automations/default-files.js";
import { builtinTaskTypes } from "../src/engines/task-types.js";

// The shipped YAML is generated from the code definitions; reading it back
// must give them exactly (labels, descriptions, icons, stages, behaviors).
function shape(types: readonly ReturnType<typeof builtinTaskTypes>[number][]) {
  return JSON.parse(JSON.stringify(types));
}

describe("built-in types", () => {
  it("the code definitions and the shipped type files agree", () => {
    expect(shape(shippedTypeDefinitions())).toEqual(shape(builtinTaskTypes()));
  });
});
