// The import engine (docs/import.md "Engine"): grouping, dedupe, titles,
// hidden reasons, preselect, running (I3, I13), fork capability, left-out.

import { describe, expect, it } from "vitest";
import type {
  ImportOrchestratorPane,
  ImportOrchestratorRecord,
  ImportPullRequestInfo,
  ImportSessionRecord,
  RunningAgentProcess,
} from "../src/contracts/import.js";
import {
  buildImportCandidates,
  buildResumeRows,
  countLeftOut,
  humanizeBranch,
  type ImportEngineInput,
  type ImportFolderFacts,
  importCandidateId,
  isTinySession,
  proposeTitle,
  summarizeImport,
} from "../src/engines/import.js";

const NOW = new Date("2026-11-24T12:00:00Z");
const daysAgo = (n: number) =>
  new Date(NOW.getTime() - n * 86_400_000).toISOString();

function session(over: Partial<ImportSessionRecord> = {}): ImportSessionRecord {
  return {
    harness: "claude-code",
    sessionId: "s1",
    sessionPath: "/store/s1.jsonl",
    cwd: "/code/app-wt",
    lastActiveAt: daysAgo(1),
    userPrompts: 5,
    ...over,
  };
}

const WORKTREE: ImportFolderFacts = {
  exists: true,
  kind: "worktree",
  repositoryId: "github.com/acme/app",
  groupLabel: "acme/app",
  branch: "feature/add-login",
};

function run(
  over: Partial<ImportEngineInput> & { sessions?: ImportSessionRecord[] },
) {
  const input: ImportEngineInput = {
    sessions: [],
    orchestrations: [],
    running: [],
    canonical: (path) => path,
    facts: () => WORKTREE,
    board: {
      folders: new Map(),
      sessionIds: new Map(),
      sessionPaths: new Map(),
    },
    pullRequest: () => undefined,
    canFork: (harness) => harness !== "cursor",
    now: NOW,
    ...over,
  };
  return buildImportCandidates(input);
}
const only = (groups: ReturnType<typeof run>) => {
  expect(groups).toHaveLength(1);
  expect(groups[0]?.candidates).toHaveLength(1);
  return groups[0]?.candidates[0] as NonNullable<
    ReturnType<typeof run>[0]
  >["candidates"][0];
};

describe("merging per folder", () => {
  it("one candidate per canonical folder across harnesses; the newest session is the default", () => {
    const groups = run({
      sessions: [
        session({ sessionId: "old", lastActiveAt: daysAgo(5) }),
        session({
          harness: "codex",
          sessionId: "new",
          lastActiveAt: daysAgo(1),
          cwd: "/link/app-wt",
        }),
      ],
      canonical: (path) => path.replace("/link", "/code"),
    });
    const candidate = only(groups);
    expect(candidate.sessions.map((s) => s.sessionId)).toEqual(["new", "old"]);
    expect(candidate.defaultSessionId).toBe("new");
    expect(candidate.sources.sort()).toEqual(["claude-code", "codex"]);
    expect(candidate.id).toBe(importCandidateId("/code/app-wt"));
    expect(candidate.kind).toBe("worktree");
    expect(candidate.branch).toBe("feature/add-login");
  });

  it("an orchestrator record joins on cwd or on a session id and gives the workspace title (I7); alone it makes no candidate", () => {
    const record = (
      over: Partial<ImportOrchestratorRecord>,
    ): ImportOrchestratorRecord => ({
      source: "herdr",
      orchestratorSession: "default",
      workspaceName: "Login rework",
      cwd: "/code/app-wt",
      sessions: [],
      running: false,
      ...over,
    });
    const byCwd = only(
      run({
        sessions: [session({ title: "A session" })],
        orchestrations: [record({})],
      }),
    );
    expect(byCwd).toMatchObject({
      title: "Login rework",
      titleSource: "herdr",
    });
    expect(byCwd.sources).toContain("herdr");
    const bySession = record({
      cwd: "/somewhere/else",
      sessions: [{ agent: "claude", harness: "claude-code", sessionId: "s1" }],
    });
    expect(
      only(run({ sessions: [session()], orchestrations: [bySession] }))
        .titleSource,
    ).toBe("herdr");
    expect(run({ orchestrations: [record({ cwd: "/x" })] })).toEqual([]);
  });
});

