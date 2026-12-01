// biome-ignore-all lint/suspicious/noTemplateCurlyInString: automation templates are literal `${…}` strings.
// The mechanical rules → automations translator (docs/automations.md A11):
// every pre-rename default rule, edited samples, and untranslatable input
// (kept verbatim with a problem line, never a silent no-match).

import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { parseAutomationFile } from "../src/engines/automations/automation-files.js";
import {
  LEGACY_DEFAULT_RULES_YAML,
  legacyDefaultRuleBlocks,
  legacyDefaultRulesYaml,
  shippedDefaultMovers,
} from "../src/engines/automations/legacy-defaults.js";
import {
  translateCelExpression,
  translatePriorityFilter,
  translateRulesYaml,
} from "../src/engines/automations/translate.js";
import { stageOfLegacyKind } from "../src/utilities/legacy-task-state.js";

interface Loaded {
  automations: Array<{
    id: string;
    on: string | string[];
    if?: string;
    do: Array<{ action: string; with?: Record<string, unknown> }>;
  }>;
}

const load = (yaml: string): Loaded => parseYaml(yaml) as Loaded;
const ruleOf = (yaml: string, id: string) =>
  load(yaml).automations.find((automation) => automation.id === id);
const parseGeneral = (yaml: string) =>
  parseAutomationFile({
    file: "general.yaml",
    path: "/state/automations/general.yaml",
    scope: { kind: "general" },
    text: yaml,
  });

describe("translating every pre-rename default rule", () => {
  const translated = translateRulesYaml(LEGACY_DEFAULT_RULES_YAML);

  it("translates the whole default file without problems, into a file the loader accepts", () => {
    expect(translated.problems).toEqual([]);
    expect(translated.yaml.startsWith("# Harbormaster rules")).toBe(true);
    expect(translated.yaml).toContain("\nautomations:\n");
    expect(translated.yaml).not.toContain("\nrules:");
    const parsed = parseGeneral(translated.yaml);
    expect(parsed.problems).toEqual([]);
    expect(parsed.automations).toHaveLength(9);
  });

  it("keeps comments and the folded conditions' meaning", () => {
    expect(translated.yaml).toContain(
      "# A merged PR enters the first deployment stage",
    );
  });

  it("PR merged: working or awaiting-review → in-progress phase or in-review stage; move to deploying", () => {
    const rule = ruleOf(translated.yaml, "pr-merged-enter-deploy");
    expect(rule?.if).toContain(
      '(task.phase == "in-progress" || (task.phase == "waiting" && task.stage == "in-review"))',
    );
    expect(rule?.do).toEqual([{ action: "move", with: { to: "deploying" } }]);
  });

  it("Needs changes, Review requested: states and kinds become phases and stages; targets become stages", () => {
    const needs = ruleOf(translated.yaml, "review-changes-requested");
    expect(needs?.if).toContain(
      'task.phase == "waiting" && task.stage == "in-review"',
    );
    expect(needs?.do).toEqual([
      { action: "move", with: { to: "in-progress" } },
    ]);
    const requested = ruleOf(translated.yaml, "review-requested-enter-review");
    expect(requested?.if).toContain('task.phase == "in-progress"');
    expect(requested?.do).toEqual([
      { action: "move", with: { to: "in-review" } },
    ]);
  });

  it("Pipeline added: awaiting.stageId → environment.id, deployment.stages → environments", () => {
    const rule = ruleOf(translated.yaml, "deploy-adopt-first-stage");
    expect(rule?.if).toBe(
      'task.phase == "waiting" && task.stage == "deploying" && task.environment.id == "__production" && repo != null && size(repo.deployment.environments) > 0',
    );
    expect(rule?.do).toEqual([{ action: "move", with: { to: "deploying" } }]);
  });

  it("Stage deployed: input.stage → environment; Fully deployed: done unchanged", () => {
    const advance = ruleOf(translated.yaml, "deploy-advance-stage");
    expect(advance?.if).toContain(
      'facts["version-endpoint"].?stageId.orValue("") == task.environment.id',
    );
    expect(advance?.do).toEqual([
      {
        action: "move",
        with: {
          to: "deploying",
          environment: '${facts["version-endpoint"].next}',
        },
      },
    ]);
    const land = ruleOf(translated.yaml, "deploy-land");
    expect(land?.do).toEqual([{ action: "move", with: { to: "done" } }]);
  });

  it("reviewer rules: awaiting → waiting, working → in-progress, done unchanged; the inbox rule is untouched", () => {
    const activity = ruleOf(translated.yaml, "reviewer-author-activity");
    expect(activity?.if).toBe(
      'task.pr != null && task.pr.role == "reviewer" && task.phase == "waiting"',
    );
    expect(activity?.do).toEqual([
      { action: "move", with: { to: "in-progress" } },
    ]);
    expect(ruleOf(translated.yaml, "reviewer-pr-closed")?.do).toEqual([
      { action: "move", with: { to: "done" } },
    ]);
    const inbox = ruleOf(translated.yaml, "review-requested-inbox");
    const original = ruleOf(
      LEGACY_DEFAULT_RULES_YAML.replace("\nrules:", "\nautomations:"),
      "review-requested-inbox",
    );
    expect(inbox).toEqual(original);
  });

  it("each block translates on its own, and the old defaults' hashes are recognized", () => {
    for (const block of legacyDefaultRuleBlocks()) {
      const result = translateRulesYaml(`rules:\n${block.yaml}`);
      expect(result.problems).toEqual([]);
      expect(parseGeneral(result.yaml).problems).toEqual([]);
    }
    expect(shippedDefaultMovers(LEGACY_DEFAULT_RULES_YAML)).toEqual([
      "github-review",
      "deployment-pipeline",
    ]);
    expect(shippedDefaultMovers(legacyDefaultRulesYaml([]))).toEqual([]);
    expect(
      shippedDefaultMovers(legacyDefaultRulesYaml(["github-review"])),
    ).toEqual(["github-review"]);
    expect(
      shippedDefaultMovers(legacyDefaultRulesYaml(["deployment-pipeline"])),
    ).toEqual(["deployment-pipeline"]);
    expect(
      shippedDefaultMovers(`${LEGACY_DEFAULT_RULES_YAML}# edited\n`),
    ).toBeUndefined();
  });
});

