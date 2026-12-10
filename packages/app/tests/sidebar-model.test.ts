import { describe, expect, it } from "vitest";
import type { BoardColumn, Task } from "../src/preload/api";
import {
  activityTimestamp,
  archivedTasks,
  clampSidebarWidth,
  filterBoardColumns,
  groupRows,
  importedNotStartedIds,
  matchesQuery,
  nestChildrenUnderParents,
  nextDismissedImported,
  partitionPinned,
  pullRequestUrl,
  relativeTime,
  repoLabel,
  SIDEBAR_DEFAULT_WIDTH,
  type SidebarRow,
  sidebarRows,
  stateChipLabel,
  visibleTaskOrder,
} from "../src/renderer/src/components/sidebar-model";
import { taskRepoLabel } from "../src/renderer/src/lib/repository-label";
import { taskPhase } from "../src/renderer/src/lib/task-stage";

const T0 = "2025-01-01T00:00:00.000Z";

function task(overrides: Partial<Task> & { id: string }): Task {
  return {
    kind: "task",
    state: "working",
    title: overrides.id,
    initialPrompt: "",
    createdAt: T0,
    updatedAt: T0,
    stateChangedAt: T0,
    ...overrides,
  };
}

function row(
  t: Task,
  presence?: SidebarRow["presence"],
  phase: SidebarRow["phase"] = taskPhase(t),
): SidebarRow {
  return { task: t, phase, presence };
}

describe("repoLabel", () => {
  it("uses the last repository-id segment, or scratch", () => {
    expect(repoLabel({ repositoryId: "github.com/org/harbor" })).toBe("harbor");
    expect(repoLabel({})).toBe("scratch");
    expect(repoLabel({ repositoryId: "  " })).toBe("scratch");
  });
});

describe("sidebarRows", () => {
  it("flattens columns in order, keeps open archived tasks, attaches presence", () => {
    const columns: BoardColumn[] = [
      {
        state: "backlog",
        title: "Backlog",
        groups: [{ id: "g1", tasks: [task({ id: "a", state: "backlog" })] }],
      },
      {
        state: "done",
        title: "Done",
        groups: [
          {
            id: "g2",
            tasks: [
              task({ id: "b", state: "done" }),
              task({ id: "c", state: "done", archivedAt: T0 }),
            ],
          },
        ],
      },
    ];
    const rows = sidebarRows(
      columns,
      { a: { live: true, runningTurn: false } },
      new Set(["a", "b", "c"]),
    );
    // "c" is archived but OPEN: an open workspace always gets a row,
    // otherwise it becomes an orphan pane with no rail affordance.
    expect(rows.map((r) => [r.task.id, r.phase])).toEqual([
      ["a", "backlog"],
      ["b", "done"],
      ["c", "done"],
    ]);
    expect(rows[0]?.presence?.live).toBe(true);
    expect(rows[1]?.presence).toBeUndefined();
  });

  it("emits rows in openedTaskIds insertion order, never board order", () => {
    const columns: BoardColumn[] = [
      {
        state: "working",
        title: "Working",
        groups: [
          {
            id: "g",
            tasks: [task({ id: "a" }), task({ id: "b" }), task({ id: "c" })],
          },
        ],
      },
    ];
    const rows = sidebarRows(columns, {}, new Set(["c", "a", "b"]));
    expect(rows.map((r) => r.task.id)).toEqual(["c", "a", "b"]);
    // A column move (a -> done, listed after working) must not move the row.
    const moved: BoardColumn[] = [
      {
        state: "working",
        title: "Working",
        groups: [{ id: "g", tasks: [task({ id: "b" }), task({ id: "c" })] }],
      },
      {
        state: "done",
        title: "Done",
        groups: [{ id: "g2", tasks: [task({ id: "a", state: "done" })] }],
      },
    ];
    expect(
      sidebarRows(moved, {}, new Set(["c", "a", "b"])).map((r) => r.task.id),
    ).toEqual(["c", "a", "b"]);
  });

  it("excludes tasks that are not in the opened set, even if unarchived", () => {
    const columns: BoardColumn[] = [
      {
        state: "backlog",
        title: "Backlog",
        groups: [
          {
            id: "g1",
            tasks: [
              task({ id: "a", state: "backlog" }),
              task({ id: "b", state: "backlog" }),
            ],
          },
        ],
      },
    ];
    const rows = sidebarRows(columns, {}, new Set(["a"]));
    expect(rows.map((r) => r.task.id)).toEqual(["a"]);
  });
});