describe("titles (I7)", () => {
  it("falls through workspace → PR → session → branch → folder", () => {
    const base = { folderPath: "/code/app-wt" };
    expect(
      proposeTitle({
        ...base,
        workspaceName: "W",
        pullRequestTitle: "P",
        sessionTitle: "S",
        branch: "b",
      }).source,
    ).toBe("herdr");
    expect(
      proposeTitle({
        ...base,
        pullRequestTitle: "P",
        sessionTitle: "S",
        branch: "b",
      }),
    ).toEqual({ title: "P", source: "pull-request" });
    expect(proposeTitle({ ...base, sessionTitle: "S", branch: "b" })).toEqual({
      title: "S",
      source: "session",
    });
    expect(proposeTitle({ ...base, branch: "feature/add-login_form" })).toEqual(
      { title: "Add login form", source: "branch" },
    );
    expect(proposeTitle({ ...base, branch: "main" })).toEqual({
      title: "app-wt",
      source: "folder",
    });
    expect(proposeTitle(base).source).toBe("folder");
    expect(humanizeBranch("fix-it")).toBe("Fix it");
  });

  it("uses the PR title for a worktree item but never for a plain folder", () => {
    const pr: ImportPullRequestInfo = {
      number: 4,
      url: "u",
      title: "Add login",
      state: "open",
    };
    expect(
      only(run({ sessions: [session()], pullRequest: () => pr })),
    ).toMatchObject({ title: "Add login", titleSource: "pull-request" });
    const folder = only(
      run({
        sessions: [session()],
        facts: () => ({ exists: true, kind: "folder" }),
        pullRequest: () => pr,
      }),
    );
    expect(folder.pullRequest).toBeUndefined();
  });
});

describe("dedupe against the board", () => {
  it("a folder, session id or session path a task already holds (archived included) is on-board and not selectable", () => {
    const empty = {
      folders: new Map(),
      sessionIds: new Map(),
      sessionPaths: new Map(),
    };
    for (const [key, value] of [
      ["folders", "/code/app-wt"],
      ["sessionIds", "s1"],
      ["sessionPaths", "/store/s1.jsonl"],
    ] as const) {
      const candidate = only(
        run({
          sessions: [session()],
          board: { ...empty, [key]: new Map([[value, `t-${key}`]]) },
        }),
      );
      expect(candidate).toMatchObject({
        blocked: "on-board",
        onBoardTaskId: `t-${key}`,
        preselected: false,
      });
    }
  });
});

describe("hidden reasons and preselect (I5, I6)", () => {
  it("tiny: every session under 3 prompts; a hidden item stays selectable but unticked, and tiny beats missing", () => {
    expect(
      only(
        run({
          sessions: [
            session({ userPrompts: 2 }),
            session({ sessionId: "b", userPrompts: 3 }),
          ],
        }),
      ).hidden,
    ).toBeUndefined();
    const candidate = only(
      run({
        sessions: [session({ userPrompts: 1 })],
        facts: () => ({ ...WORKTREE, exists: false }),
      }),
    );
    expect(candidate).toMatchObject({ hidden: "tiny", preselected: false });
    expect(candidate.blocked).toBeUndefined();
  });
  it("folder-missing, not-a-project, harbormaster-leftover", () => {
    expect(
      only(
        run({
          sessions: [session()],
          facts: () => ({ ...WORKTREE, exists: false }),
        }),
      ).hidden,
    ).toBe("folder-missing");
    expect(
      only(
        run({ sessions: [session({ cwd: "/home/me" })], homeDir: "/home/me" }),
      ).hidden,
    ).toBe("not-a-project");
    expect(
      only(
        run({
          sessions: [session({ cwd: "/state/worktrees/app/x" })],
          worktreesRoot: "/state/worktrees",
        }),
      ).hidden,
    ).toBe("harbormaster-leftover");
    // a worktree a task holds is on-board, not a leftover
    const held = only(
      run({
        sessions: [session({ cwd: "/state/worktrees/app/x" })],
        worktreesRoot: "/state/worktrees",
        board: {
          folders: new Map([["/state/worktrees/app/x", "t"]]),
          sessionIds: new Map(),
          sessionPaths: new Map(),
        },
      }),
    );
    expect(held.hidden).toBeUndefined();
  });
  it("30-day window and `includeOlder`; 7-day preselect", () => {
    const sessions = [session({ lastActiveAt: daysAgo(40) })];
    expect(run({ sessions })).toEqual([]);
    expect(only(run({ sessions, includeOlder: true })).preselected).toBe(false);
    expect(
      only(run({ sessions: [session({ lastActiveAt: daysAgo(6) })] }))
        .preselected,
    ).toBe(true);
    expect(
      only(run({ sessions: [session({ lastActiveAt: daysAgo(8) })] }))
        .preselected,
    ).toBe(false);
  });
  it("a merged or closed PR is listed unticked with its state", () => {
    for (const state of ["merged", "closed"] as const) {
      const candidate = only(
        run({
          sessions: [session()],
          pullRequest: () => ({ number: 1, url: "u", state }),
        }),
      );
      expect(candidate.preselected).toBe(false);
      expect(candidate.pullRequest?.state).toBe(state);
    }
    expect(
      only(
        run({
          sessions: [session()],
          pullRequest: () => ({ number: 1, url: "u", state: "draft" }),
        }),
      ).preselected,
    ).toBe(true);
  });
});