describe("translateCelExpression", () => {
  const cel = (
    expression: string,
    context?: Parameters<typeof translateCelExpression>[1],
  ) => translateCelExpression(expression, context);

  it("task.state comparisons, either side, `in` lists, all four states", () => {
    expect(cel('task.state == "working"').expression).toBe(
      'task.phase == "in-progress"',
    );
    expect(cel("task.state != 'awaiting'").expression).toBe(
      "task.phase != 'waiting'",
    );
    expect(cel('"working" == task.state').expression).toBe(
      '"in-progress" == task.phase',
    );
    expect(
      cel('task.state in ["backlog", "working", "awaiting", "done"]')
        .expression,
    ).toBe('task.phase in ["backlog", "in-progress", "waiting", "done"]');
  });

  it("awaiting kinds become stages, each shipped kind and an addon kind", () => {
    for (const [kind, stage] of [
      ["review", "in-review"],
      ["slack", "waiting-on-reply"],
      ["deploy", "deploying"],
      ["author-response", "waiting-on-author"],
      ["jira-qa", "jira-qa"],
    ] as const) {
      expect(cel(`task.awaiting.kind == "${kind}"`).expression).toBe(
        `task.stage == "${stage}"`,
      );
      expect(stageOfLegacyKind(kind)).toBe(stage);
    }
    expect(cel('task.awaiting.kind in ["review", "slack"]').expression).toBe(
      'task.stage in ["in-review", "waiting-on-reply"]',
    );
  });

  it("environment, permalink, null checks, deployment.stages, stateChangedAt, facts.harbormaster", () => {
    expect(cel("task.awaiting.stageId == facts.x.y").expression).toBe(
      "task.environment.id == facts.x.y",
    );
    expect(cel('task.awaiting.stageLabel == "Pre"').expression).toBe(
      'task.environment.label == "Pre"',
    );
    expect(cel("task.awaiting.permalink != null").expression).toBe(
      "task.stageInputs.permalink != null",
    );
    expect(cel("task.awaiting != null && task.pr != null").expression).toBe(
      'task.phase == "waiting" && task.pr != null',
    );
    expect(cel("task.awaiting == null").expression).toBe(
      'task.phase != "waiting"',
    );
    expect(cel("size(repo.deployment.stages) > 0").expression).toBe(
      "size(repo.deployment.environments) > 0",
    );
    expect(cel("task.stateChangedAt < event.time").expression).toBe(
      "task.phaseChangedAt < event.time",
    );
    expect(cel('facts.harbormaster.state == "awaiting"').expression).toBe(
      'facts.harbormaster.phase == "waiting"',
    );
    expect(cel('facts.harbormaster.awaitingKind == "deploy"').expression).toBe(
      'facts.harbormaster.stage == "deploying"',
    );
    expect(cel('facts.harbormaster.stageId == "pre"').expression).toBe(
      'facts.harbormaster.environment == "pre"',
    );
  });

  it("leaves other string literals and other `state` fields alone", () => {
    const text =
      'task.branch == "working" && facts.github.state == "merged" && task.pr.state != "closed"';
    expect(cel(text)).toEqual({ expression: text, problems: [] });
  });

  it("the old event data values of a retired event", () => {
    expect(
      cel('event.data.to == "working" && event.data.from == "awaiting"', {
        eventData: "state",
      }).expression,
    ).toBe('event.data.to == "in-progress" && event.data.from == "waiting"');
    expect(
      cel('event.data.to == "review"', { eventData: "awaitingKind" })
        .expression,
    ).toBe('event.data.to == "in-review"');
    // Not translated when the automation listens to several retired events.
    expect(cel('event.data.to == "working"', { eventData: "mixed" })).toEqual({
      expression: 'event.data.to == "working"',
      problems: [
        "event.data.to/from is read in an automation that listens to several retired events",
      ],
    });
  });

  it("anything it cannot translate comes back verbatim with a problem", () => {
    for (const expression of [
      'task.state + "x" == "y"',
      "task.state == other",
      'task.state == "working" && has(task.awaiting.foo)',
      'task.awaiting.kind == "review" && task.awaiting',
    ]) {
      const result = cel(expression);
      expect(result.expression, expression).toBe(expression);
      expect(result.problems.length, expression).toBeGreaterThan(0);
    }
    expect(cel('task.state == "dev"')).toEqual({
      expression: 'task.state == "dev"',
      problems: ['cannot translate a state name "dev"'],
    });
  });
});

