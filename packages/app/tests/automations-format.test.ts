import { describe, expect, it } from "vitest";
import type {
  AuditEntry,
  Automation,
  AutomationFile,
  AutomationsListing,
  AutomationTypeEntry,
  TaskTypeDefinition,
} from "../src/preload/api";
import {
  AUTOMATIONS_EDIT_CHOICE_KEY,
  activityEntries,
  automationCount,
  automationDot,
  automationKeyString,
  automationsEditRequest,
  automationsPageState,
  behaviorNote,
  DOT_CLASS,
  dayKey,
  doChipText,
  findAutomation,
  generalHeaderSegments,
  generalHeaderText,
  groupByDay,
  LEGACY_REASON,
  LEGACY_RULES_EDIT_CHOICE_KEY,
  lastFiredText,
  legacyReason,
  moveAutomationSelection,
  onChips,
  outcomeDot,
  parseAutomationKey,
  problemLine,
  readAutomationsEditChoice,
  stageFlow,
  startsWithChips,
  taskCount,
  triggeringEvent,
  typeOfFile,
  typeTile,
  visibleOrder,
  withSummary,
  writeAutomationsEditChoice,
} from "../src/renderer/src/lib/automations-format";
import {
  applyDraftPrefill,
  emptyDraft,
  emptyPrefs,
  parseWhere,
  planSubmit,
} from "../src/renderer/src/lib/new-task-draft";

const now = Date.parse("2026-11-14T12:00:00.000Z");

function automation(
  id: string,
  overrides: Partial<Automation> = {},
): Automation {
  return {
    id,
    label: id,
    on: ["github.pr.*"],
    do: [{ action: "move", with: { to: "in-progress" } }],
    file: "types/development.yaml",
    line: 1,
    condition: { kind: "always" },
    ...overrides,
  };
}

function file(overrides: Partial<AutomationFile> = {}): AutomationFile {
  return {
    file: "general.yaml",
    path: "/state/automations/general.yaml",
    scope: { kind: "general" },
    automations: [
      automation("a", { file: "general.yaml" }),
      automation("b", { file: "general.yaml" }),
    ],
    problems: [],
    ...overrides,
  };
}

