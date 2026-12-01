import { describe, expect, it } from "vitest";
import {
  BOARD_COLLAPSED_COLUMNS_KEY,
  BOARD_COLLAPSED_GROUPS_KEY,
  BOARD_VIEW_KEY,
  migrateBoardColumnId,
  migrateBoardGroupKey,
  readBoardCollapsedColumns,
  readBoardCollapsedGroups,
  readBoardView,
  readCollapsedGroups,
  readCollapsedLineageParents,
  readDetachedChildIds,
  readGroupOrder,
  readPinnedTaskIds,
  readTaskOrder,
  SIDEBAR_COLLAPSED_GROUPS_KEY,
  SIDEBAR_DETACHED_CHILDREN_KEY,
  SIDEBAR_GROUP_ORDER_KEY,
  SIDEBAR_TASK_ORDER_KEY,
  type StorageLike,
  storeBoardCollapsedColumns,
  storeBoardCollapsedGroups,
  storeBoardView,
  storeCollapsedGroups,
  storeCollapsedLineageParents,
  storeDetachedChildIds,
  storeGroupOrder,
  storePinnedTaskIds,
  storeTaskOrder,
  togglePinned,
} from "../src/renderer/src/lib/sidebar-persistence";

function fakeStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

describe("collapsed groups persistence", () => {
  it("round-trips an empty store as an empty set", () => {
    const storage = fakeStorage();
    expect(readCollapsedGroups(storage)).toEqual(new Set());
  });

  it("round-trips a stored set", () => {
    const storage = fakeStorage();
    storeCollapsedGroups(storage, new Set(["repo-a", "repo-b"]));
    expect(readCollapsedGroups(storage)).toEqual(new Set(["repo-a", "repo-b"]));
  });

  it("tolerates corrupt JSON", () => {
    const storage = fakeStorage();
    storage.setItem("harbormaster.sidebar.collapsedGroups", "{not json");
    expect(readCollapsedGroups(storage)).toEqual(new Set());
  });

  it("tolerates a non-array JSON value", () => {
    const storage = fakeStorage();
    storage.setItem("harbormaster.sidebar.collapsedGroups", '{"a":1}');
    expect(readCollapsedGroups(storage)).toEqual(new Set());
  });
});

describe("pinned task id persistence", () => {
  it("round-trips a stored set", () => {
    const storage = fakeStorage();
    storePinnedTaskIds(storage, new Set(["t1", "t2"]));
    expect(readPinnedTaskIds(storage)).toEqual(new Set(["t1", "t2"]));
  });

  it("reads back empty when never written", () => {
    expect(readPinnedTaskIds(fakeStorage())).toEqual(new Set());
  });
});

describe("togglePinned", () => {
  it("adds an unpinned id", () => {
    expect(togglePinned(new Set(), "t1")).toEqual(new Set(["t1"]));
  });

  it("removes a pinned id", () => {
    expect(togglePinned(new Set(["t1"]), "t1")).toEqual(new Set());
  });

  it("never mutates the input set", () => {
    const current = new Set(["t1"]);
    togglePinned(current, "t2");
    expect(current).toEqual(new Set(["t1"]));
  });
});

describe("board collapsed groups persistence", () => {
  it("round-trips a stored set under its own key, independent of the rail's", () => {
    const storage = fakeStorage();
    storeCollapsedGroups(storage, new Set(["rail-group"]));
    storeBoardCollapsedGroups(
      storage,
      new Set(["backlog:scratch", "waiting:in-review::scratch"]),
    );
    expect(readBoardCollapsedGroups(storage)).toEqual(
      new Set(["backlog:scratch", "waiting:in-review::scratch"]),
    );
    expect(readCollapsedGroups(storage)).toEqual(new Set(["rail-group"]));
    expect(BOARD_COLLAPSED_GROUPS_KEY).not.toBe(SIDEBAR_COLLAPSED_GROUPS_KEY);
  });

  it("reads back empty when never written or corrupt", () => {
    const storage = fakeStorage();
    expect(readBoardCollapsedGroups(storage)).toEqual(new Set());
    storage.setItem(BOARD_COLLAPSED_GROUPS_KEY, "{nope");
    expect(readBoardCollapsedGroups(storage)).toEqual(new Set());
  });
});

describe("board collapsed columns (rail) persistence", () => {
  it("round-trips a stored set under its own key, independent of group collapse", () => {
    const storage = fakeStorage();
    storeBoardCollapsedGroups(storage, new Set(["backlog:scratch"]));
    storeBoardCollapsedColumns(storage, new Set(["backlog"]));
    expect(readBoardCollapsedColumns(storage)).toEqual(new Set(["backlog"]));
    expect(readBoardCollapsedGroups(storage)).toEqual(
      new Set(["backlog:scratch"]),
    );
    expect(BOARD_COLLAPSED_COLUMNS_KEY).not.toBe(BOARD_COLLAPSED_GROUPS_KEY);
  });

  it("reads back empty when never written or corrupt", () => {
    const storage = fakeStorage();
    expect(readBoardCollapsedColumns(storage)).toEqual(new Set());
    storage.setItem(BOARD_COLLAPSED_COLUMNS_KEY, "{nope");
    expect(readBoardCollapsedColumns(storage)).toEqual(new Set());
  });
});

