// Engine: the mechanical translator from the pre-rework rules language to
// the automations language (docs/automations.md A11; docs/language.md
// "Rename impact"). Pure: text in, text plus problems out.
//
//   move { to: working }                  → { to: in-progress }
//   move { to: awaiting, kind: k }        → { to: <stage for k> }
//   move { input: { stage: s } }          → { environment: s }
//   task.state == "working"              → task.phase == "in-progress"
//   task.awaiting.kind == "review"       → task.stage == "in-review"
//   task.awaiting.stageId                → task.environment.id
//   repo.deployment.stages               → repo.deployment.environments
//   harbormaster.task.stateChanged       → harbormaster.task.phaseChanged
//
// Anything it cannot translate is kept verbatim and reported as a problem
// (and marked with a `# Migration:` comment in the YAML), so the loader then
// rejects the old name with a pointer: never a silent no-match.

import {
  type Document,
  isMap,
  isScalar,
  isSeq,
  parseDocument,
  type YAMLMap,
} from "yaml";

/** The built-in stage a retired awaiting kind became (an addon kind keeps its id). */
export function stageForKind(kind: string): string {
  switch (kind) {
    case "review":
      return "in-review";
    case "slack":
      return "waiting-on-reply";
    case "deploy":
      return "deploying";
    case "author-response":
      return "waiting-on-author";
    default:
      return kind;
  }
}

const PHASE_FOR_STATE: Readonly<Record<string, string>> = {
  backlog: "backlog",
  working: "in-progress",
  awaiting: "waiting",
  done: "done",
};

/** What a retired `harbormaster.task.*Changed` event's `event.data.to/from` carry. */
type EventDataKind = "state" | "awaitingKind";

const RETIRED_EVENTS: Readonly<
  Record<string, { to: string; data?: EventDataKind }>
> = {
  "harbormaster.task.stateChanged": {
    to: "harbormaster.task.phaseChanged",
    data: "state",
  },
  "harbormaster.task.awaitingKindChanged": {
    to: "harbormaster.task.stageChanged",
    data: "awaitingKind",
  },
  "harbormaster.task.stageIdChanged": {
    to: "harbormaster.task.environmentChanged",
  },
};

export interface TranslatedExpression {
  expression: string;
  /** Empty when everything was translated (or nothing needed it). */
  problems: string[];
}

interface CelContext {
  /** Which retired event kind `event.data.to/from` carry in this automation. */
  eventData?: EventDataKind | "mixed";
  /**
   * Text interpolation (`${…}` in a template), where the value is only
   * shown: a bare `task.state` / `task.awaiting.kind` is renamed (its text
   * changes with the new vocabulary) instead of reported.
   */
  lenient?: boolean;
}

const STRING_LITERAL = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g;
const MASK = "\u0000";

function unquote(literal: string): string {
  return literal.slice(1, -1);
}

function requote(literal: string, value: string): string {
  const quote = literal[0] ?? '"';
  return `${quote}${value}${quote}`;
}