describe("running elsewhere (I3, I13)", () => {
  const proc = (over: Partial<RunningAgentProcess>): RunningAgentProcess => ({
    harness: "pi",
    pid: 10,
    cwd: "/code/app-wt",
    ...over,
  });

  it("Claude with a published session id marks exactly that session", () => {
    const candidate = only(
      run({
        sessions: [
          session({ sessionId: "live" }),
          session({ sessionId: "other", lastActiveAt: daysAgo(3) }),
        ],
        running: [proc({ harness: "claude-code", sessionId: "other" })],
      }),
    );
    expect(
      candidate.sessions.find((s) => s.sessionId === "other")?.running,
    ).toMatchObject({ where: "terminal", precision: "session" });
    expect(
      candidate.sessions.find((s) => s.sessionId === "live")?.running,
    ).toBeUndefined();
    // the default (newest) session is free: the row is selectable, the picker shows the other one running
    expect(candidate.blocked).toBeUndefined();
  });

  it("without a published session id (Pi, Codex, Cursor, a Claude without its registry) EVERY session of that harness in the folder is running; other folders are untouched", () => {
    for (const harness of ["pi", "codex", "cursor", "claude-code"]) {
      const other = harness === "claude-code" ? "pi" : "claude-code";
      const candidate = only(
        run({
          sessions: [
            session({ harness, sessionId: "a" }),
            session({ harness, sessionId: "b", lastActiveAt: daysAgo(4) }),
            session({
              harness: other,
              sessionId: "c",
              lastActiveAt: daysAgo(2),
            }),
          ],
          running: [
            proc({ harness }),
            proc({ harness: other, cwd: "/code/other" }),
          ],
        }),
      );
      expect(
        candidate.sessions.filter((s) => s.running).map((s) => s.sessionId),
      ).toEqual(["a", "b"]);
      expect(candidate.sessions[0]?.running?.precision).toBe("folder");
      expect(candidate.blocked).toBe("running");
    }
  });

  it("herdr says running: a ref with the session id is session-exact, a bare agent of the same harness is folder-level; herdr names the place", () => {
    const record = (
      refs: ImportOrchestratorRecord["sessions"],
    ): ImportOrchestratorRecord => ({
      source: "herdr",
      orchestratorSession: "default",
      cwd: "/code/app-wt",
      sessions: refs,
      running: true,
    });
    const exact = only(
      run({
        sessions: [
          session({ harness: "pi", sessionId: "a" }),
          session({ harness: "pi", sessionId: "b", lastActiveAt: daysAgo(3) }),
        ],
        orchestrations: [
          record([{ agent: "pi", harness: "pi", sessionId: "b" }]),
        ],
      }),
    );
    expect(
      exact.sessions.find((s) => s.sessionId === "b")?.running,
    ).toMatchObject({ where: "herdr", precision: "session" });
    // R2: a record whose pane names a session marks only that one; the other Pi session stays free
    expect(
      exact.sessions.find((s) => s.sessionId === "a")?.running,
    ).toBeUndefined();
    // an agent without a session ref still marks the same harness in its folder
    const bare = only(
      run({
        sessions: [session({ harness: "pi", sessionId: "a" })],
        orchestrations: [record([{ agent: "pi", harness: "pi" }])],
      }),
    );
    expect(bare.sessions[0]?.running).toMatchObject({
      where: "herdr",
      precision: "folder",
    });
    // herdr + a process for the same session: herdr wins as the place
    const both = only(
      run({
        sessions: [session({ harness: "pi", sessionId: "a" })],
        orchestrations: [record([{ agent: "pi", harness: "pi" }])],
        running: [proc({ harness: "pi" })],
      }),
    );
    expect(both.sessions[0]?.running?.where).toBe("herdr");
    expect(both.sessions[0]?.running?.message).toContain("Running in herdr");
  });

  it("fork support comes from the capability: Cursor says close it, others offer a fork", () => {
    const cursor = only(
      run({
        sessions: [session({ harness: "cursor" })],
        running: [proc({ harness: "cursor" })],
      }),
    );
    expect(cursor.sessions[0]).toMatchObject({ canFork: false });
    expect(cursor.sessions[0]?.running?.message).not.toContain("fork");
    const pi = only(
      run({
        sessions: [session({ harness: "pi" })],
        running: [proc({ harness: "pi" })],
      }),
    );
    expect(pi.sessions[0]).toMatchObject({ canFork: true });
    expect(pi.sessions[0]?.running?.message).toContain("fork it");
    const asked: string[] = [];
    run({
      sessions: [session({ harness: "x-custom" })],
      canFork: (h) => {
        asked.push(h);
        return false;
      },
    });
    expect(asked).toEqual(["x-custom"]);
  });
});