describe("archivedTasks", () => {
  it("lists only archived tasks, most recently archived first, filtered like rows", () => {
    const done = (id: string, archivedAt?: string, title = id): Task =>
      task({ id, title, state: "done", ...(archivedAt ? { archivedAt } : {}) });
    const columns: BoardColumn[] = [
      {
        state: "working",
        title: "Working",
        groups: [{ id: "w", tasks: [task({ id: "live" })] }],
      },
      {
        state: "done",
        title: "Done",
        groups: [
          {
            id: "d1",
            tasks: [
              done("older", "2025-01-02T00:00:00.000Z", "Fix login"),
              done("visible"),
            ],
          },
          {
            id: "d2",
            tasks: [done("newer", "2025-01-05T00:00:00.000Z", "Ship docs")],
          },
        ],
      },
    ];
    expect(archivedTasks(columns, "").map((t) => t.id)).toEqual([
      "newer",
      "older",
    ]);
    expect(archivedTasks(columns, "login").map((t) => t.id)).toEqual(["older"]);
  });
});

describe("filterBoardColumns", () => {
  const columns: BoardColumn[] = [
    {
      state: "working",
      title: "Working",
      groups: [
        {
          id: "a",
          tasks: [
            task({ id: "login", title: "Fix login" }),
            task({ id: "docs", title: "Ship docs" }),
          ],
        },
        { id: "b", tasks: [task({ id: "other", title: "Other" })] },
      ],
    },
    { state: "done", title: "Done", groups: [] },
  ];

  it("returns the columns as they are without a query", () => {
    expect(filterBoardColumns(columns, "  ")).toBe(columns);
  });

  it("keeps every column, only matching tasks, and drops emptied groups", () => {
    const filtered = filterBoardColumns(columns, "LOGIN");
    expect(filtered.map((column) => column.title)).toEqual(["Working", "Done"]);
    expect(filtered[0]?.groups).toEqual([
      { id: "a", tasks: [expect.objectContaining({ id: "login" })] },
    ]);
  });
});

describe("groupRows", () => {
  const rows = [
    row(task({ id: "s1" })),
    row(task({ id: "z1", repositoryId: "github.com/o/zeta" })),
    row(task({ id: "a1", repositoryId: "github.com/o/alpha" })),
    row(task({ id: "a2", repositoryId: "github.com/o/alpha" }), {
      live: true,
      runningTurn: false,
    }),
    row(task({ id: "a3", repositoryId: "github.com/o/alpha" }), {
      live: true,
      runningTurn: true,
    }),
    row(task({ id: "a4", repositoryId: "github.com/o/alpha" })),
  ];

  it("defaults to alphabetical groups, scratch last, input order within a group (no activity sort)", () => {
    const groups = groupRows(rows);
    expect(groups.map((g) => g.label)).toEqual(["alpha", "zeta", "scratch"]);
    expect(groups[0]?.rows.map((r) => r.task.id)).toEqual([
      "a1",
      "a2",
      "a3",
      "a4",
    ]);
  });

  it("orders rows by the stored task order; unknown ids come after in input order", () => {
    const groups = groupRows(rows, ["a4", "a1"]);
    expect(groups[0]?.rows.map((r) => r.task.id)).toEqual([
      "a4",
      "a1",
      "a2",
      "a3",
    ]);
  });

  it("is unaffected by a presence change (running turn starting/stopping)", () => {
    const before = groupRows(rows, ["a1", "a2", "a3", "a4"]);
    const flipped = rows.map((r) =>
      r.task.id === "a4"
        ? { ...r, presence: { live: true, runningTurn: true } }
        : r,
    );
    const after = groupRows(flipped, ["a1", "a2", "a3", "a4"]);
    expect(after[0]?.rows.map((r) => r.task.id)).toEqual(
      before[0]?.rows.map((r) => r.task.id),
    );
  });

  it("orders groups by the stored group order; unknown labels follow in default order", () => {
    const groups = groupRows(rows, [], ["zeta", "scratch"]);
    expect(groups.map((g) => g.label)).toEqual(["zeta", "scratch", "alpha"]);
    expect(groupRows(rows, [], ["scratch"]).map((g) => g.label)).toEqual([
      "scratch",
      "alpha",
      "zeta",
    ]);
  });
});