/** Translate one CEL expression; unchanged (and problems) when part of it cannot be. */
export function translateCelExpression(
  expression: string,
  context: CelContext = {},
): TranslatedExpression {
  const literals: string[] = [];
  let code = expression.replace(STRING_LITERAL, (match) => {
    literals.push(match);
    return `${MASK}${literals.length - 1}${MASK}`;
  });
  const problems: string[] = [];
  const mapLiteral = (
    index: number,
    mapper: (value: string) => string | undefined,
    what: string,
  ): void => {
    const literal = literals[index] ?? '""';
    const mapped = mapper(unquote(literal));
    if (mapped === undefined) {
      problems.push(`cannot translate ${what} ${literal}`);
    } else {
      literals[index] = requote(literal, mapped);
    }
  };

  /**
   * Rewrite `ACC == "x"`, `"x" == ACC`, `ACC in ["x", …]`: rename ACC and map
   * every literal through `mapper`.
   */
  const rewrite = (
    accessor: string,
    rename: string,
    mapper: (value: string) => string | undefined,
    what: string,
  ): void => {
    const ref = `${MASK}(\\d+)${MASK}`;
    code = code.replace(
      new RegExp(`${accessor}(\\s*[!=]=\\s*)${ref}`, "g"),
      (_m, op: string, index: string) => {
        mapLiteral(Number(index), mapper, what);
        return `${rename}${op}${MASK}${index}${MASK}`;
      },
    );
    code = code.replace(
      new RegExp(`${ref}(\\s*[!=]=\\s*)${accessor}(?![\\w.])`, "g"),
      (_m, index: string, op: string) => {
        mapLiteral(Number(index), mapper, what);
        return `${MASK}${index}${MASK}${op}${rename}`;
      },
    );
    code = code.replace(
      new RegExp(`${accessor}(\\s+in\\s*\\[)([^\\]]*)\\]`, "g"),
      (_m, head: string, list: string) => {
        const inner = list.replace(
          new RegExp(`${MASK}(\\d+)${MASK}`, "g"),
          (_l, index: string) => {
            mapLiteral(Number(index), mapper, what);
            return `${MASK}${index}${MASK}`;
          },
        );
        return `${rename}${head}${inner}]`;
      },
    );
  };

  const phaseOf = (value: string) => PHASE_FOR_STATE[value];
  const stageOf = (value: string) => stageForKind(value);

  // task.state / facts.harbormaster.state → phase (and their literals).
  rewrite("\\btask\\s*\\.\\s*state\\b", "task.phase", phaseOf, "a state name");
  rewrite(
    "\\bfacts\\s*\\.\\s*harbormaster\\s*\\.\\s*state\\b",
    "facts.harbormaster.phase",
    phaseOf,
    "a state name",
  );
  // task.awaiting.kind / facts.harbormaster.awaitingKind → stage.
  rewrite(
    "\\btask\\s*\\.\\s*awaiting\\s*\\.\\s*kind\\b",
    "task.stage",
    stageOf,
    "an awaiting kind",
  );
  rewrite(
    "\\bfacts\\s*\\.\\s*harbormaster\\s*\\.\\s*awaitingKind\\b",
    "facts.harbormaster.stage",
    stageOf,
    "an awaiting kind",
  );
  // A retired event's `event.data.to/from` carries the old values.
  if (context.eventData === "mixed") {
    if (/\bevent\s*\.\s*data\s*\.\s*(to|from)\b/.test(code)) {
      problems.push(
        "event.data.to/from is read in an automation that listens to several retired events",
      );
    }
  } else if (context.eventData) {
    const mapper = context.eventData === "state" ? phaseOf : stageOf;
    for (const side of ["to", "from"]) {
      const accessor = `\\bevent\\s*\\.\\s*data\\s*\\.\\s*${side}\\b`;
      rewrite(accessor, `event.data.${side}`, mapper, "an event value");
    }
  }

  // Plain renames.
  if (context.lenient) {
    code = code
      .replace(/\btask\s*\.\s*awaiting\s*\.\s*kind\b/g, "task.stage")
      .replace(/\btask\s*\.\s*state\b/g, "task.phase")
      .replace(
        /\bfacts\s*\.\s*harbormaster\s*\.\s*awaitingKind\b/g,
        "facts.harbormaster.stage",
      )
      .replace(
        /\bfacts\s*\.\s*harbormaster\s*\.\s*state\b/g,
        "facts.harbormaster.phase",
      );
  }
  code = code
    .replace(/\btask\s*\.\s*awaiting\s*\.\s*stageId\b/g, "task.environment.id")
    .replace(
      /\btask\s*\.\s*awaiting\s*\.\s*stageLabel\b/g,
      "task.environment.label",
    )
    .replace(
      /\btask\s*\.\s*awaiting\s*\.\s*permalink\b/g,
      "task.stageInputs.permalink",
    )
    .replace(
      /\bfacts\s*\.\s*harbormaster\s*\.\s*stageId\b/g,
      "facts.harbormaster.environment",
    )
    .replace(/\btask\s*\.\s*awaiting\s*!=\s*null\b/g, 'task.phase == "waiting"')
    .replace(/\btask\s*\.\s*awaiting\s*==\s*null\b/g, 'task.phase != "waiting"')
    .replace(/\.\s*deployment\s*\.\s*stages\b/g, ".deployment.environments")
    .replace(/\btask\s*\.\s*stateChangedAt\b/g, "task.phaseChangedAt");

  // Whatever still names a retired field could not be translated.
  for (const [pattern, what] of [
    [/\btask\s*\.\s*\??\s*state\b/, "task.state"],
    [/\btask\s*\.\s*\??\s*awaiting\b/, "task.awaiting"],
    [
      /\bfacts\s*\.\s*harbormaster\s*\.\s*(state|awaitingKind|stageId)\b/,
      "facts.harbormaster.state / awaitingKind / stageId",
    ],
  ] as const) {
    if (pattern.test(code))
      problems.push(`cannot translate this use of ${what}`);
  }

  if (problems.length > 0) return { expression, problems };
  const restored = code.replace(
    new RegExp(`${MASK}(\\d+)${MASK}`, "g"),
    (_m, index: string) => literals[Number(index)] ?? "",
  );
  return { expression: restored, problems: [] };
}