describe("grouping, sorting, left out", () => {
  it("groups by repository, newest first; non-git folders are their own groups", () => {
    const groups = run({
      sessions: [
        session({ cwd: "/code/a-1", lastActiveAt: daysAgo(3), sessionId: "1" }),
        session({ cwd: "/code/a-2", lastActiveAt: daysAgo(1), sessionId: "2" }),
        session({
          cwd: "/code/notes",
          lastActiveAt: daysAgo(2),
          sessionId: "3",
        }),
      ],
      facts: (folder) =>
        folder === "/code/notes"
          ? { exists: true, kind: "folder" }
          : { ...WORKTREE, groupLabel: "acme/a" },
    });
    expect(groups.map((g) => g.id)).toEqual([
      "github.com/acme/app",
      "folder:/code/notes",
    ]);
    expect(groups[0]?.candidates.map((c) => c.defaultSessionId)).toEqual([
      "2",
      "1",
    ]);
    expect(groups[1]?.label).toBe("notes");
  });

  it("counts running and folder-missing as left out, never tiny / on-board; imported (forked) ones are not", () => {
    const groups = run({
      sessions: [
        session({ cwd: "/code/run", sessionId: "r", harness: "pi" }),
        session({ cwd: "/code/gone", sessionId: "g" }),
        session({ cwd: "/code/tiny", sessionId: "t", userPrompts: 1 }),
        session({ cwd: "/code/board", sessionId: "b" }),
        session({ cwd: "/code/forked", sessionId: "f", harness: "pi" }),
      ],
      running: [
        { harness: "pi", pid: 1, cwd: "/code/run" },
        { harness: "pi", pid: 2, cwd: "/code/forked" },
      ],
      facts: (folder) => ({ ...WORKTREE, exists: folder !== "/code/gone" }),
      board: {
        folders: new Map([["/code/board", "t"]]),
        sessionIds: new Map(),
        sessionPaths: new Map(),
      },
    });
    const forkedId = importCandidateId("/code/forked");
    expect(countLeftOut(groups, new Set([forkedId]), [])).toEqual({
      running: 1,
      "folder-missing": 1,
    });
    expect(
      countLeftOut(groups, new Set(), [{ candidateId: "x", reason: "error" }]),
    ).toEqual({ running: 2, "folder-missing": 1, error: 1 });
  });

  it("summary title names sources and the left-out reasons", () => {
    expect(
      summarizeImport(12, ["Claude Code", "Codex", "herdr"], {
        running: 2,
        "folder-missing": 1,
      }).title,
    ).toBe(
      "Imported 12 tasks from Claude Code, Codex and herdr · 3 left out (running elsewhere: 2, folder missing: 1)",
    );
    expect(summarizeImport(1, ["Pi"], {}).title).toBe(
      "Imported 1 task from Pi",
    );
  });
});

// --- Revision 2 (docs/import.md R1-R6) -----------------------------------

const CHECKOUT: ImportFolderFacts = {
  exists: true,
  kind: "checkout",
  repositoryId: "github.com/acme/app",
  groupLabel: "acme/app",
  branch: "main",
};