describe("translating edited samples", () => {
  const edited = `# my notes
rules:
  # keep me posted
  - id: mine
    label: Mine
    on: [harbormaster.task.stateChanged, github.pr.*]
    if: task.state == "awaiting" && task.awaiting.kind == "slack" && task.awaiting.permalink != ""
    do:
      - action: move
        with: { to: awaiting, kind: slack, input: { permalink: 'https://x' } }
      - action: inbox
        with:
          title: 'Now \${task.state} (\${task.awaiting.kind})'
  - id: deploy-it
    label: Deploy it
    on: github.pr.*
    do:
      - action: move
        with:
          to: awaiting
          kind: deploy
          input: { stage: pre }
          enter: true
  - id: default-kind
    label: Default kind
    on: github.pr.*
    do: [{ action: move, with: { to: awaiting } }]
  - id: back
    label: Back
    on: github.pr.*
    do: [{ action: move, with: { to: working, kind: review } }]
  - id: js
    label: JS
    on: github.pr.*
    if: "js:./checks.mjs#fn"
    do: [{ action: "js:./actions.mjs#custom" }]
`;

  it("translates events, conditions, moves and templates, keeping the user's comments", () => {
    const result = translateRulesYaml(edited);
    expect(result.problems).toEqual([]);
    expect(result.yaml).toContain("# my notes");
    expect(result.yaml).toContain("# keep me posted");
    const mine = ruleOf(result.yaml, "mine");
    expect(mine?.on).toEqual(["harbormaster.task.phaseChanged", "github.pr.*"]);
    expect(mine?.if).toBe(
      'task.phase == "waiting" && task.stage == "waiting-on-reply" && task.stageInputs.permalink != ""',
    );
    expect(mine?.do).toEqual([
      {
        action: "move",
        with: { to: "waiting-on-reply", input: { permalink: "https://x" } },
      },
      {
        action: "inbox",
        with: { title: "Now ${task.phase} (${task.stage})" },
      },
    ]);
    expect(ruleOf(result.yaml, "deploy-it")?.do).toEqual([
      {
        action: "move",
        with: { to: "deploying", environment: "pre", enter: true },
      },
    ]);
    // `to: awaiting` without a kind meant review.
    expect(ruleOf(result.yaml, "default-kind")?.do).toEqual([
      { action: "move", with: { to: "in-review" } },
    ]);
    expect(ruleOf(result.yaml, "back")?.do).toEqual([
      { action: "move", with: { to: "in-progress" } },
    ]);
    expect(ruleOf(result.yaml, "js")?.if).toBe("js:./checks.mjs#fn");
    expect(parseGeneral(result.yaml).problems).toEqual([]);
  });

  it("a retired event's data values follow the event", () => {
    const result = translateRulesYaml(`rules:
  - id: entered
    label: Entered
    on: harbormaster.task.stateChanged
    if: event.data.to == "awaiting" && event.data.from == "working"
    do: [{ action: inbox, with: { title: hi } }]
`);
    expect(result.problems).toEqual([]);
    const rule = ruleOf(result.yaml, "entered");
    expect(rule?.on).toBe("harbormaster.task.phaseChanged");
    expect(rule?.if).toBe(
      'event.data.to == "waiting" && event.data.from == "in-progress"',
    );
  });
});