export interface TranslatedRules {
  /** The new `general.yaml`-shaped text (`rules:` becomes `automations:`). */
  yaml: string;
  /** One line per thing kept verbatim; empty when everything translated. */
  problems: string[];
  /** Whether any text changed besides the key rename. */
  changed: boolean;
  /**
   * With `splitUntranslatable`: the rules that could not be translated, as
   * their own automations file (kept as written, each with its `# Migration:`
   * comments); absent when every rule translated. They are left out of `yaml`,
   * so one bad rule never stops the rest from loading.
   */
  untranslatedYaml?: string;
  /** With `splitUntranslatable`: id and label of every rule moved to `untranslatedYaml`. */
  untranslated?: Array<{ id: string; label?: string }>;
}

/**
 * Translate a pre-rework rules file (`rules:` list) to an automations file
 * (`automations:` list). Comments and layout are kept; untranslatable pieces
 * stay as written with a `# Migration:` comment on their automation and a
 * problem line in the result. Input that is not a rules file is returned
 * verbatim with a problem.
 */
export interface TranslateRulesOptions {
  /** Rule ids to remove (default rules the type files now supply). */
  dropIds?: ReadonlySet<string>;
  /** Comment lines (each starting with `#`) that replace the old header comment. */
  header?: string;
  /** Move untranslatable rules into `untranslatedYaml` instead of keeping them in `yaml`. */
  splitUntranslatable?: boolean;
  /** Comment lines (each starting with `#`) heading `untranslatedYaml`. */
  untranslatedHeader?: string;
}

export function translateRulesYaml(
  text: string,
  options: TranslateRulesOptions = {},
): TranslatedRules {
  const document = parseDocument(text);
  if (document.errors.length > 0) {
    return {
      yaml: text,
      problems: [`not valid YAML: ${document.errors[0]?.message ?? "error"}`],
      changed: false,
    };
  }
  const root = document.contents;
  if (!isMap(root)) {
    return {
      yaml: text,
      problems: ["the file is not a map with a `rules:` list"],
      changed: false,
    };
  }
  const rulesPair = root.items.find(
    (pair) => isScalar(pair.key) && pair.key.value === "rules",
  );
  if (!rulesPair || !isSeq(rulesPair.value)) {
    return {
      yaml: text,
      problems: ["the file has no `rules:` list"],
      changed: false,
    };
  }
  const problems: string[] = [];
  if (options.dropIds && options.dropIds.size > 0) {
    rulesPair.value.items = rulesPair.value.items.filter((item) => {
      const id = isMap(item) ? scalarString(item.get("id", true)) : undefined;
      return !(id !== undefined && options.dropIds?.has(id));
    });
  }
  const failed = new Set<unknown>();
  const untranslated: Array<{ id: string; label?: string }> = [];
  for (const item of rulesPair.value.items) {
    if (!isMap(item)) continue;
    const ruleProblems = translateRuleNode(item);
    if (ruleProblems.length === 0) continue;
    const id = scalarString(item.get("id", true)) ?? "(no id)";
    const label = scalarString(item.get("label", true));
    failed.add(item);
    untranslated.push({ id, ...(label ? { label } : {}) });
    for (const problem of ruleProblems) {
      problems.push(`automation "${id}": ${problem}`);
    }
    const note = ruleProblems
      .map((problem) => ` Migration: ${problem}`)
      .join("\n");
    item.commentBefore = item.commentBefore
      ? `${item.commentBefore}\n${note}`
      : note;
  }
  if (isScalar(rulesPair.key)) rulesPair.key.value = "automations";
  let untranslatedYaml: string | undefined;
  if (options.splitUntranslatable && failed.size > 0) {
    // The failed rules become their own (unloaded) file; the rest load.
    const aside = document.clone();
    const asidePair = (aside.contents as YAMLMap).items.find(
      (pair) => isScalar(pair.key) && pair.key.value === "automations",
    );
    const all = rulesPair.value.items;
    rulesPair.value.items = all.filter((item) => !failed.has(item));
    if (asidePair && isSeq(asidePair.value)) {
      asidePair.value.items = asidePair.value.items.filter((_, index) =>
        failed.has(all[index]),
      );
    }
    if (options.untranslatedHeader !== undefined) {
      aside.commentBefore = commentText(options.untranslatedHeader);
    }
    untranslatedYaml = stringify(aside);
  }
  if (options.header !== undefined) {
    document.commentBefore = commentText(options.header);
  }
  return {
    yaml: stringify(document),
    problems,
    changed: true,
    ...(untranslatedYaml !== undefined
      ? { untranslatedYaml, untranslated }
      : options.splitUntranslatable
        ? { untranslated: [] }
        : {}),
  };
}