describe("one item per session in a checkout or folder (R1)", () => {
  const three = [
    session({ sessionId: "a", cwd: "/code/app", title: "Fix login" }),
    session({
      sessionId: "b",
      cwd: "/code/app",
      lastActiveAt: daysAgo(2),
      title: "Add search",
    }),
    session({
      harness: "pi",
      sessionId: "c",
      cwd: "/code/app",
      lastActiveAt: daysAgo(3),
    }),
  ];

  it("a checkout and a plain folder list every session as its own item; a worktree stays one item", () => {
    for (const kind of ["checkout", "folder"] as const) {
      const groups = run({
        sessions: three,
        facts: () => ({ ...CHECKOUT, kind }),
      });
      const items = groups.flatMap((g) => g.candidates);
      expect(items).toHaveLength(3);
      expect(items.map((c) => c.sessions.length)).toEqual([1, 1, 1]);
      const folderId = importCandidateId("/code/app");
      for (const item of items)
        expect(item.id.startsWith(`${folderId}.`)).toBe(true);
      expect(new Set(items.map((c) => c.id)).size).toBe(3);
    }
    expect(
      only(run({ sessions: three, facts: () => WORKTREE })).sessions,
    ).toHaveLength(3);
  });

  it("dedupes by session only: a folder task on the same folder does not hide the others", () => {
    const items = run({
      sessions: three,
      facts: () => CHECKOUT,
      board: {
        folders: new Map([["/code/app", "folder-task"]]),
        sessionIds: new Map([["b", "task-b"]]),
        sessionPaths: new Map(),
      },
    }).flatMap((g) => g.candidates);
    expect(items.filter((c) => c.blocked === "on-board")).toHaveLength(1);
    expect(items.find((c) => c.blocked)?.onBoardTaskId).toBe("task-b");
    // a worktree item is still deduped by its folder
    expect(
      only(
        run({
          sessions: three,
          facts: () => WORKTREE,
          board: {
            folders: new Map([["/code/app", "folder-task"]]),
            sessionIds: new Map(),
            sessionPaths: new Map(),
          },
        }),
      ).blocked,
    ).toBe("on-board");
  });

  it("titles: workspace name only when a pane references THAT session, then session title, PR title, branch, folder", () => {
    const record: ImportOrchestratorRecord = {
      source: "herdr",
      orchestratorSession: "default",
      workspaceName: "Billing rework",
      cwd: "/code/app",
      sessions: [],
      running: false,
      serverRunning: false,
      panes: [
        {
          paneId: "w1:p1",
          agent: "claude",
          harness: "claude-code",
          session: { agent: "claude", harness: "claude-code", sessionId: "b" },
          live: false,
        },
      ],
    };
    const items = run({
      sessions: three,
      facts: () => CHECKOUT,
      orchestrations: [record],
      pullRequest: () => ({
        number: 1,
        url: "u",
        title: "PR title",
        state: "open",
      }),
    }).flatMap((g) => g.candidates);
    const byTitle = (id: string) =>
      items.find((c) => c.defaultSessionId === id);
    expect(byTitle("b")).toMatchObject({
      title: "Billing rework",
      titleSource: "herdr",
    });
    // session title beats the PR title for per-session items
    expect(byTitle("a")).toMatchObject({
      title: "Fix login",
      titleSource: "session",
    });
    expect(byTitle("c")).toMatchObject({
      title: "PR title",
      titleSource: "pull-request",
    });
  });
});

describe("tiny and per-folder preselect (R6)", () => {
  it("tiny: no prompt, or few prompts AND few replies", () => {
    expect(isTinySession({ userPrompts: 0, agentReplies: 50 })).toBe(true);
    expect(isTinySession({ userPrompts: 2 })).toBe(true);
    expect(isTinySession({ userPrompts: 2, agentReplies: 7 })).toBe(true);
    expect(isTinySession({ userPrompts: 1, agentReplies: 8 })).toBe(false);
    expect(isTinySession({ userPrompts: 3 })).toBe(false);
    const item = only(
      run({
        sessions: [session({ userPrompts: 1, agentReplies: 9 })],
      }),
    );
    expect(item.hidden).toBeUndefined();
    expect(
      only(run({ sessions: [session({ userPrompts: 1, agentReplies: 2 })] }))
        .hidden,
    ).toBe("tiny");
  });

  it("pre-ticks the 5 newest eligible per-session items of a folder; blocked, tiny and stale ones never count", () => {
    const sessions = Array.from({ length: 8 }, (_, i) =>
      session({
        sessionId: `s${i}`,
        cwd: "/code/app",
        lastActiveAt: daysAgo(i * 0.5 + 0.1),
        // s0 is tiny, s1 is running (a Claude registry entry)
        userPrompts: i === 0 ? 1 : 5,
      }),
    );
    const items = run({
      sessions,
      facts: () => CHECKOUT,
      running: [
        { harness: "claude-code", pid: 9, cwd: "/elsewhere", sessionId: "s1" },
      ],
    }).flatMap((g) => g.candidates);
    const ticked = items
      .filter((c) => c.preselected)
      .map((c) => c.defaultSessionId);
    expect(ticked).toEqual(["s2", "s3", "s4", "s5", "s6"]);
    // s7 is within 7 days but beyond the cap
    expect(items.find((c) => c.defaultSessionId === "s7")?.preselected).toBe(
      false,
    );
  });
});