describe("matchesQuery", () => {
  const r = row(
    task({
      id: "x",
      title: "Fix Login Bug",
      branch: "feat/auth-flow",
      repositoryId: "github.com/acme/webapp",
      pr: { number: 482, state: "open" },
    }),
  );
  it.each([
    ["", true],
    ["  ", true],
    ["login", true],
    ["AUTH-FLOW", true],
    ["webapp", true],
    ["acme", true],
    ["482", true],
    ["#482", true],
    ["https://github.com/acme/webapp/pull/482", true],
    ["https://github.com/acme/webapp/pull/482/files", true],
    ["http://github.com/acme/webapp/pull/482", true],
    ["https://github.com/acme/webapp/pull/48", false],
    ["https://github.com/acme/other/pull/482", false],
    ["pull", false],
    ["#483", false],
    ["nope", false],
  ])("%j -> %s", (query, expected) => {
    expect(matchesQuery(r, query)).toBe(expected);
  });

  it("matches a link only to the task in that exact repository", () => {
    const other = row(
      task({
        id: "o",
        repositoryId: "github.com/notacme/webapp",
        pr: { number: 482, state: "open" },
      }),
    );
    expect(matchesQuery(other, "https://github.com/acme/webapp/pull/482")).toBe(
      false,
    );
  });
});

describe("stateChipLabel", () => {
  it("names the phase, or the task's stage once it has one", () => {
    const t = task({ id: "x" });
    expect(stateChipLabel(t, "backlog")).toBe("Backlog");
    expect(stateChipLabel(t, "in-progress")).toBe("In progress");
    expect(stateChipLabel(t, "done")).toBe("Done");
    expect(stateChipLabel(t, "waiting")).toBe("Waiting");
    expect(
      stateChipLabel({ ...t, phase: "waiting", stage: "in-review" }, "waiting"),
    ).toBe("In review");
    expect(
      stateChipLabel(
        { ...t, phase: "waiting", stage: "waiting-on-reply" },
        "waiting",
      ),
    ).toBe("Waiting on reply");
  });

  it("adds the deploy environment and prefers a type's own stage label", () => {
    const t = task({
      id: "x",
      phase: "waiting",
      stage: "deploying",
      environment: { id: "pp", label: "Preprod" },
    });
    expect(stateChipLabel(t, "waiting")).toBe("Deploying \u00b7 Preprod");
    const custom = task({ id: "y", type: "qa", phase: "waiting", stage: "qa" });
    expect(
      stateChipLabel(custom, "waiting", [
        {
          id: "qa",
          label: "QA",
          folder: "worktree",
          needs: "nothing",
          builtIn: false,
          stages: [{ id: "qa", label: "Quality check", phase: "waiting" }],
        },
      ]),
    ).toBe("Quality check");
  });
});

describe("pullRequestUrl", () => {
  it("prefers the gh-reported url, else derives one for github.com repos", () => {
    expect(pullRequestUrl(task({ id: "x" }))).toBeUndefined();
    expect(
      pullRequestUrl(
        task({
          id: "x",
          pr: {
            number: 3,
            state: "open",
            url: "https://github.com/a/b/pull/3",
          },
        }),
      ),
    ).toBe("https://github.com/a/b/pull/3");
    expect(
      pullRequestUrl(
        task({
          id: "x",
          repositoryId: "github.com/a/b",
          pr: { number: 9, state: "draft" },
        }),
      ),
    ).toBe("https://github.com/a/b/pull/9");
    expect(
      pullRequestUrl(
        task({
          id: "x",
          repositoryId: "gitlab.com/a/b",
          pr: { number: 9, state: "draft" },
        }),
      ),
    ).toBeUndefined();
  });
});