describe("untranslatable input is kept verbatim with a problem line", () => {
  it("computed targets, a templated kind and an odd use of task.state", () => {
    const text = `rules:
  - id: computed
    label: Computed
    on: github.pr.*
    do: [{ action: move, with: { to: '\${facts.x.target}' } }]
  - id: kind-template
    label: Kind template
    on: github.pr.*
    do: [{ action: move, with: { to: awaiting, kind: '\${facts.x.kind}' } }]
  - id: odd
    label: Odd
    on: github.pr.*
    if: task.state + "x" == "y"
    do: [{ action: move, with: { to: done } }]
  - id: fine
    label: Fine
    on: github.pr.*
    do: [{ action: move, with: { to: working } }]
`;
    const result = translateRulesYaml(text);
    expect(result.problems).toEqual([
      'automation "computed": the move target is computed (a template); name a stage id',
      'automation "kind-template": the awaiting kind is a template; name a stage id',
      'automation "odd": cannot translate this use of task.state',
    ]);
    // Verbatim where it could not translate; the rest translated.
    expect(result.yaml).toContain("to: '${facts.x.target}'");
    expect(result.yaml).toContain("kind: '${facts.x.kind}'");
    expect(result.yaml).toContain('if: task.state + "x" == "y"');
    expect(result.yaml).toContain("# Migration: the move target is computed");
    expect(ruleOf(result.yaml, "fine")?.do).toEqual([
      { action: "move", with: { to: "in-progress" } },
    ]);
    // The loader then shows the file as not loaded, with the reason (never a silent no-match).
    const parsed = parseGeneral(result.yaml);
    expect(parsed.automations).toEqual([]);
    expect(parsed.problems.join("\n")).toContain("kind");
  });

  it("not a rules file: returned as written with the reason", () => {
    for (const [text, problem] of [
      ["rules: [\n", /not valid YAML/],
      ["- just a list\n", /not a map/],
      ["something: else\n", /no `rules:` list/],
    ] as const) {
      const result = translateRulesYaml(text);
      expect(result.yaml).toBe(text);
      expect(result.changed).toBe(false);
      expect(result.problems[0]).toMatch(problem);
    }
  });

  it("can drop rules (the defaults a type file now supplies) and replace the header", () => {
    const result = translateRulesYaml(LEGACY_DEFAULT_RULES_YAML, {
      dropIds: new Set(
        load(LEGACY_DEFAULT_RULES_YAML.replace("\nrules:", "\nautomations:"))
          .automations.map((automation) => automation.id)
          .filter((id) => id !== "review-requested-inbox"),
      ),
      header: "# New header\n#\n# second line",
    });
    expect(load(result.yaml).automations.map((a) => a.id)).toEqual([
      "review-requested-inbox",
    ]);
    expect(result.yaml.startsWith("# New header\n#\n# second line")).toBe(true);
    expect(result.yaml).not.toContain("Harbormaster rules: event");
  });
});

describe("inbox.priorityFilter (A13)", () => {
  it("is translated in memory; what needs nothing or cannot be translated comes back as written", () => {
    expect(
      translatePriorityFilter('item.kind == "asked" ? false : item.priority'),
    ).toBe('item.kind == "asked" ? false : item.priority');
    expect(
      translatePriorityFilter(
        'item.kind == "rule" && task.state == "awaiting"',
      ),
    ).toBe('item.kind == "rule" && task.phase == "waiting"');
    expect(translatePriorityFilter('task.state + "x" == "y"')).toBe(
      'task.state + "x" == "y"',
    );
  });
});
