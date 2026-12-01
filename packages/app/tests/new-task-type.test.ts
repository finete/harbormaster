// The composer's type switch and the "+ New task ▾" menu (lib/task-types.ts,
// components/NewTaskPickers.tsx's TypeSwitch, components/NewTaskMenu.tsx):
// segmented up to three types, a dropdown beyond; every type listed with its
// description; the default type from `launch.defaultType`.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TypeSwitch } from "../src/renderer/src/components/NewTaskPickers";
import {
  defaultTypeId,
  FALLBACK_TYPES,
  MAX_SEGMENTED_TYPES,
  type TypeChoice,
  typeHint,
  typeSwitchStyle,
} from "../src/renderer/src/lib/task-types";

const extra: TypeChoice = {
  id: "research",
  label: "Research",
  folder: "in-place",
  description: "Read and summarise",
};

function render(types: readonly TypeChoice[], value: string): string {
  return renderToStaticMarkup(
    createElement(TypeSwitch, { value, types, onChange: () => {} }),
  );
}

describe("type switch style", () => {
  it("is segmented up to three types and a dropdown beyond", () => {
    expect(MAX_SEGMENTED_TYPES).toBe(3);
    expect(typeSwitchStyle(1)).toBe("segmented");
    expect(typeSwitchStyle(3)).toBe("segmented");
    expect(typeSwitchStyle(4)).toBe("dropdown");
    expect(typeSwitchStyle(9)).toBe("dropdown");
  });

  it("the built-in three render as a segmented control with their names", () => {
    const html = render(FALLBACK_TYPES, "review");
    expect(html).toContain('data-style="segmented"');
    expect(html).toContain('data-value="review"');
    expect(html).toContain('role="radiogroup"');
    for (const type of FALLBACK_TYPES) {
      expect(html).toContain(`data-testid="new-task-type-${type.id}"`);
      expect(html).toContain(type.label);
    }
    // The old Task / Review / Chat wording is gone.
    expect(html).not.toContain(">Task<");
    expect(html).toMatch(
      /aria-checked="true"[^>]*data-testid="new-task-type-review"|data-testid="new-task-type-review"[^>]*aria-checked="true"/,
    );
  });

  it("a fourth type turns it into a dropdown showing the current type", () => {
    const html = render([...FALLBACK_TYPES, extra], "research");
    expect(html).toContain('data-style="dropdown"');
    expect(html).toContain('data-value="research"');
    expect(html).toContain("Research");
    expect(html).not.toContain('role="radiogroup"');
  });
});

describe("type hints and the default type", () => {
  it("a type's hint is its description, else its folder setup", () => {
    expect(typeHint(extra)).toBe("Read and summarise");
    expect(typeHint({ id: "x", label: "X", folder: "worktree" })).toBe(
      "Its own branch + worktree",
    );
    expect(typeHint({ id: "x", label: "X", folder: "pr-checkout" })).toMatch(
      /pull request/,
    );
    expect(typeHint({ id: "x", label: "X", folder: "in-place" })).toMatch(
      /no branch or worktree/,
    );
  });

  it("the stand-in types are the three shipped ones, Development first", () => {
    expect(FALLBACK_TYPES.map((type) => type.id)).toEqual([
      "development",
      "review",
      "chat",
    ]);
  });

  it("launch.defaultType must name a loaded type; anything else is Development", () => {
    const types = [...FALLBACK_TYPES, extra];
    expect(defaultTypeId("chat", types)).toBe("chat");
    expect(defaultTypeId("research", types)).toBe("research");
    expect(defaultTypeId("gone", types)).toBe("development");
    expect(defaultTypeId(undefined, types)).toBe("development");
    expect(defaultTypeId(3, types)).toBe("development");
  });
});