/** `#`-prefixed lines as a YAML document comment. */
function commentText(header: string): string {
  return header
    .split("\n")
    .map((line) => (line === "#" ? " " : line.replace(/^#/, "")))
    .join("\n");
}

function stringify(document: Document): string {
  return document.toString({ lineWidth: 0 });
}

function scalarString(node: unknown): string | undefined {
  return isScalar(node) && typeof node.value === "string"
    ? node.value
    : undefined;
}

/** Translate one rule node in place; returns what could not be translated. */
function translateRuleNode(rule: YAMLMap): string[] {
  const problems: string[] = [];
  // `on`: event names; remember which retired events it names.
  const on = rule.get("on", true);
  const retiredKinds = new Set<EventDataKind | "none">();
  const renameEvent = (node: unknown): void => {
    if (!isScalar(node) || typeof node.value !== "string") return;
    const retired = RETIRED_EVENTS[node.value];
    if (!retired) return;
    retiredKinds.add(retired.data ?? "none");
    node.value = retired.to;
  };
  if (isSeq(on)) for (const item of on.items) renameEvent(item);
  else renameEvent(on);
  const context: CelContext = {};
  const dataKinds = [...retiredKinds].filter(
    (kind): kind is EventDataKind => kind !== "none",
  );
  if (dataKinds.length === 1 && retiredKinds.size === 1) {
    context.eventData = dataKinds[0] as EventDataKind;
  } else if (retiredKinds.size > 0) {
    context.eventData = "mixed";
  }

  const condition = rule.get("if", true);
  if (isScalar(condition) && typeof condition.value === "string") {
    if (!condition.value.startsWith("js:")) {
      const result = translateCelExpression(condition.value, context);
      problems.push(...result.problems);
      if (result.expression !== condition.value) {
        condition.value = result.expression;
      }
    }
  }

  const actions = rule.get("do", true);
  if (isSeq(actions)) {
    for (const action of actions.items) {
      if (!isMap(action)) continue;
      const name = scalarString(action.get("action", true));
      const input = action.get("with", true);
      if (!isMap(input)) continue;
      if (name === "move") problems.push(...translateMove(input));
      translateTemplates(input, problems, context);
    }
  }
  return problems;
}

function translateMove(input: YAMLMap): string[] {
  const problems: string[] = [];
  const to = input.get("to", true);
  const toValue = scalarString(to);
  const kindNode = input.get("kind", true);
  const kind = scalarString(kindNode);
  if (toValue === undefined || (isScalar(to) && toValue.includes("${"))) {
    problems.push("the move target is computed (a template); name a stage id");
    return problems;
  }
  if (toValue === "working") {
    if (isScalar(to)) to.value = "in-progress";
    if (kindNode !== undefined) input.delete("kind");
  } else if (toValue === "done") {
    if (kindNode !== undefined) input.delete("kind");
  } else if (toValue === "awaiting") {
    if (kindNode !== undefined && kind === undefined) {
      problems.push("the awaiting kind is not a plain value");
      return problems;
    }
    if (kind?.includes("${")) {
      problems.push("the awaiting kind is a template; name a stage id");
      return problems;
    }
    if (isScalar(to)) to.value = stageForKind(kind ?? "review");
    if (kindNode !== undefined) input.delete("kind");
  } else if (kindNode !== undefined) {
    problems.push(`unknown move target "${toValue}"`);
    return problems;
  } else {
    // Already a stage id: nothing to do.
    return problems;
  }
  const inputs = input.get("input", true);
  if (isMap(inputs) && inputs.has("stage")) {
    const stage = inputs.get("stage", true);
    inputs.delete("stage");
    if (stage !== undefined) input.set("environment", stage);
    if (inputs.items.length === 0) input.delete("input");
  }
  return problems;
}

/** Translate the CEL inside every `${…}` of every string below `node`. */
function translateTemplates(
  node: unknown,
  problems: string[],
  context: CelContext,
): void {
  if (isScalar(node)) {
    if (typeof node.value !== "string" || !node.value.includes("${")) return;
    node.value = node.value.replace(/\$\{([^}]+)\}/g, (match, body: string) => {
      const result = translateCelExpression(body, {
        ...context,
        lenient: true,
      });
      if (result.problems.length > 0) {
        problems.push(...result.problems.map((p) => `in \${${body}}: ${p}`));
        return match;
      }
      return `\${${result.expression}}`;
    });
    return;
  }
  if (isMap(node)) {
    for (const pair of node.items)
      translateTemplates(pair.value, problems, context);
  } else if (isSeq(node)) {
    for (const item of node.items) translateTemplates(item, problems, context);
  }
}

/**
 * `inbox.priorityFilter` (a CEL expression over `item`) translated for the
 * new vocabulary (docs/automations.md A13): done in memory on load, rewritten
 * with the next settings write. An expression it cannot translate comes back
 * as written (the filter then keeps working as it did, or no-ops like any
 * invalid filter).
 */
export function translatePriorityFilter(filter: string): string {
  return translateCelExpression(filter).expression;
}