describe("lineage collapsed-parents persistence", () => {
  it("round-trips a stored set, shared between board and sidebar", () => {
    const storage = fakeStorage();
    storeCollapsedLineageParents(storage, new Set(["parent-1", "parent-2"]));
    expect(readCollapsedLineageParents(storage)).toEqual(
      new Set(["parent-1", "parent-2"]),
    );
  });

  it("reads back empty when never written or corrupt", () => {
    const storage = fakeStorage();
    expect(readCollapsedLineageParents(storage)).toEqual(new Set());
    storage.setItem("harbormaster.lineage.collapsedParents", "{nope");
    expect(readCollapsedLineageParents(storage)).toEqual(new Set());
  });
});

describe("sidebar order persistence", () => {
  it("uses the documented keys", () => {
    expect(SIDEBAR_TASK_ORDER_KEY).toBe("harbormaster.sidebar.taskOrder");
    expect(SIDEBAR_GROUP_ORDER_KEY).toBe("harbormaster.sidebar.groupOrder");
    expect(SIDEBAR_DETACHED_CHILDREN_KEY).toBe(
      "harbormaster.sidebar.detachedChildIds",
    );
  });

  it("round-trips task order, preserving order and dropping duplicates", () => {
    const storage = fakeStorage();
    expect(readTaskOrder(storage)).toEqual([]);
    storeTaskOrder(storage, ["c", "a", "b"]);
    expect(readTaskOrder(storage)).toEqual(["c", "a", "b"]);
    storage.setItem(SIDEBAR_TASK_ORDER_KEY, '["a","b","a",3]');
    expect(readTaskOrder(storage)).toEqual(["a", "b"]);
  });

  it("round-trips group order and detached ids; garbage reads as empty", () => {
    const storage = fakeStorage();
    storeGroupOrder(storage, ["zeta", "alpha"]);
    expect(readGroupOrder(storage)).toEqual(["zeta", "alpha"]);
    storeDetachedChildIds(storage, new Set(["x", "y"]));
    expect(readDetachedChildIds(storage)).toEqual(new Set(["x", "y"]));
    storage.setItem(SIDEBAR_GROUP_ORDER_KEY, "not json");
    expect(readGroupOrder(storage)).toEqual([]);
  });
});

describe("board localStorage migrations (docs/language.md)", () => {
  it("maps the old column ids on read: working → in-progress, awaiting → waiting", () => {
    const storage = fakeStorage();
    storage.setItem(
      BOARD_COLLAPSED_COLUMNS_KEY,
      JSON.stringify(["backlog", "working", "awaiting", "done", "approved"]),
    );
    expect(readBoardCollapsedColumns(storage)).toEqual(
      new Set(["backlog", "in-progress", "waiting", "done", "approved"]),
    );
  });

  it("keeps already-migrated column ids and collapses duplicates", () => {
    const storage = fakeStorage();
    storage.setItem(
      BOARD_COLLAPSED_COLUMNS_KEY,
      JSON.stringify(["working", "in-progress"]),
    );
    expect(readBoardCollapsedColumns(storage)).toEqual(
      new Set(["in-progress"]),
    );
  });

  it("is idempotent: writing the migrated set back reads the same", () => {
    const storage = fakeStorage();
    storage.setItem(
      BOARD_COLLAPSED_COLUMNS_KEY,
      JSON.stringify(["working", "awaiting"]),
    );
    storeBoardCollapsedColumns(storage, readBoardCollapsedColumns(storage));
    expect(readBoardCollapsedColumns(storage)).toEqual(
      new Set(["in-progress", "waiting"]),
    );
    expect(storage.getItem(BOARD_COLLAPSED_COLUMNS_KEY)).toBe(
      JSON.stringify(["in-progress", "waiting"]),
    );
  });

  it("remaps group keys' column part and drops the old awaiting kind groups", () => {
    expect(migrateBoardColumnId("working")).toBe("in-progress");
    expect(migrateBoardGroupKey("working:github.com/o/r")).toBe(
      "in-progress:github.com/o/r",
    );
    expect(migrateBoardGroupKey("backlog:scratch")).toBe("backlog:scratch");
    expect(migrateBoardGroupKey("awaiting:Review::scratch")).toBeUndefined();
    const storage = fakeStorage();
    storage.setItem(
      BOARD_COLLAPSED_GROUPS_KEY,
      JSON.stringify([
        "working:scratch",
        "awaiting:Review::scratch",
        "done:scratch",
      ]),
    );
    expect(readBoardCollapsedGroups(storage)).toEqual(
      new Set(["in-progress:scratch", "done:scratch"]),
    );
  });
});

describe("board view persistence", () => {
  it("defaults to All tasks when never written, malformed, or naming no type", () => {
    const storage = fakeStorage();
    expect(readBoardView(storage)).toEqual({ kind: "all" });
    storage.setItem(BOARD_VIEW_KEY, "{nope");
    expect(readBoardView(storage)).toEqual({ kind: "all" });
    storage.setItem(BOARD_VIEW_KEY, JSON.stringify({ kind: "type" }));
    expect(readBoardView(storage)).toEqual({ kind: "all" });
    storage.setItem(BOARD_VIEW_KEY, JSON.stringify({ kind: "other" }));
    expect(readBoardView(storage)).toEqual({ kind: "all" });
  });

  it("round-trips a type's view under harbormaster.board.view", () => {
    const storage = fakeStorage();
    storeBoardView(storage, { kind: "type", typeId: "review" });
    expect(BOARD_VIEW_KEY).toBe("harbormaster.board.view");
    expect(readBoardView(storage)).toEqual({ kind: "type", typeId: "review" });
    storeBoardView(storage, { kind: "all" });
    expect(readBoardView(storage)).toEqual({ kind: "all" });
  });
});