describe("relativeTime / activityTimestamp", () => {
  const now = Date.parse("2025-01-10T12:00:00.000Z");
  it.each([
    ["2025-01-10T11:59:30.000Z", "now"],
    ["2025-01-10T12:00:30.000Z", "now"],
    ["2025-01-10T11:57:00.000Z", "3m"],
    ["2025-01-10T10:00:00.000Z", "2h"],
    ["2025-01-07T12:00:00.000Z", "3d"],
    ["2024-12-27T12:00:00.000Z", "2w"],
    ["2024-10-10T12:00:00.000Z", "3mo"],
    ["2022-01-10T12:00:00.000Z", "3y"],
    ["garbage", ""],
  ])("%s -> %j", (iso, expected) => {
    expect(relativeTime(iso, now)).toBe(expected);
  });

  it("uses the heartbeat only while live", () => {
    const t = task({ id: "x", updatedAt: "2025-01-01T00:00:00.000Z" });
    const hb = "2025-01-10T11:59:58.000Z";
    expect(
      activityTimestamp(
        row(t, { live: true, runningTurn: false, heartbeatAt: hb }),
      ),
    ).toBe(hb);
    expect(
      activityTimestamp(
        row(t, { live: false, runningTurn: false, heartbeatAt: hb }),
      ),
    ).toBe(t.updatedAt);
    expect(activityTimestamp(row(t))).toBe(t.updatedAt);
  });
});

describe("clampSidebarWidth", () => {
  it("clamps into [220, 480] and falls back on garbage", () => {
    expect(clampSidebarWidth(100)).toBe(220);
    expect(clampSidebarWidth(900)).toBe(480);
    expect(clampSidebarWidth(300.4)).toBe(300);
    expect(clampSidebarWidth(Number.NaN)).toBe(SIDEBAR_DEFAULT_WIDTH);
  });
});

describe("partitionPinned", () => {
  const a = row(task({ id: "a", repositoryId: "github.com/org/repo" }));
  const b = row(task({ id: "b", repositoryId: "github.com/org/repo" }));
  const c = row(task({ id: "c" }));
  const groups = groupRows([a, b, c]);

  it("returns every group unchanged when nothing is pinned", () => {
    const { pinned, rest } = partitionPinned(groups, new Set());
    expect(pinned).toEqual([]);
    expect(rest).toBe(groups);
  });

  it("lifts pinned rows out of their group into the pinned section", () => {
    const pinnedIds = new Set(["b"]);
    const { pinned, rest } = partitionPinned(groups, pinnedIds);
    expect(pinned.map((r) => r.task.id)).toEqual(["b"]);
    const remainingIds = rest.flatMap((group) =>
      group.rows.map((r) => r.task.id),
    );
    expect(remainingIds).toEqual(["a", "c"]);
  });

  it("orders pinned rows by the global task order, not group/board order", () => {
    const { pinned } = partitionPinned(groups, new Set(["a", "c"]), ["c", "a"]);
    expect(pinned.map((r) => r.task.id)).toEqual(["c", "a"]);
  });

  it("drops a group entirely once every one of its rows is pinned", () => {
    const { rest } = partitionPinned(groups, new Set(["c"]));
    expect(rest.some((group) => group.label === "scratch")).toBe(false);
  });
});

describe("visibleTaskOrder", () => {
  it("lists pinned rows first, then each group in order", () => {
    const a = row(task({ id: "a", repositoryId: "github.com/org/repo" }));
    const b = row(task({ id: "b", repositoryId: "github.com/org/repo" }));
    const c = row(task({ id: "c" }));
    const groups = groupRows([a, b, c]);
    const { pinned, rest } = partitionPinned(groups, new Set(["c"]));
    expect(visibleTaskOrder(pinned, rest)).toEqual(["c", "a", "b"]);
  });

  it("returns an empty list for no rows", () => {
    expect(visibleTaskOrder([], [])).toEqual([]);
  });
});

describe("repo chip label (taskRepoLabel)", () => {
  it("is the short repository name, or scratch for repository-less tasks", () => {
    expect(taskRepoLabel({ repositoryId: "github.com/org/harbor" })).toBe(
      "harbor",
    );
    expect(taskRepoLabel({ repositoryId: "github.com/org/harbor/" })).toBe(
      "harbor",
    );
    expect(taskRepoLabel({})).toBe("scratch");
    expect(taskRepoLabel({ repositoryId: " " })).toBe("scratch");
  });

  it("is the same rule the sidebar groups by", () => {
    for (const repositoryId of ["github.com/o/alpha", undefined]) {
      const t = task({ id: "t", ...(repositoryId ? { repositoryId } : {}) });
      expect(taskRepoLabel(t)).toBe(repoLabel(t));
    }
  });
});