describe("herdr marks (R2)", () => {
  const pane = (
    over: Partial<ImportOrchestratorPane>,
  ): ImportOrchestratorPane => ({
    paneId: "w1:p1",
    agent: "pi",
    harness: "pi",
    live: true,
    agentStatus: "working",
    ...over,
  });
  const record = (
    panes: ImportOrchestratorPane[],
    over: Partial<ImportOrchestratorRecord> = {},
  ): ImportOrchestratorRecord => ({
    source: "herdr",
    orchestratorSession: "default",
    cwd: "/code/app-wt",
    sessions: [],
    running: true,
    serverRunning: true,
    panes,
    ...over,
  });
  const two = [
    session({ harness: "pi", sessionId: "a" }),
    session({ harness: "pi", sessionId: "b", lastActiveAt: daysAgo(3) }),
    session({
      harness: "claude-code",
      sessionId: "c",
      lastActiveAt: daysAgo(4),
    }),
  ];
  const marked = (groups: ReturnType<typeof run>) =>
    Object.fromEntries(
      only(groups).sessions.map((s) => [s.sessionId, s.running?.where ?? null]),
    );

  it("a pane naming a session marks exactly it, even from another folder", () => {
    expect(
      marked(
        run({
          sessions: two,
          orchestrations: [
            record(
              [
                pane({
                  session: { agent: "pi", harness: "pi", sessionId: "b" },
                }),
              ],
              { cwd: "/code/somewhere-else" },
            ),
          ],
        }),
      ),
    ).toEqual({ a: null, b: "herdr", c: null });
  });

  it("a pane naming a session in its own folder leaves the harness's other sessions free; a saved or live-less pane marks no folder", () => {
    expect(
      marked(
        run({
          sessions: two,
          orchestrations: [
            record([
              pane({ session: { agent: "pi", harness: "pi", sessionId: "b" } }),
            ]),
          ],
        }),
      ),
    ).toEqual({ a: null, b: "herdr", c: null });
    expect(
      marked(
        run({
          sessions: two,
          orchestrations: [
            record([pane({ live: false, agentStatus: undefined })], {
              serverRunning: false,
              running: false,
            }),
          ],
        }),
      ),
    ).toEqual({ a: null, b: null, c: null });
  });

  it("a pane with a harness but no session marks that harness in its own folder only", () => {
    const orchestrations = [record([pane({})])];
    expect(marked(run({ sessions: two, orchestrations }))).toEqual({
      a: "herdr",
      b: "herdr",
      c: null,
    });
    // another folder: nothing
    expect(
      marked(
        run({
          sessions: two,
          orchestrations: [record([pane({})], { cwd: "/code/other" })],
        }),
      ),
    ).toEqual({ a: null, b: null, c: null });
  });

  it("a pane with no harness marks nothing", () => {
    expect(
      marked(
        run({
          sessions: two,
          orchestrations: [
            record([pane({ agent: undefined, harness: undefined })]),
          ],
        }),
      ),
    ).toEqual({ a: null, b: null, c: null });
  });

  it("a saved pane marks its session as saved whatever the server state (unknown, running or stopped)", () => {
    const saved = pane({
      live: false,
      agentStatus: undefined,
      session: { agent: "pi", harness: "pi", sessionId: "b" },
    });
    expect(
      marked(
        run({
          sessions: two,
          orchestrations: [
            record([saved], { serverRunning: false, running: false }),
          ],
        }),
      ),
    ).toEqual({ a: null, b: "saved", c: null });
    expect(
      marked(
        run({
          sessions: two,
          orchestrations: [
            record([saved], { serverRunning: true, running: false }),
          ],
        }),
      ),
    ).toEqual({ a: null, b: "saved", c: null });
    expect(
      marked(
        run({
          sessions: two,
          orchestrations: [
            record([saved], { serverRunning: undefined, running: false }),
          ],
        }),
      ),
    ).toEqual({ a: null, b: "saved", c: null });
    const row = only(
      run({
        sessions: two,
        orchestrations: [
          record([saved], { serverRunning: false, running: false }),
        ],
      }),
    ).sessions.find((s) => s.sessionId === "b");
    expect(row?.running?.message).toContain("Saved in herdr");
  });

  it("a record without panes: exact refs, plus the same-harness same-folder rule for a bare agent; no 'every session' fallback", () => {
    const legacy = (refs: ImportOrchestratorRecord["sessions"]) =>
      ({
        source: "herdr",
        orchestratorSession: "default",
        cwd: "/code/app-wt",
        sessions: refs,
        running: true,
      }) satisfies ImportOrchestratorRecord;
    expect(
      marked(
        run({
          sessions: two,
          orchestrations: [
            legacy([{ agent: "pi", harness: "pi", sessionId: "a" }]),
          ],
        }),
      ),
    ).toEqual({ a: "herdr", b: null, c: null });
    expect(
      marked(run({ sessions: two, orchestrations: [legacy([])] })),
    ).toEqual({
      a: null,
      b: null,
      c: null,
    });
  });

  it("processes: any harness' session id marks exactly that session anywhere; app-server is `app`; no id stays folder-level", () => {
    const proc = (over: Partial<RunningAgentProcess>): RunningAgentProcess => ({
      harness: "pi",
      pid: 4,
      cwd: "/somewhere",
      ...over,
    });
    expect(
      marked(
        run({
          sessions: [
            session({ harness: "codex", sessionId: "x" }),
            session({
              harness: "codex",
              sessionId: "y",
              lastActiveAt: daysAgo(2),
            }),
          ],
          running: [
            proc({ harness: "codex", sessionId: "y", host: "app-server" }),
          ],
        }),
      ),
    ).toEqual({ x: null, y: "app" });
    expect(
      marked(
        run({
          sessions: two,
          running: [proc({ cwd: "/code/app-wt" })],
        }),
      ),
    ).toEqual({ a: "terminal", b: "terminal", c: null });
  });

  it("a failed process scan marks every unmarked session unknown", () => {
    const item = only(run({ sessions: two, runningUnknown: "ps failed" }));
    expect(
      item.sessions.every((s) => s.running?.message.includes("Couldn't check")),
    ).toBe(true);
    expect(item.sessions.some((s) => s.moveHere)).toBe(false);
  });
});

