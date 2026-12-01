// The import tools (docs/import.md "CLI / MCP"): arg shaping onto the core
// commands, and the text for grouped / blocked / hidden / forkable items
// and undo. A fake `CoreCommands` (the contract), not the stores.

import { describe, expect, it } from "vitest";
import type { CoreCommands } from "../src/contracts/commands.js";
import type {
  ImportCandidate,
  ImportCandidateListing,
  ImportItemsInput,
  ImportItemsResult,
  ResumableSession,
  ResumableSessionListing,
  ResumeSessionInput,
  ResumeSessionResult,
  UndoImportResult,
} from "../src/contracts/import.js";
import {
  dispatchToolCall,
  formatImportListText,
  formatUndoImportText,
  TOOL_CATALOG,
} from "../src/tools/index.js";

const NOW = "2026-11-25T12:00:00.000Z";

function candidate(
  over: Partial<ImportCandidate> & { id: string },
): ImportCandidate {
  return {
    folderPath: `/w/${over.id}`,
    kind: "worktree",
    groupLabel: "acme/app",
    title: `Title ${over.id}`,
    titleSource: "session",
    sessions: [
      {
        harness: "claude-code",
        sessionId: `s-${over.id}`,
        sessionPath: `/s/${over.id}.jsonl`,
        lastActiveAt: "2026-11-22T12:00:00.000Z",
        userPrompts: 5,
        canFork: true,
      },
    ],
    defaultSessionId: `s-${over.id}`,
    sources: ["claude-code"],
    lastActiveAt: "2026-11-22T12:00:00.000Z",
    preselected: false,
    ...over,
  };
}

const running = candidate({
  id: "run1",
  blocked: "running",
  sessions: [
    {
      harness: "cursor",
      sessionId: "s-run1",
      sessionPath: "/s/run1",
      lastActiveAt: "2026-11-24T12:00:00.000Z",
      userPrompts: 4,
      canFork: false,
      running: {
        where: "terminal",
        precision: "folder",
        message: "Running in a terminal: close it there.",
      },
    },
  ],
  defaultSessionId: "s-run1",
  sources: ["cursor"],
});

const listing: ImportCandidateListing = {
  scannedAt: NOW,
  sources: [
    { id: "claude-code", label: "Claude Code", found: 3 },
    { id: "cursor", label: "Cursor", found: 1, error: "unknown format v9" },
  ],
  groups: [
    {
      id: "repo-a",
      label: "acme/app",
      candidates: [
        candidate({
          id: "a1",
          branch: "feat/x",
          preselected: true,
          pullRequest: { number: 12, url: "u", state: "merged" },
          sessions: [
            ...candidate({ id: "a1" }).sessions,
            {
              harness: "codex",
              sessionId: "other",
              sessionPath: "/s/o",
              lastActiveAt: "2026-10-01T00:00:00.000Z",
              userPrompts: 9,
              canFork: true,
            },
          ],
        }),
        candidate({
          id: "a2",
          blocked: "on-board",
          onBoardTaskId: "t-9",
        }),
        {
          ...running,
          preselected: true,
          sessions: [
            {
              ...(running.sessions[0] as ImportCandidate["sessions"][number]),
              canFork: true,
              harness: "claude-code",
              running: {
                where: "herdr",
                precision: "session",
                message: "Running in herdr: close it there, or fork it.",
              },
            },
          ],
        },
        candidate({ id: "h1", hidden: "tiny" }),
        candidate({ id: "h2", hidden: "tiny" }),
        candidate({ id: "h3", hidden: "folder-missing" }),
      ],
    },
    {
      id: "folder:/x",
      label: "scratch",
      candidates: [
        candidate({
          id: "c1",
          kind: "folder",
          groupLabel: "scratch",
          titleSource: "herdr",
        }),
      ],
    },
  ],
};

function fake(over: Partial<CoreCommands> = {}): CoreCommands {
  return {
    listImportCandidates: async () => listing,
    importItems: async () => {
      throw new Error("importItems must not be called");
    },
    undoImport: async () => {
      throw new Error("undoImport must not be called");
    },
    ...over,
  } as unknown as CoreCommands;
}

