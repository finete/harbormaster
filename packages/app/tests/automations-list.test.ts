// Component test for the Automations tab body (components/AutomationsList.tsx):
// the top level (one tile per type, General, Not loaded), the type drill-in
// and the degenerate states (docs/automations.md "UI"; docs/rules-page.md
// decision 12), rendered to static markup (no DOM needed; the component is
// purely presentational).
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type {
  Automation,
  AutomationFile,
  AutomationsListing,
  AutomationTypeEntry,
  TaskTypeDefinition,
} from "../src/preload/api";
import {
  AUTOMATIONS_OFF_BANNER,
  AutomationsList,
  type AutomationsListProps,
  ONLY_BROKEN_HINT,
} from "../src/renderer/src/components/AutomationsList";
import { LEGACY_REASON } from "../src/renderer/src/lib/automations-format";

function automation(
  id: string,
  file: string,
  overrides: Partial<Automation> = {},
): Automation {
  return {
    id,
    label: id,
    on: ["github.pr.*", "harbormaster.task.*", "x.y"],
    do: [{ action: "move", with: { to: "deploying" } }],
    file,
    line: 3,
    condition: { kind: "always" },
    ...overrides,
  };
}

const merged = automation("pr-merged", "types/development.yaml", {
  label: "PR merged",
  activity: {
    lastAt: "2026-11-14T10:00:00.000Z",
    lastOutcome: "applied",
    count: 2,
  },
});

const reviewRequest = automation("review-request", "general.yaml", {
  label: "Review request",
  do: [{ action: "createTask", with: { type: "review" } }],
});

function type(
  id: string,
  label: string,
  overrides: Partial<TaskTypeDefinition> = {},
): TaskTypeDefinition {
  return {
    id,
    label,
    folder: "worktree",
    needs: "branch",
    builtIn: true,
    stages: [
      { id: "backlog", label: "Backlog", phase: "backlog" },
      { id: "in-progress", label: "In progress", phase: "in-progress" },
      {
        id: "in-review",
        label: "In review",
        phase: "waiting",
        behavior: "review",
      },
      { id: "done", label: "Done", phase: "done" },
    ],
    ...overrides,
  };
}

function entry(
  id: string,
  label: string,
  automations: Automation[],
  overrides: Partial<AutomationTypeEntry> = {},
  typeOverrides: Partial<TaskTypeDefinition> = {},
): AutomationTypeEntry {
  return {
    type: type(id, label, typeOverrides),
    file: {
      file: `types/${id}.yaml`,
      path: `/state/automations/types/${id}.yaml`,
      scope: { kind: "type", typeId: id },
      automations,
      problems: [],
    },
    taskCount: 3,
    ...overrides,
  };
}

const general: AutomationFile = {
  file: "general.yaml",
  path: "/state/automations/general.yaml",
  scope: { kind: "general" },
  automations: [reviewRequest],
  problems: [],
};

const legacy: AutomationFile = {
  file: "legacy-repos/web.yaml",
  path: "/state/automations/legacy-repos/web.yaml",
  scope: { kind: "legacy-repo", repositoryId: "github.com/acme/web" },
  automations: [],
  problems: [],
};

const full: AutomationsListing = {
  types: [
    entry("development", "Development", [merged]),
    entry("review", "Review", [], { taskCount: 1 }, { folder: "pr-checkout" }),
    entry("chat", "Chat", [], { taskCount: 0 }, { folder: "in-place" }),
  ],
  general,
  legacy: [],
  enabled: true,
  activityWindowDays: 30,
  dir: "/state/automations",
};

function render(
  listing: Partial<AutomationsListing>,
  props: Partial<AutomationsListProps> = {},
): string {
  const noop = (): void => {};
  return renderToStaticMarkup(
    createElement(AutomationsList, {
      listing: { ...full, ...listing },
      drill: null,
      selected: null,
      now: Date.parse("2026-11-14T12:00:00.000Z"),
      onSelect: noop,
      onOpenType: noop,
      onBack: noop,
      onOpenFile: noop,
      onOpenFolder: noop,
      onRestoreDefaults: noop,
      onTurnOn: noop,
      ...props,
    }),
  );
}