describe("Move here offer (R3)", () => {
  const live = (
    status: ImportOrchestratorPane["agentStatus"],
    over: Partial<ImportOrchestratorPane> = {},
  ): ImportOrchestratorPane => ({
    paneId: "w1:p2",
    agent: "claude",
    harness: "claude-code",
    live: true,
    agentStatus: status,
    session: { agent: "claude", harness: "claude-code", sessionId: "s1" },
    ...over,
  });
  const rec = (
    panes: ImportOrchestratorPane[],
    over: Partial<ImportOrchestratorRecord> = {},
  ): ImportOrchestratorRecord => ({
    source: "herdr",
    orchestratorSession: "work",
    workspaceName: "Billing rework",
    cwd: "/code/app-wt",
    sessions: [],
    running: true,
    serverRunning: true,
    panes,
    ...over,
  });
  const offer = (
    orchestrations: ImportOrchestratorRecord[],
    extra: Partial<ImportEngineInput> = {},
  ) =>
    only(
      run({
        sessions: [session({ sessionId: "s1" })],
        orchestrations,
        moveEnabled: true,
        ...extra,
      }),
    ).sessions[0];

  it("offered for one exact live idle or done pane, with the confirmation and the running message", () => {
    for (const status of ["idle", "done"] as const) {
      const row = offer([rec([live(status)])]);
      expect(row?.moveHere).toEqual({
        orchestrator: "herdr",
        orchestratorSession: "work",
        paneId: "w1:p2",
        workspaceName: "Billing rework",
        agentStatus: status,
        confirm:
          "This closes the pane w1:p2 (workspace “Billing rework”) in herdr.",
      });
      expect(
        offer([rec([live(status, { lastInWorkspace: true })])])?.moveHere
          ?.confirm,
      ).toBe(
        "This closes the pane w1:p2 (workspace “Billing rework”) in herdr. Its workspace closes with it.",
      );
      expect(row?.running?.message).toBe(
        `Open in herdr (${status}): Move here, or fork it.`,
      );
    }
  });

  it("never offered mid-turn, blocked, unknown, without the pane control, with a second pane, or beside a saved / folder-level mark", () => {
    for (const status of ["working", "blocked", "unknown"] as const) {
      expect(offer([rec([live(status)])])?.moveHere).toBeUndefined();
    }
    expect(
      offer([rec([live("idle")])], { moveEnabled: false })?.moveHere,
    ).toBeUndefined();
    expect(
      offer([rec([live("idle"), live("idle", { paneId: "w1:p3" })])])?.moveHere,
    ).toBeUndefined();
    // a second pane of the same harness without a session could hold it too
    expect(
      offer([
        rec([
          live("idle"),
          live("idle", { paneId: "w1:p3", session: undefined }),
        ]),
      ])?.moveHere,
    ).toBeUndefined();
    // a saved pane (stopped server) naming it as well
    expect(
      offer([
        rec([live("idle")]),
        rec(
          [
            live("idle", {
              live: false,
              agentStatus: undefined,
              paneId: "w2:p1",
            }),
          ],
          { serverRunning: false },
        ),
      ])?.moveHere,
    ).toBeUndefined();
    // a failed process scan suppresses every offer
    expect(
      offer([rec([live("idle")])], { runningUnknown: "ps failed" })?.moveHere,
    ).toBeUndefined();
    // the pane's own process does not prevent the offer
    expect(
      offer([rec([live("idle")])], {
        running: [
          {
            harness: "claude-code",
            pid: 5,
            cwd: "/code/app-wt",
            sessionId: "s1",
          },
        ],
      })?.moveHere,
    ).toBeDefined();
  });
});