describe("nestChildrenUnderParents", () => {
  const parent = task({ id: "p", repositoryId: "github.com/o/alpha" });
  const alphaOther = task({ id: "a2", repositoryId: "github.com/o/alpha" });
  const betaChild = task({
    id: "kid",
    parentTaskId: "p",
    repositoryId: "github.com/o/beta",
  });
  const betaOther = task({ id: "b2", repositoryId: "github.com/o/beta" });

  it("hosts an open cross-repo child in its open parent's group, re-sorted by the task order", () => {
    const groups = groupRows(
      [row(parent), row(alphaOther), row(betaChild), row(betaOther)],
      ["p", "kid", "a2", "b2"],
    );
    const nested = nestChildrenUnderParents(groups, ["p", "kid", "a2", "b2"]);
    expect(nested.map((g) => [g.label, g.rows.map((r) => r.task.id)])).toEqual([
      ["alpha", ["p", "kid", "a2"]],
      ["beta", ["b2"]],
    ]);
    // The header count is the rows shown under it.
    expect(nested.map((g) => g.rows.length)).toEqual([3, 1]);
  });

  it("drops a group whose only row moved, and leaves a child of an unopened parent alone", () => {
    expect(
      nestChildrenUnderParents(groupRows([row(parent), row(betaChild)])).map(
        (g) => [g.label, g.rows.length],
      ),
    ).toEqual([["alpha", 2]]);
    expect(
      nestChildrenUnderParents(groupRows([row(betaChild)])).map((g) => g.label),
    ).toEqual(["beta"]);
  });

  it("never hosts under a pinned parent (pinned rows are partitioned out first)", () => {
    const { rest } = partitionPinned(
      groupRows([row(parent), row(betaChild)]),
      new Set(["p"]),
    );
    expect(
      nestChildrenUnderParents(rest).map((g) => [
        g.label,
        g.rows.map((r) => r.task.id),
      ]),
    ).toEqual([["beta", ["kid"]]]);
  });
});

describe("imported tasks before their first open (docs/import.md UI)", () => {
  const imported = (id: string, extra: Partial<Task> = {}) =>
    task({
      id,
      imported: { batchId: "b1", at: T0, sources: ["claude-code"] },
      ...extra,
    });
  const columns: BoardColumn[] = [
    {
      state: "working",
      title: "Working",
      groups: [
        {
          id: "g",
          tasks: [
            imported("fresh"),
            imported("opened"),
            imported("touched", {
              imported: {
                batchId: "b1",
                at: T0,
                sources: ["pi"],
                touchedAt: T0,
              },
            }),
            imported("dismissed"),
            imported("archived", { archivedAt: T0 }),
            task({ id: "plain" }),
          ],
        },
      ],
    },
  ];

  it("lists untouched, unopened, unarchived, undismissed imported tasks as not-started rows after the open ones", () => {
    const opened = new Set(["opened", "plain"]);
    const ids = importedNotStartedIds(columns, opened, new Set(["dismissed"]));
    expect([...ids]).toEqual(["fresh"]);
    const rows = sidebarRows(columns, {}, opened, ids);
    expect(rows.map((r) => [r.task.id, r.notStarted ?? false])).toEqual([
      ["opened", false],
      ["plain", false],
      ["fresh", true],
    ]);
    // a Done imported task (a rule landed its merged PR) is not waiting to start
    const withDone: BoardColumn[] = [
      ...columns,
      {
        state: "done",
        title: "Done",
        groups: [{ id: "d", tasks: [imported("landed", { state: "done" })] }],
      },
    ];
    expect([...importedNotStartedIds(withDone, opened, new Set())]).toEqual([
      "fresh",
      "dismissed",
    ]);
    // the stored dismissed set keeps only ids that could still show
    expect([
      ...nextDismissedImported(
        new Set(["opened", "landed", "gone", "dismissed"]),
        "fresh",
        withDone,
        opened,
      ),
    ]).toEqual(["dismissed", "fresh"]);
    // once opened it is an ordinary row (never listed twice)
    const later = sidebarRows(columns, {}, new Set(["fresh"]), ids);
    expect(later.map((r) => [r.task.id, r.notStarted ?? false])).toEqual([
      ["fresh", false],
    ]);
  });
});