function type(
  id: string,
  overrides: Partial<TaskTypeDefinition> = {},
): TaskTypeDefinition {
  return {
    id,
    label: id[0]?.toUpperCase() + id.slice(1),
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
  overrides: Partial<AutomationTypeEntry> = {},
  typeOverrides: Partial<TaskTypeDefinition> = {},
): AutomationTypeEntry {
  return {
    type: type(id, typeOverrides),
    file: file({
      file: `types/${id}.yaml`,
      path: `/state/automations/types/${id}.yaml`,
      scope: { kind: "type", typeId: id },
      automations: [automation("x", { file: `types/${id}.yaml` })],
    }),
    taskCount: 2,
    ...overrides,
  };
}

function listing(
  overrides: Partial<AutomationsListing> = {},
): AutomationsListing {
  return {
    types: [entry("development"), entry("review"), entry("chat")],
    general: file(),
    legacy: [],
    enabled: true,
    activityWindowDays: 30,
    dir: "/state/automations",
    ...overrides,
  };
}

describe("type tiles", () => {
  it("shows label, folder setup, stage chips by phase, and counts", () => {
    const tile = typeTile(
      entry("development", { taskCount: 3 }, { label: "Development" }),
    );
    expect(tile).toMatchObject({
      id: "development",
      label: "Development",
      folder: "Own worktree",
      automationCount: 1,
      taskCount: 3,
      broken: false,
    });
    expect(tile.stages.map((stage) => [stage.label, stage.phase])).toEqual([
      ["Backlog", "backlog"],
      ["In progress", "in-progress"],
      ["In review", "waiting"],
      ["Done", "done"],
    ]);
  });
  it("names each folder setup and flags a file with problems", () => {
    expect(
      typeTile(entry("review", {}, { folder: "pr-checkout" })).folder,
    ).toBe("PR checkout");
    expect(typeTile(entry("chat", {}, { folder: "in-place" })).folder).toBe(
      "In place",
    );
    const broken = entry("development");
    broken.file = { ...broken.file, problems: ["x"] };
    expect(typeTile(broken).broken).toBe(true);
  });
  it("counts read plainly", () => {
    expect(automationCount(1)).toBe("1 automation");
    expect(automationCount(0)).toBe("0 automations");
    expect(taskCount(1)).toBe("1 task");
    expect(taskCount(5)).toBe("5 tasks");
  });
});

describe("type drill-in", () => {
  it("lays the stage flow out with the phase label and a behavior note", () => {
    const flow = stageFlow(type("development"));
    expect(
      flow.map((stage) => [stage.label, stage.phaseLabel, stage.note]),
    ).toEqual([
      ["Backlog", "Backlog", ""],
      ["In progress", "In progress", ""],
      ["In review", "Waiting", "Pushes the branch and opens or reuses the PR"],
      ["Done", "Done", ""],
    ]);
  });
  it("notes every registered behavior, then the description", () => {
    expect(behaviorNote({ behavior: "slack" })).toBe(
      "Takes an optional Slack link",
    );
    expect(behaviorNote({ behavior: "deploy" })).toMatch(/Squash-merges/);
    expect(behaviorNote({ behavior: "author-response" })).toBe(
      "Waits for the PR author",
    );
    expect(behaviorNote({ description: "Review by a human" })).toBe(
      "Review by a human",
    );
    expect(behaviorNote({ behavior: "addon-thing" })).toBe("addon-thing");
    expect(behaviorNote({})).toBe("");
  });
  it("starts with the type's folder, needs and defaults, read from its definition", () => {
    expect(
      startsWithChips({ folder: "worktree", needs: "branch" }).map(
        (chip) => chip.label,
      ),
    ).toEqual([
      "Folder: Own worktree",
      "Needs: a git branch",
      "Agent: default",
      "Model: default",
      "No prompt template",
    ]);
    const chips = startsWithChips({
      folder: "pr-checkout",
      needs: "pull-request",
      defaults: {
        agent: "claude-code",
        model: "opus",
        thinking: "high",
        prompt: "Review it carefully",
      },
    });
    expect(chips.map((chip) => [chip.kind, chip.label])).toEqual([
      ["folder", "Folder: PR checkout"],
      ["needs", "Needs: a pull request"],
      ["agent", "Agent: claude-code"],
      ["model", "Model: opus"],
      ["thinking", "Thinking: high"],
      ["prompt", "Prompt template"],
    ]);
    expect(chips.at(-1)?.title).toBe("Review it carefully");
    expect(
      startsWithChips({ folder: "in-place", needs: "nothing" })[1]?.label,
    ).toBe("Needs: nothing");
  });
});

describe("General and Not loaded headers", () => {
  it("General, loaded", () => {
    expect(generalHeaderText(file())).toBe(
      "· 2 automations · not tied to one type, run for every task",
    );
  });
  it("General, not loaded: the consequence is bold", () => {
    const f = file({ automations: [], problems: ["general.yaml:3: bad"] });
    expect(generalHeaderText(f)).toBe(
      "· not loaded · General automations currently do not run",
    );
    expect(generalHeaderSegments(f)).toEqual([
      { text: "· not loaded · " },
      { text: "General automations currently do not run", strong: true },
    ]);
  });
  it("a legacy file's reason: core's problems, else the standard one", () => {
    expect(legacyReason({ problems: [] })).toBe(LEGACY_REASON);
    expect(legacyReason({ problems: ["a", "b"] })).toBe("a; b");
  });
});

describe("problemLine", () => {
  it("reads core's file:line: message as line N · message", () => {
    expect(
      problemLine(
        'general.yaml:12: duplicate automation id "x"',
        "general.yaml",
      ),
    ).toBe('line 12 · duplicate automation id "x"');
  });
  it("drops a bare file prefix, keeps anything else verbatim", () => {
    expect(problemLine("general.yaml: bad indentation", "general.yaml")).toBe(
      "bad indentation",
    );
    expect(problemLine("something else", "general.yaml")).toBe(
      "something else",
    );
  });
});

describe("row chips", () => {
  it("on collapses to +N beyond two globs", () => {
    expect(onChips(["a"])).toEqual({ shown: ["a"], more: 0 });
    expect(onChips(["a", "b"])).toEqual({ shown: ["a", "b"], more: 0 });
    expect(onChips(["a", "b", "c", "d"])).toEqual({
      shown: ["a", "b"],
      more: 2,
    });
  });

  it("do chip text", () => {
    expect(doChipText({ action: "move", with: { to: "in-progress" } })).toBe(
      "move → in-progress",
    );
    expect(doChipText({ action: "move", with: { to: "in-review" } })).toBe(
      "move → in-review",
    );
    expect(doChipText({ action: "move" })).toBe("move → ?");
    expect(doChipText({ action: "inbox", with: { title: "x" } })).toBe("inbox");
    expect(doChipText({ action: "createTask" })).toBe("createTask");
    expect(doChipText({ action: "message" })).toBe("message");
    expect(doChipText({ action: "js:./a.mjs#go" })).toBe("js:./a.mjs#go");
  });

  it("with summary flattens values", () => {
    expect(withSummary({ with: { to: "deploying", enter: true } })).toBe(
      "to: deploying · enter: true",
    );
    expect(withSummary({ with: { input: { stage: "prod" } } })).toBe(
      'input: {"stage":"prod"}',
    );
    expect(withSummary({})).toBe("");
  });
});

describe("dot mapping", () => {
  it("mint applied, amber stayed/superseded, red failed, grey otherwise", () => {
    expect(outcomeDot("applied")).toBe("ok");
    expect(outcomeDot("stayed")).toBe("needsYou");
    expect(outcomeDot("superseded")).toBe("needsYou");
    expect(outcomeDot("failed")).toBe("error");
    expect(outcomeDot("skipped")).toBe("none");
    expect(automationDot(undefined)).toBe("none");
    expect(
      automationDot({
        lastAt: "2026-11-14T11:00:00Z",
        lastOutcome: "failed",
        count: 1,
      }),
    ).toBe("error");
  });
  it("uses the status tokens only", () => {
    expect(DOT_CLASS).toEqual({
      ok: "bg-status-ok",
      needsYou: "bg-status-needsYou",
      error: "bg-status-error",
      none: "bg-muted-foreground/40",
    });
  });
});

describe("relative last fired", () => {
  it("never / just now / Nh ago", () => {
    expect(lastFiredText(undefined, now)).toBe("never");
    expect(
      lastFiredText(
        { lastAt: "2026-11-14T11:59:40Z", lastOutcome: "applied", count: 1 },
        now,
      ),
    ).toBe("just now");
    expect(
      lastFiredText(
        { lastAt: "2026-11-14T10:00:00Z", lastOutcome: "applied", count: 1 },
        now,
      ),
    ).toBe("2h ago");
  });
});

describe("page shape", () => {
  it("degenerate states", () => {
    expect(automationsPageState({ types: [], general: file() })).toBe(
      "no-files",
    );
    const broken = (id: string) => {
      const e = entry(id);
      e.file = { ...e.file, automations: [], problems: ["x"] };
      return e;
    };
    expect(
      automationsPageState({
        types: [broken("development")],
        general: file({ automations: [], problems: ["general.yaml:1: x"] }),
      }),
    ).toBe("only-broken");
    expect(
      automationsPageState({
        types: [broken("development"), entry("chat")],
        general: file({ problems: ["p"] }),
      }),
    ).toBe("list");
  });
  it("finds an automation by key and the drill-in it belongs to", () => {
    const l = listing();
    const key = { file: "types/review.yaml", automationId: "x" };
    const found = findAutomation(l, key);
    expect(found?.automation.id).toBe("x");
    expect(found && typeOfFile(found.file)).toBe("review");
    expect(
      findAutomation(l, { file: "general.yaml", automationId: "a" }),
    ).toBeTruthy();
    expect(
      findAutomation(l, { file: "general.yaml", automationId: "zzz" }),
    ).toBeUndefined();
    expect(findAutomation(l, null)).toBeUndefined();
    expect(typeOfFile(l.general)).toBeNull();
  });
  it("arrow order follows what is shown", () => {
    const l = listing();
    expect(visibleOrder(l, null)).toEqual(["general.yaml#a", "general.yaml#b"]);
    expect(visibleOrder(l, "chat")).toEqual(["types/chat.yaml#x"]);
    expect(visibleOrder(l, "gone")).toEqual([]);
  });
  it("key strings round-trip", () => {
    const key = { file: "types/development.yaml", automationId: "pr-merged" };
    expect(parseAutomationKey(automationKeyString(key))).toEqual(key);
  });
  it("arrow selection", () => {
    expect(moveAutomationSelection(["a", "b", "c"], null, 1)).toBe("a");
    expect(moveAutomationSelection(["a", "b", "c"], null, -1)).toBe("c");
    expect(moveAutomationSelection(["a", "b", "c"], "b", 1)).toBe("c");
    expect(moveAutomationSelection(["a", "b", "c"], "c", 1)).toBe("c");
    expect(moveAutomationSelection([], null, 1)).toBeNull();
  });
});

describe("activity", () => {
  const event: AuditEntry = {
    kind: "event",
    at: "2026-11-13T09:00:00.000Z",
    event: {
      specversion: "1.0",
      id: "e1",
      source: "github",
      type: "github.pr.stateChanged",
      subject: "task/t1",
      time: "2026-11-13T09:00:00.000Z",
      data: { from: "OPEN", to: "MERGED" },
    },
  };
  const action: AuditEntry = {
    kind: "action",
    at: "2026-11-13T09:00:01.000Z",
    taskId: "t1",
    ruleId: "pr-merged",
    file: "general.yaml",
    line: 3,
    eventId: "e1",
    eventType: "github.pr.stateChanged",
    action: "move",
    with: { to: "done" },
    outcome: "applied",
  };
  const other: AuditEntry = {
    ...action,
    at: "2026-11-14T08:00:00.000Z",
    ruleId: "other",
    taskId: "t2",
    outcome: "failed",
  };
  const warning: AuditEntry = {
    kind: "warning",
    at: "2026-11-14T09:00:00.000Z",
    message: "condition failed",
    ruleId: "pr-merged",
    file: "general.yaml",
  };
  const all = [event, action, other, warning];

  it("actions + warnings by default, newest first; events on request", () => {
    expect(activityEntries(all, {}, false)).toEqual([warning, other, action]);
    expect(activityEntries(all, {}, true)).toEqual([
      warning,
      other,
      action,
      event,
    ]);
  });
  it("filters by automation, task and outcome", () => {
    expect(
      activityEntries(
        all,
        { automation: { file: "general.yaml", automationId: "pr-merged" } },
        true,
      ),
    ).toEqual([warning, action]);
    expect(
      activityEntries(
        all,
        {
          automation: {
            file: "types/development.yaml",
            automationId: "pr-merged",
          },
        },
        false,
      ),
    ).toEqual([]);
    expect(activityEntries(all, { taskId: "t1" }, true)).toEqual([
      action,
      event,
    ]);
    expect(activityEntries(all, { outcome: "failed" }, true)).toEqual([other]);
  });
  it("matches a `run` action's commands by automation, file and outcome", () => {
    const command = (
      file: string,
      outcome: "applied" | "failed",
    ): AuditEntry => ({
      kind: "command",
      at: "2026-11-15T08:00:00.000Z",
      command: "task.move",
      caller: {
        kind: "automation",
        automationId: "pr-merged",
        automationFile: file,
      },
      outcome,
      detail: "",
    });
    const here = command("general.yaml", "applied");
    const elsewhere = command("types/development.yaml", "applied");
    const failed = command("general.yaml", "failed");
    const entries = [here, elsewhere, failed];
    const general = { file: "general.yaml", automationId: "pr-merged" };
    expect(activityEntries(entries, { automation: general }, false)).toEqual([
      failed,
      here,
    ]);
    expect(
      activityEntries(
        entries,
        { automation: general, outcome: "failed" },
        false,
      ),
    ).toEqual([failed]);
  });
  it("finds the triggering event by id", () => {
    expect(triggeringEvent(action as never, all)).toBe(event);
    expect(
      triggeringEvent({ ...(action as never), eventId: "nope" }, all),
    ).toBeUndefined();
  });
  it("groups by local day keeping order", () => {
    const groups = groupByDay(activityEntries(all, {}, false));
    expect(groups.map((group) => group.day)).toEqual([
      dayKey(warning.at),
      ...(dayKey(other.at) === dayKey(warning.at) ? [] : [dayKey(other.at)]),
      ...(dayKey(action.at) === dayKey(other.at) ? [] : [dayKey(action.at)]),
    ]);
  });
});

describe("the Edit split button", () => {
  it("prefills the composer for Edit in chat: the automations folder, a title and the prompt", () => {
    const request = automationsEditRequest(
      "/Users/me/.harbormaster/automations",
    );
    expect(request).toEqual({
      type: "chat",
      where: "folder:/Users/me/.harbormaster/automations",
      title: "Edit automations",
      prompt:
        "Edit my Harbormaster automations in /Users/me/.harbormaster/automations (general.yaml and types/*.yaml). Read AGENTS.md in this folder first; it documents the automations language. After editing, validate with `harbormaster automations list` and `harbormaster automations check`.",
    });
    expect(parseWhere(request.where)).toEqual({
      kind: "folder",
      path: "/Users/me/.harbormaster/automations",
    });
  });

  it("maps the request onto an empty draft as a Chat (from any sticky type), never onto a started one", () => {
    const folder = "/Users/me/.harbormaster/automations";
    const request = automationsEditRequest(folder);
    for (const type of ["development", "review", "chat"]) {
      const draft = applyDraftPrefill(
        emptyDraft(
          null,
          { ...emptyPrefs(), type, where: "repo:github.com/a/b" },
          type,
        ),
        request,
      );
      expect(draft).toMatchObject({
        type: "chat",
        where: `folder:${folder}`,
        title: "Edit automations",
        prompt: request.prompt,
        baseRef: null,
      });
      // Submitting (the user's call) creates a folder chat in the automations dir.
      expect(planSubmit(draft, "start", null)).toEqual({
        command: "createTask",
        input: expect.objectContaining({
          type: "chat",
          title: "Edit automations",
          folderPath: folder,
          start: true,
        }),
      });
    }
    const started = { ...emptyDraft(), prompt: "my own work" };
    expect(applyDraftPrefill(started, request)).toBe(started);
    // Without a type, a prompt still never lands in a Review draft.
    expect(
      applyDraftPrefill(emptyDraft(null, emptyPrefs(), "review"), {
        prompt: "x",
      }).type,
    ).toBe("development");
  });

  it("remembers the last choice, defaulting to Edit in chat", () => {
    const map = new Map<string, string>();
    const storage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
    };
    expect(readAutomationsEditChoice(storage)).toBe("chat");
    writeAutomationsEditChoice(storage, "app");
    expect(map.get(AUTOMATIONS_EDIT_CHOICE_KEY)).toBe("app");
    expect(readAutomationsEditChoice(storage)).toBe("app");
    writeAutomationsEditChoice(storage, "chat");
    expect(readAutomationsEditChoice(storage)).toBe("chat");
    map.set(AUTOMATIONS_EDIT_CHOICE_KEY, "garbage");
    expect(readAutomationsEditChoice(storage)).toBe("chat");
    const broken = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    expect(readAutomationsEditChoice(broken)).toBe("chat");
    expect(() => writeAutomationsEditChoice(broken, "app")).not.toThrow();
  });

  it("copies the pre-rename harbormaster.rules.editWith choice to the new key, once", () => {
    const map = new Map<string, string>([
      [LEGACY_RULES_EDIT_CHOICE_KEY, "app"],
    ]);
    const storage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
    };
    expect(readAutomationsEditChoice(storage)).toBe("app");
    expect(map.get(AUTOMATIONS_EDIT_CHOICE_KEY)).toBe("app");
    // The new key wins from then on; the old one is left alone.
    map.set(AUTOMATIONS_EDIT_CHOICE_KEY, "chat");
    expect(readAutomationsEditChoice(storage)).toBe("chat");
    expect(map.get(LEGACY_RULES_EDIT_CHOICE_KEY)).toBe("app");
  });
});