describe("Resume rows (R4)", () => {
  it("one row per session, newest first; worktree → development, checkout → chat; hidden folders skipped; tiny listed", () => {
    const wt = run({
      sessions: [
        session({ sessionId: "w1", title: "Wt title" }),
        session({ sessionId: "w2", lastActiveAt: daysAgo(4) }),
      ],
    });
    const rows = buildResumeRows(wt);
    expect(rows.map((r) => r.sessionId)).toEqual(["w1", "w2"]);
    expect(rows[0]).toMatchObject({
      taskType: "development",
      folderKind: "worktree",
      displayTitle: "Wt title",
      candidateId: importCandidateId("/code/app-wt"),
    });
    // a session without a title takes the item's title
    expect(rows[1]?.displayTitle).toBe("Wt title");

    const checkout = buildResumeRows(
      run({
        sessions: [
          session({ sessionId: "k1", cwd: "/code/app", userPrompts: 1 }),
          session({
            sessionId: "k2",
            cwd: "/code/app",
            lastActiveAt: daysAgo(2),
          }),
        ],
        facts: () => CHECKOUT,
      }),
    );
    expect(checkout.map((r) => [r.sessionId, r.taskType, r.hidden])).toEqual([
      ["k1", "chat", "tiny"],
      ["k2", "chat", undefined],
    ]);

    expect(
      buildResumeRows(
        run({ sessions: [session({ cwd: "/" })], facts: () => undefined }),
      ),
    ).toEqual([]);
    expect(
      buildResumeRows(
        run({
          sessions: [session()],
          facts: () => ({ ...WORKTREE, exists: false }),
        }),
      ),
    ).toEqual([]);
  });

  it("onBoardTaskId: the bound session's task, or the task of a worktree item already on the board", () => {
    const rows = buildResumeRows(
      run({
        sessions: [
          session({ sessionId: "w1" }),
          session({ sessionId: "w2", lastActiveAt: daysAgo(4) }),
        ],
        board: {
          folders: new Map([["/code/app-wt", "task-wt"]]),
          sessionIds: new Map(),
          sessionPaths: new Map(),
        },
      }),
    );
    expect(rows.map((r) => r.onBoardTaskId)).toEqual(["task-wt", "task-wt"]);
    const chat = buildResumeRows(
      run({
        sessions: [
          session({ sessionId: "k1", cwd: "/code/app" }),
          session({
            sessionId: "k2",
            cwd: "/code/app",
            lastActiveAt: daysAgo(2),
          }),
        ],
        facts: () => CHECKOUT,
        board: {
          folders: new Map(),
          sessionIds: new Map([["k2", "task-k2"]]),
          sessionPaths: new Map(),
        },
      }),
    );
    expect(chat.map((r) => r.onBoardTaskId)).toEqual([undefined, "task-k2"]);
  });
});