/** Decode the few entities renderToStaticMarkup emits in text. */
function text(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

describe("AutomationsList: top level", () => {
  it("one tile per type: label, folder, phase-colored stage chips, counts", () => {
    const html = render({});
    expect(html).toContain('data-state="list"');
    for (const id of ["development", "review", "chat"]) {
      expect(html).toContain(`data-testid="automations-tile-${id}"`);
    }
    const dev = html.slice(
      html.indexOf('data-testid="automations-tile-development"'),
      html.indexOf('data-testid="automations-tile-review"'),
    );
    const plain = text(dev);
    expect(plain).toContain("Development");
    expect(plain).toContain("Own worktree");
    expect(plain).toContain("1 automation");
    expect(plain).toContain("3 tasks");
    for (const stage of ["Backlog", "In progress", "In review", "Done"]) {
      expect(plain).toContain(stage);
    }
    // Chips carry their phase (the color is a pure function of it).
    for (const phase of ["backlog", "in-progress", "waiting", "done"]) {
      expect(dev).toContain(`data-phase="${phase}"`);
    }
    expect(dev).toContain("bg-status-needsYou/15");
    expect(text(html)).toContain("PR checkout");
    expect(text(html)).toContain("In place");
    expect(text(html)).toContain("0 automations");
    expect(text(html)).toContain("0 tasks");
  });

  it("the General section lists its automations as rows; type automations are not repeated", () => {
    const html = render({});
    const plain = text(html);
    expect(plain).toContain(
      "General general.yaml · 1 automation · not tied to one type, run for every task",
    );
    expect(plain).toContain("Review request");
    expect(html).toContain(
      'data-testid="automation-row-general.yaml#review-request"',
    );
    expect(html).not.toContain(
      "automation-row-types/development.yaml#pr-merged",
    );
    expect(html).not.toContain("automations-not-loaded");
  });

  it("a tile whose file has problems says so", () => {
    const broken = entry("development", "Development", [], {}, {});
    broken.file = { ...broken.file, problems: ["types/development.yaml: bad"] };
    const html = render({ types: [broken] });
    expect(html).toContain('data-testid="automations-tile-broken"');
    expect(text(html)).toContain("file has problems");
  });

  it("Not loaded: legacy-repos files with their reason", () => {
    const html = render({ legacy: [legacy] });
    expect(html).toContain('data-testid="automations-not-loaded"');
    expect(text(html)).toContain("Not loaded");
    expect(text(html)).toContain("legacy-repos/web.yaml");
    expect(text(html)).toContain(LEGACY_REASON);
    // Core's own problem text wins when it gave one.
    const withReason = render({
      legacy: [{ ...legacy, problems: ["replaced by repository settings"] }],
    });
    expect(text(withReason)).toContain("replaced by repository settings");
    expect(text(withReason)).not.toContain(LEGACY_REASON);
  });

  it("no per-file or per-row actions (the top bar's Edit opens the folder)", () => {
    const html = render({});
    const section = html.slice(
      html.indexOf('data-testid="automations-file-general.yaml"'),
    );
    expect(section).not.toContain("<button");
  });
});

describe("AutomationsList: a type's drill-in", () => {
  const drilled = (props: Partial<AutomationsListProps> = {}): string =>
    render({ legacy: [legacy] }, { drill: "development", ...props });

  it("starts with the type's folder, needs and defaults, the stage flow with phase labels and behavior notes, then the type's automations", () => {
    const html = render(
      {
        types: [
          entry("development", "Development", [merged]),
          entry(
            "review",
            "Review",
            [],
            {},
            {
              folder: "pr-checkout",
              needs: "pull-request",
              defaults: { agent: "claude-code", prompt: "Be kind" },
            },
          ),
        ],
        legacy: [legacy],
      },
      { drill: "review" },
    );
    expect(html).toContain('data-drill="review"');
    const plain = text(html);
    const starts = html.slice(
      html.indexOf('data-testid="automations-starts-with"'),
      html.indexOf('data-testid="automations-flow"'),
    );
    expect(text(starts)).toContain(
      "Starts with Folder: PR checkout Needs: a pull request Agent: claude-code Model: default Prompt template",
    );
    // Stage flow.
    expect(html).toContain('data-testid="automations-flow-stage-in-review"');
    expect(plain).toContain("Waiting");
    expect(plain).toContain("Pushes the branch and opens or reuses the PR");
    expect(plain).toContain("No automations in this type.");
    // Only the drilled type is shown: no tiles, General or Not loaded.
    expect(html).not.toContain("automations-tile-");
    expect(html).not.toContain("automations-not-loaded");
  });

  it("lists the type's automations as the same rows, with a way back", () => {
    const html = drilled();
    expect(html).toContain('data-testid="automations-type-development"');
    expect(html).toContain(
      'data-testid="automation-row-types/development.yaml#pr-merged"',
    );
    const plain = text(html);
    expect(plain).toContain("PR merged");
    expect(plain).toContain("2h ago");
    expect(plain).toContain("+1");
    expect(plain).toContain("move → deploying");
    expect(html).toContain('data-dot="ok"');
    expect(html).toContain('data-testid="automations-back"');
  });

  it("a broken built-in file says it runs on the shipped definition", () => {
    const broken = entry("development", "Development", []);
    broken.file = {
      ...broken.file,
      problems: ["types/development.yaml:2: bad"],
    };
    const html = render({ types: [broken] }, { drill: "development" });
    expect(text(html)).toContain(
      "not loaded, running on the shipped definition",
    );
    expect(text(html)).toContain("line 2 · bad");
  });

  it("an unknown drill falls back to the top level", () => {
    const html = render({}, { drill: "gone" });
    expect(html).toContain('data-testid="automations-tiles"');
  });
});

describe("AutomationsList: degenerate states", () => {
  it("automations off: amber banner with Turn on, list dimmed", () => {
    const html = render({ enabled: false });
    expect(text(html)).toContain(AUTOMATIONS_OFF_BANNER);
    expect(AUTOMATIONS_OFF_BANNER).toBe(
      "Automations are turned off. They're loaded but never run.",
    );
    expect(html).toContain('data-testid="automations-turn-on"');
    expect(html).toContain("data-dimmed");
    expect(html).toContain("opacity-60");
    expect(html).not.toContain("—");
  });

  it("no files: empty state with Restore defaults and Open automations folder", () => {
    const html = render({ types: [] });
    expect(html).toContain('data-state="no-files"');
    expect(text(html)).toContain("No automations files");
    expect(html).toContain('data-testid="automations-restore-defaults"');
    expect(html).toContain('data-testid="automations-empty-open-folder"');
    expect(text(html)).toContain("Restore defaults");
    expect(text(html)).toContain("Open automations folder");
    expect(html).not.toContain("automations-tile-");
  });

  it("no files and an unknown folder: Open automations folder is disabled", () => {
    const html = render({ types: [] }, { onOpenFolder: undefined });
    expect(html).toMatch(
      /<button[^>]*disabled=""[^>]*data-testid="automations-empty-open-folder"|<button[^>]*data-testid="automations-empty-open-folder"[^>]*disabled=""/,
    );
  });

  it("only broken files: header, problems, one-line hint, Open in editor", () => {
    const broken = entry("development", "Development", []);
    broken.file = {
      ...broken.file,
      problems: [
        "types/development.yaml:7: automation `x`: `label` is required",
      ],
    };
    const html = render({
      types: [broken],
      general: {
        ...general,
        automations: [],
        problems: ["general.yaml:7: automation `x`: `label` is required"],
      },
    });
    const plain = text(html);
    expect(html).toContain('data-state="only-broken"');
    expect(plain).toContain(
      "general.yaml · not loaded · General automations currently do not run",
    );
    expect(plain).toContain("line 7 · automation `x`: `label` is required");
    expect(plain).toContain(ONLY_BROKEN_HINT);
    expect(ONLY_BROKEN_HINT).toBe(
      "Nothing is loaded. Fix the problem above and the automations will reload on the next refresh.",
    );
    expect(html).toContain('data-testid="automations-only-broken-open"');
    expect(plain).toContain("Open in editor");
  });
});