describe("catalog", () => {
  it("lists the three import tools, warning that they import the user's sessions", () => {
    const tools = TOOL_CATALOG.filter((t) => t.name.startsWith("import_"));
    expect(tools.map((t) => t.name)).toEqual([
      "import_list",
      "import_apply",
      "import_undo",
    ]);
    const resume = TOOL_CATALOG.filter((t) => t.name.startsWith("resume_"));
    expect(resume.map((t) => t.name)).toEqual([
      "resume_list",
      "resume_session",
    ]);
    for (const tool of resume) {
      expect(tool.description).toMatch(/USER's/);
      expect(tool.description).toMatch(/Only run it when the user asked/);
    }
    // Move here says it closes a herdr pane
    expect(resume[1]?.description).toMatch(/CLOSES the herdr pane/);
    expect(
      TOOL_CATALOG.find((t) => t.name === "import_apply")?.description,
    ).toMatch(/CLOSES that herdr pane/);
    for (const tool of tools.slice(0, 2)) {
      expect(tool.description).toMatch(/USER's existing agent sessions/);
      expect(tool.description).toMatch(/Only run it when the user asked/);
    }
    expect(tools[2]?.description).toMatch(/Only run it when the user asked/);
  });
});

/** One tool call against the fake core. */
const call = (
  name: string,
  args: Record<string, unknown>,
  commands: CoreCommands = fake(),
) => dispatchToolCall(commands, name, args, {});

describe("import_list", () => {
  it("groups by repository with markers, PR state, other sessions, blocked reasons (fork hint only when possible), hidden count and source errors", async () => {
    const result = await call("import_list", {});
    const text = result.text;
    expect(text).toContain("acme/app (3)");
    expect(text).toContain("scratch (1)");
    expect(text.indexOf("acme/app")).toBeLessThan(text.indexOf("scratch"));
    expect(text).toContain("[x] a1  Title a1 (from session)");
    expect(text).toContain("PR #12 merged");
    expect(text).toContain("+1 other sessions");
    expect(text).toContain("3d ago");
    expect(text).toContain("[-] a2");
    expect(text).toContain("already in Harbormaster (task t-9)");
    expect(text).toContain(
      "Running in herdr: close it there, or fork it. (fork: --fork run1)",
    );
    expect(text).not.toContain("h1");
    expect(text).toContain("3 hidden (--hidden to show).");
    expect(text).toContain("Note: Cursor: unknown format v9");

    // a running item that cannot fork gets no fork hint; hidden items on request
    const solo: ImportCandidateListing = {
      ...listing,
      groups: [{ id: "r", label: "r", candidates: [running] }],
    };
    expect(formatImportListText(solo)).not.toContain("--fork");
    const all = await call("import_list", { includeHidden: true });
    expect(all.text).toContain("hidden: folder-missing");
  });
});

describe("import_apply", () => {
  it("shapes ids, preselected, titles, sessions and forks into one importItems call and prints the undo command", async () => {
    let sent: ImportItemsInput | undefined;
    const answer: ImportItemsResult = {
      batchId: "b-1",
      imported: [{ candidateId: "a1", taskId: "t-1" }],
      skipped: [{ candidateId: "run1", reason: "running", detail: "in herdr" }],
      leftOut: { running: 1, "folder-missing": 1 },
    };
    const result = await call(
      "import_apply",
      {
        candidateIds: ["c1"],
        preselected: true,
        titles: { a1: "  Better title  " },
        sessions: { a1: "other" },
        forks: ["c1"],
      },
      fake({
        importItems: async (input) => {
          sent = input;
          return answer;
        },
      }),
    );
    // preselected adds a1 and run1; core validates (run1 is blocked: it skips it)
    expect(sent?.items).toEqual([
      { candidateId: "c1", sessionId: "s-c1", title: "Title c1", fork: true },
      { candidateId: "a1", sessionId: "other", title: "Better title" },
      { candidateId: "run1", sessionId: "s-run1", title: "Title run1" },
    ]);
    expect(result.text).toBe(
      [
        "Imported 1 task.",
        "  + a1 → task t-1",
        "  - run1: running elsewhere (in herdr)",
        "Left out: running elsewhere: 1, folder missing: 1.",
        "Undo with: harbormaster import undo b-1",
      ].join("\n"),
    );
    await expect(call("import_apply", {})).rejects.toThrow(
      /candidateIds and\/or preselected/,
    );
  });
});

describe("import_undo", () => {
  it("forwards the batch id and lists what was removed and kept, or that there was nothing", async () => {
    let asked: string | undefined;
    const answer: UndoImportResult = {
      batchId: "b-1",
      removed: ["t-1", "t-2"],
      kept: [{ taskId: "t-3", title: "Opened one" }],
    };
    const result = await call(
      "import_undo",
      { batchId: "b-1" },
      fake({
        undoImport: async (batchId) => {
          asked = batchId;
          return answer;
        },
      }),
    );
    expect(asked).toBe("b-1");
    expect(result.text).toBe(
      "Removed 2 tasks.\n  kept t-3 (opened or changed since): Opened one",
    );
    expect(
      formatUndoImportText({ batchId: "b", removed: [], kept: [] }),
    ).toContain("Nothing to undo");
  });
});

describe("import_apply moveHere", () => {
  it("marks the listed candidates with moveHere", async () => {
    let sent: ImportItemsInput | undefined;
    await call(
      "import_apply",
      { candidateIds: ["c1", "a1"], moveHere: ["a1"] },
      fake({
        importItems: async (input) => {
          sent = input;
          return { imported: [], skipped: [], leftOut: {} };
        },
      }),
    );
    expect(sent?.items).toEqual([
      { candidateId: "c1", sessionId: "s-c1", title: "Title c1" },
      {
        candidateId: "a1",
        sessionId: "s-a1",
        title: "Title a1",
        moveHere: true,
      },
    ]);
  });
});

function row(
  over: Partial<ResumableSession> & { sessionId: string },
): ResumableSession {
  return {
    harness: "claude-code",
    sessionPath: `/s/${over.sessionId}`,
    lastActiveAt: "2026-11-24T12:00:00.000Z",
    userPrompts: 4,
    canFork: true,
    candidateId: `cand-${over.sessionId}`,
    folderPath: "/code/billing",
    folderKind: "checkout",
    groupLabel: "acme/billing",
    taskType: "chat",
    displayTitle: `Chat ${over.sessionId}`,
    ...over,
  };
}

const resumeListing: ResumableSessionListing = {
  scannedAt: NOW,
  sources: [{ id: "claude-code", label: "Claude Code", found: 3 }],
  sessions: [
    row({ sessionId: "r1", displayTitle: "Fix the Invoice bug" }),
    row({
      sessionId: "r2",
      harness: "codex",
      folderPath: "/code/search",
      groupLabel: "acme/search",
      displayTitle: "Add search",
      onBoardTaskId: "t-5",
    }),
    row({
      sessionId: "r3",
      displayTitle: "Open pane",
      running: {
        where: "herdr",
        precision: "session",
        message: "Open in herdr (idle): Move here, or fork it.",
      },
      moveHere: {
        orchestrator: "herdr",
        orchestratorSession: "default",
        paneId: "w1:p2",
        agentStatus: "idle",
        confirm: "x",
      },
    }),
  ],
};

describe("resume_list", () => {
  it("lists rows with their state and filters by title, folder and agent, case-insensitively", async () => {
    const commands = fake({ listResumableSessions: async () => resumeListing });
    const all = await call("resume_list", {}, commands);
    expect(all.text).toContain("r1  Fix the Invoice bug");
    expect(all.text).toContain("already a task (t-5)");
    expect(all.text).toContain("--move-here closes herdr pane w1:p2");
    expect(all.text).toContain("harbormaster resume <sessionId>");
    const byTitle = await call("resume_list", { query: "invoice" }, commands);
    expect(byTitle.text).toContain("r1");
    expect(byTitle.text).not.toContain("r2");
    expect(
      (await call("resume_list", { query: "SEARCH" }, commands)).text,
    ).toContain("r2");
    expect(
      (await call("resume_list", { query: "codex" }, commands)).text,
    ).toMatch(/r2/);
    expect((await call("resume_list", { query: "zzz" }, commands)).text).toBe(
      "No conversation matches.",
    );
  });

  it("forwards includeOlder", async () => {
    let asked: unknown;
    await call(
      "resume_list",
      { includeOlder: true },
      fake({
        listResumableSessions: async (input) => {
          asked = input;
          return resumeListing;
        },
      }),
    );
    expect(asked).toEqual({ includeOlder: true });
  });
});

describe("resume_session", () => {
  it("resolves the candidate from the session id, passes fork / moveHere, and says what to do next", async () => {
    let sent: ResumeSessionInput | undefined;
    const answers: ResumeSessionResult[] = [
      { status: "created", taskId: "t-9" },
      { status: "existing", taskId: "t-5" },
      { status: "refused", reason: "running", detail: "Running in herdr." },
    ];
    const commands = fake({
      listResumableSessions: async () => resumeListing,
      resumeSession: async (input) => {
        sent = input;
        return answers.shift() as ResumeSessionResult;
      },
    });
    const created = await call(
      "resume_session",
      { sessionId: "r3", moveHere: true },
      commands,
    );
    expect(sent).toEqual({
      candidateId: "cand-r3",
      sessionId: "r3",
      moveHere: true,
    });
    expect(created.text).toContain(
      "Open the task in Harbormaster to continue.",
    );
    const existing = await call(
      "resume_session",
      { sessionId: "r2", candidateId: "given", fork: true },
      commands,
    );
    expect(sent).toEqual({ candidateId: "given", sessionId: "r2", fork: true });
    expect(existing.text).toContain("already task t-5");
    const refused = await call("resume_session", { sessionId: "r1" }, commands);
    expect(refused.text).toBe(
      "Not resumed: running elsewhere (Running in herdr.).",
    );
    await expect(
      call("resume_session", { sessionId: "nope" }, commands),
    ).rejects.toThrow(/No conversation with session id nope/);
  });
});
