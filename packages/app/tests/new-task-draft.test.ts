import { describe, expect, it } from "vitest";
import {
  alternateAction,
  defaultAction,
  deriveTitle,
  draftLabel,
  effectiveBaseRef,
  effectivePrRole,
  effectiveTitle,
  emptyDraft,
  emptyPrefs,
  folderWhere,
  isDraftEmpty,
  NEW_TASK_DRAFT_KEY,
  NEW_TASK_PREFS_KEY,
  parseDraft,
  parseWhere,
  planSubmit,
  readDraft,
  readPrefs,
  rememberDraft,
  repoWhere,
  reviewSuggestion,
  serializeDraft,
  storeDraft,
  storePrefs,
  submitBlocker,
  submitTitle,
  submitTitleSource,
  typeFolder,
  usesPullRequest,
  WHERE_CLONE,
  WHERE_NONE,
} from "../src/renderer/src/lib/new-task-draft";
import { prependToOrder } from "../src/renderer/src/lib/sidebar-order";

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  };
}

describe("deriveTitle", () => {
  it("uses the first non-empty line", () => {
    expect(deriveTitle("\n  \n  Fix the login bug  \nmore")).toBe(
      "Fix the login bug",
    );
  });
  it("returns empty for blank prompts", () => {
    expect(deriveTitle("  \n ")).toBe("");
  });
  it("truncates long lines at a word boundary with an ellipsis", () => {
    const out = deriveTitle(
      "Refactor the authentication middleware so that sessions expire correctly after logout",
    );
    expect(out.endsWith("\u2026")).toBe(true);
    expect(out.length).toBeLessThanOrEqual(61);
    expect(out).toBe(
      "Refactor the authentication middleware so that sessions\u2026",
    );
  });
});

describe("effectiveTitle / draftLabel", () => {
  it("prefers the typed title", () => {
    expect(effectiveTitle({ title: " Mine ", prompt: "x" })).toBe("Mine");
  });
  it("falls back to the derived title then 'New task'", () => {
    expect(draftLabel({ title: "", prompt: "do it\nnow" })).toBe("do it");
    expect(draftLabel({ title: "", prompt: "" })).toBe("New task");
  });
});

describe("isDraftEmpty", () => {
  it("ignores the origin and the prefilled Where / agent defaults", () => {
    const prefs = {
      ...emptyPrefs(),
      where: repoWhere("github.com/a/b"),
      model: "anthropic/opus",
    };
    expect(isDraftEmpty(emptyDraft({ id: "t1" }, prefs))).toBe(true);
  });
  it("is non-empty with typed text, a parent, or a clone URL", () => {
    expect(isDraftEmpty({ ...emptyDraft(), prompt: "x" })).toBe(false);
    expect(isDraftEmpty({ ...emptyDraft(), parentTaskId: "p" })).toBe(false);
    expect(isDraftEmpty({ ...emptyDraft(), cloneUrl: "https://x" })).toBe(
      false,
    );
  });
});

describe("emptyDraft defaults", () => {
  const prefs = {
    ...emptyPrefs(),
    where: repoWhere("github.com/last/used"),
    harness: "pi",
    model: "anthropic/opus",
    thinking: "high" as const,
  };
  it("defaults Where to the origin task's repository, never pre-filling the parent", () => {
    const draft = emptyDraft(
      { id: "t1", repositoryId: "github.com/focused/repo" },
      prefs,
    );
    expect(draft.where).toBe(repoWhere("github.com/focused/repo"));
    expect(draft.parentTaskId).toBeNull();
    expect(draft.originTaskId).toBe("t1");
    expect(draft).toMatchObject({ model: "anthropic/opus", thinking: "high" });
  });
  it("uses the origin's folder, else the last used Where", () => {
    expect(emptyDraft({ id: "t", folderPath: "/notes" }, prefs).where).toBe(
      folderWhere("/notes"),
    );
    expect(emptyDraft({ id: "t" }, prefs).where).toBe(prefs.where);
    expect(emptyDraft(null, prefs).where).toBe(prefs.where);
  });
});

describe("rememberDraft", () => {
  it("always opens a new draft on the default type, even right after a chat", () => {
    const prefs = rememberDraft(emptyPrefs(), {
      ...emptyDraft(),
      type: "chat",
      where: repoWhere("a"),
    });
    expect(prefs.type).toBe("chat");
    expect(emptyDraft(null, prefs).type).toBe("development");
    expect(emptyDraft({ id: "t", repositoryId: "a" }, prefs).type).toBe(
      "development",
    );
  });

  it("opens on the type it is given (launch.defaultType, or the one picked in + New task ▾)", () => {
    expect(emptyDraft(null, emptyPrefs(), "review").type).toBe("review");
    expect(emptyDraft(null, emptyPrefs(), "chat").type).toBe("chat");
  });

  it("keeps the agent choice and Where, with deduplicated capped recents", () => {
    let prefs = emptyPrefs();
    for (const id of ["a", "b", "c", "d", "e", "f", "b"]) {
      prefs = rememberDraft(prefs, {
        ...emptyDraft(),
        where: repoWhere(id),
        model: "m",
      });
    }
    expect(prefs.where).toBe(repoWhere("b"));
    expect(prefs.model).toBe("m");
    expect(prefs.recents).toEqual(
      ["b", "f", "e", "d", "c"].map((id) => repoWhere(id)),
    );
  });
  it("never remembers a clone or 'no folder' as a recent", () => {
    const before = {
      ...emptyPrefs(),
      where: repoWhere("a"),
      recents: [repoWhere("a")],
    };
    const afterClone = rememberDraft(before, {
      ...emptyDraft(),
      where: WHERE_CLONE,
    });
    expect(afterClone.where).toBe(repoWhere("a"));
    expect(afterClone.recents).toEqual([repoWhere("a")]);
    const afterNone = rememberDraft(before, {
      ...emptyDraft(),
      where: WHERE_NONE,
    });
    expect(afterNone.where).toBe(WHERE_NONE);
    expect(afterNone.recents).toEqual([repoWhere("a")]);
  });
});

describe("submit actions", () => {
  const ready = { ...emptyDraft(), prompt: "do it", where: repoWhere("r") };
  it("defaults to Start, or Run in background once a parent is set", () => {
    expect(defaultAction(ready)).toBe("start");
    expect(alternateAction(ready)).toBe("background");
    expect(defaultAction({ ...ready, parentTaskId: "p" })).toBe("background");
    expect(alternateAction({ ...ready, parentTaskId: "p" })).toBe("start");
  });
  it("blocks until there is a title, a Where, a clone URL when cloning, and a prompt for background", () => {
    expect(submitBlocker({ ...ready, prompt: "" }, "start")).toMatch(/title/);
    expect(submitBlocker({ ...ready, where: "" }, "start")).toMatch(/where/);
    expect(
      submitBlocker({ ...ready, where: WHERE_CLONE, cloneUrl: " " }, "start"),
    ).toMatch(/clone URL/);
    expect(
      submitBlocker({ ...ready, title: "T", prompt: "" }, "background"),
    ).toMatch(/prompt/);
    expect(
      submitBlocker({ ...ready, title: "T", prompt: "" }, "park"),
    ).toBeNull();
    expect(submitBlocker(ready, "background")).toBeNull();
  });
});

describe("planSubmit", () => {
  const parent = {
    id: "parent-1",
    repositoryId: "github.com/a/repo",
    branch: "me/parent-branch",
  };
  const ready = {
    ...emptyDraft(),
    title: "Child",
    prompt: "look at /tmp/clipboard-1.png",
    where: repoWhere("github.com/a/repo"),
    model: "anthropic/opus",
    thinking: "high" as const,
    attachments: ["/tmp/clipboard-1.png", "/tmp/removed.png"],
  };

  it("Start / Park create the task, carrying agent fields and only referenced attachments", () => {
    expect(planSubmit(ready, "start", null)).toEqual({
      command: "createTask",
      input: {
        type: "development",
        title: "Child",
        initialPrompt: "look at /tmp/clipboard-1.png",
        repositoryId: "github.com/a/repo",
        start: true,
        model: "anthropic/opus",
        thinking: "high",
        attachments: ["/tmp/clipboard-1.png"],
      },
    });
    const park = planSubmit({ ...ready, attachments: [] }, "park", null);
    expect(park.command).toBe("createTask");
    expect(park.input).not.toHaveProperty("start");
  });

  it("a default Development draft on a folder or no folder leaves the type to core (it derives Chat there); other types are sent as picked", () => {
    for (const where of [folderWhere("/notes"), WHERE_NONE]) {
      for (const action of ["start", "park", "background"] as const) {
        expect(
          planSubmit({ ...ready, where }, action, null).input,
        ).not.toHaveProperty("type");
      }
    }
    expect(
      planSubmit({ ...ready, where: WHERE_NONE, type: "chat" }, "start", null)
        .input,
    ).toMatchObject({ type: "chat" });
    expect(
      planSubmit(
        { ...ready, where: folderWhere("/n"), type: "spike" },
        "park",
        null,
      ).input,
    ).toMatchObject({ type: "spike" });
  });

  it("marks a title taken from the prompt, so the agent's own title may replace it", () => {
    const untitled = { ...ready, title: "  " };
    for (const action of ["start", "park", "background"] as const) {
      expect(planSubmit(untitled, action, null).input).toMatchObject({
        title: "look at /tmp/clipboard-1.png",
        titleSource: "prompt",
      });
      expect(planSubmit(ready, action, null).input).not.toHaveProperty(
        "titleSource",
      );
    }
  });

  it("only a background run carries the permission switch, and only when set", () => {
    const launched = planSubmit(
      { ...ready, harness: "claude-code", bypassPermissions: false },
      "background",
      null,
    );
    expect(launched.input).toMatchObject({
      harness: "claude-code",
      bypassPermissions: false,
    });
    expect(
      planSubmit({ ...ready, bypassPermissions: true }, "start", null).input,
    ).not.toHaveProperty("bypassPermissions");
    expect(planSubmit(ready, "background", null).input).not.toHaveProperty(
      "bypassPermissions",
    );
  });

  it("a child in its parent's repository stacks on the parent's branch by default", () => {
    const created = planSubmit(ready, "start", parent);
    expect(created.input).toMatchObject({
      parentTaskId: "parent-1",
      baseRef: "me/parent-branch",
    });
    const launched = planSubmit(ready, "background", parent);
    expect(launched).toMatchObject({
      command: "launchTask",
      input: {
        relation: "child",
        fromTaskId: "parent-1",
        repository: { repositoryId: "github.com/a/repo" },
        baseBranch: "parent",
      },
    });
    expect(launched.input).not.toHaveProperty("baseRef");
  });

  it("an explicit base ref wins; another repository never stacks", () => {
    expect(
      planSubmit({ ...ready, baseRef: "release" }, "background", parent).input,
    ).toMatchObject({ baseRef: "release" });
    const elsewhere = planSubmit(
      { ...ready, where: repoWhere("github.com/a/other") },
      "start",
      parent,
    );
    expect(elsewhere.input).not.toHaveProperty("baseRef");
  });

  it("chat never creates a worktree: a repository runs in place, with no base ref even under a parent", () => {
    const chat = { ...ready, type: "chat" };
    const created = planSubmit(chat, "start", parent);
    expect(created.input).toMatchObject({
      repositoryId: "github.com/a/repo",
      inPlace: true,
      parentTaskId: "parent-1",
    });
    expect(created.input).not.toHaveProperty("baseRef");
    const launched = planSubmit(chat, "background", parent);
    expect(launched.input).toMatchObject({
      repository: { repositoryId: "github.com/a/repo" },
      inPlace: true,
    });
    expect(launched.input).not.toHaveProperty("baseBranch");
    expect(created.input).toMatchObject({ type: "chat" });
    expect(launched.input).toMatchObject({ type: "chat" });
    // No folder: nothing to run in place.
    expect(
      planSubmit({ ...chat, where: WHERE_NONE }, "start", null).input,
    ).not.toHaveProperty("inPlace");
  });

  it("background without a parent is a standalone launch; folders, clones and chat map to their repository variants", () => {
    expect(
      planSubmit({ ...ready, where: folderWhere("/notes") }, "background", null)
        .input,
    ).toMatchObject({
      relation: "standalone",
      repository: { folderPath: "/notes" },
    });
    expect(
      planSubmit(
        { ...ready, where: WHERE_CLONE, cloneUrl: " https://x/y.git " },
        "background",
        null,
      ).input,
    ).toMatchObject({ repository: { cloneUrl: "https://x/y.git" } });
    expect(
      planSubmit({ ...ready, where: WHERE_NONE }, "background", null).input,
    ).toMatchObject({ repository: { none: true } });
    expect(
      planSubmit({ ...ready, where: folderWhere("/notes") }, "start", null)
        .input,
    ).toMatchObject({ folderPath: "/notes" });
  });
});

describe("parseWhere", () => {
  it("round-trips tokens and treats junk as unset", () => {
    expect(parseWhere(repoWhere("github.com/a/b"))).toEqual({
      kind: "repository",
      repositoryId: "github.com/a/b",
    });
    expect(parseWhere(folderWhere("/x"))).toEqual({
      kind: "folder",
      path: "/x",
    });
    expect(parseWhere(WHERE_NONE)).toEqual({ kind: "none" });
    expect(parseWhere("repo:")).toEqual({ kind: "unset" });
    expect(parseWhere("weird")).toEqual({ kind: "unset" });
  });
});

describe("draft persistence", () => {
  it("round-trips", () => {
    const draft = {
      ...emptyDraft({ id: "t1" }),
      title: "A",
      prompt: "B",
      type: "chat",
      where: WHERE_NONE,
      parentTaskId: "p",
      thinking: "low" as const,
      baseRef: "dev",
      attachments: ["/tmp/a.png"],
    };
    expect(parseDraft(serializeDraft(draft))).toEqual(draft);
  });
  it("tolerates garbage", () => {
    expect(parseDraft(null)).toBeNull();
    expect(parseDraft("{nope")).toBeNull();
    expect(parseDraft("[1]")).toBeNull();
    expect(parseDraft('{"thinking":"weird","title":3}')).toEqual(emptyDraft());
  });
  it("migrates a draft saved with the pre-rename mode: mode → type, task → development", () => {
    expect(parseDraft('{"mode":"task","prompt":"p"}')?.type).toBe(
      "development",
    );
    expect(parseDraft('{"mode":"review"}')?.type).toBe("review");
    expect(parseDraft('{"mode":"chat"}')?.type).toBe("chat");
    // `type` wins when both are there; neither = the default.
    expect(parseDraft('{"mode":"chat","type":"review"}')?.type).toBe("review");
    expect(parseDraft("{}")?.type).toBe("development");
    // Written back as `type`, with no `mode` left.
    const stored = JSON.parse(
      serializeDraft(parseDraft('{"mode":"task","prompt":"p"}') as never),
    );
    expect(stored.type).toBe("development");
    expect(stored).not.toHaveProperty("mode");
  });
  it("keeps a user type's id (it may not be loaded yet)", () => {
    expect(parseDraft('{"type":"research"}')?.type).toBe("research");
  });
  it("maps a draft saved by the old Task / Chat composer onto Where", () => {
    expect(
      parseDraft('{"mode":"task","repositoryId":"github.com/a/b"}')?.where,
    ).toBe(repoWhere("github.com/a/b"));
    expect(parseDraft('{"mode":"chat","repositoryId":"x"}')?.where).toBe(
      WHERE_NONE,
    );
  });
  it("stores and forgets", () => {
    const storage = memoryStorage();
    storeDraft(storage, { ...emptyDraft(), prompt: "p" });
    expect(readDraft(storage)?.prompt).toBe("p");
    storeDraft(storage, null);
    expect(storage.map.has(NEW_TASK_DRAFT_KEY)).toBe(false);
    expect(readDraft(storage)).toBeNull();
  });
  it("prefs round-trip and tolerate garbage", () => {
    const storage = memoryStorage();
    expect(readPrefs(storage)).toEqual(emptyPrefs());
    const prefs = { ...emptyPrefs(), model: "m", recents: [repoWhere("a")] };
    storePrefs(storage, prefs);
    expect(readPrefs(storage)).toEqual(prefs);
    storage.setItem(NEW_TASK_PREFS_KEY, "{bad");
    expect(readPrefs(storage)).toEqual(emptyPrefs());
  });
  it("migrates prefs saved with the pre-rename mode: mode → type, task → development", () => {
    const storage = memoryStorage();
    storage.setItem(
      NEW_TASK_PREFS_KEY,
      JSON.stringify({ mode: "task", where: "repo:a", model: "m" }),
    );
    expect(readPrefs(storage)).toMatchObject({
      type: "development",
      where: "repo:a",
      model: "m",
    });
    storage.setItem(NEW_TASK_PREFS_KEY, JSON.stringify({ mode: "chat" }));
    expect(readPrefs(storage).type).toBe("chat");
    // Written back as `type`.
    storePrefs(storage, readPrefs(storage));
    const stored = JSON.parse(storage.map.get(NEW_TASK_PREFS_KEY) ?? "{}");
    expect(stored.type).toBe("chat");
    expect(stored).not.toHaveProperty("mode");
  });
});

describe("user types follow their folder setup", () => {
  const types = [
    { id: "research", folder: "in-place" as const },
    { id: "spike", folder: "worktree" as const },
    { id: "audit", folder: "pr-checkout" as const },
  ];
  const ready = {
    ...emptyDraft(),
    title: "T",
    where: repoWhere("github.com/a/repo"),
  };

  it("typeFolder: the loaded definition, else the built-in table, else a worktree", () => {
    expect(typeFolder("research", types)).toBe("in-place");
    expect(typeFolder("review")).toBe("pr-checkout");
    expect(typeFolder("chat")).toBe("in-place");
    expect(typeFolder("development")).toBe("worktree");
    expect(typeFolder("not-loaded")).toBe("worktree");
    // The loaded definition wins over the built-in id (a user may edit them).
    expect(typeFolder("chat", [{ id: "chat", folder: "worktree" }])).toBe(
      "worktree",
    );
  });

  it("an in-place user type runs in place with no base ref, like Chat", () => {
    const plan = planSubmit(
      { ...ready, type: "research" },
      "start",
      null,
      null,
      types,
    );
    expect(plan.input).toMatchObject({ type: "research", inPlace: true });
    expect(
      effectiveBaseRef(
        { ...ready, type: "research", baseRef: "x" },
        null,
        types,
      ),
    ).toBeUndefined();
  });

  it("a pr-checkout user type needs a PR like Review; a worktree user type only once one is attached", () => {
    expect(usesPullRequest({ type: "audit", prUrl: "" }, types)).toBe(true);
    expect(usesPullRequest({ type: "spike", prUrl: "" }, types)).toBe(false);
    expect(
      usesPullRequest({ type: "spike", prUrl: "https://x/pull/1" }, types),
    ).toBe(true);
    expect(usesPullRequest({ type: "research", prUrl: "x" }, types)).toBe(
      false,
    );
    expect(
      submitBlocker({ ...ready, type: "audit" }, "start", null, types),
    ).toBe("Paste a pull request URL");
  });

  it("without the loaded definitions an unknown type is a worktree type", () => {
    const plan = planSubmit({ ...ready, type: "research" }, "start", null);
    expect(plan.input).toMatchObject({ type: "research" });
    expect(plan.input).not.toHaveProperty("inPlace");
  });
});

describe("prependToOrder", () => {
  it("moves or inserts at the front", () => {
    expect(prependToOrder(["a", "b"], "c")).toEqual(["c", "a", "b"]);
    expect(prependToOrder(["a", "b"], "b")).toEqual(["b", "a"]);
    const same = ["a"];
    expect(prependToOrder(same, "a")).toBe(same);
  });
});

describe("PR URL + role (Review type, Attach a PR)", () => {
  const pr = {
    repositoryId: "github.com/acme/api",
    number: 12,
    url: "https://github.com/acme/api/pull/12",
    state: "OPEN" as const,
    title: "Speed up the API",
    author: "octo",
    headRefName: "octo/speed",
    baseRefName: "main",
    viewerIsAuthor: false,
  };
  const resolved = { status: "resolved" as const, pr };
  const draft = {
    ...emptyDraft(),
    type: "review",
    title: "Review the API change",
    prUrl: "https://github.com/acme/api/pull/12",
  };

  it("a Review draft needs a resolved PR and Start or Park; no Where, and the PR title stands in for an empty title", () => {
    expect(usesPullRequest(draft)).toBe(true);
    expect(submitBlocker({ ...draft, prUrl: " " }, "start", null)).toBe(
      "Paste a pull request URL",
    );
    expect(submitBlocker(draft, "start", { status: "resolving" })).toBe(
      "Checking the pull request",
    );
    expect(
      submitBlocker(draft, "start", { status: "error", message: "nope" }),
    ).toBe("Fix the pull request URL");
    // The PR brings its own repository: no Where needed.
    expect(submitBlocker(draft, "start", resolved)).toBeNull();
    expect(submitBlocker(draft, "park", resolved)).toBeNull();
    expect(submitBlocker(draft, "background", resolved)).toMatch(
      /starts or parks/,
    );
    const untitled = { ...draft, title: "" };
    expect(submitBlocker(untitled, "start", resolved)).toBeNull();
    expect(submitTitle(untitled, pr)).toBe("Review: Speed up the API");
    expect(submitTitle({ ...untitled, prRole: "author" }, pr)).toBe(
      "Speed up the API",
    );
    // In a Review draft the prompt is the review's focus, not its name.
    expect(submitTitle({ ...untitled, prompt: "Check the cache" }, pr)).toBe(
      "Review: Speed up the API",
    );
    expect(
      submitTitle(
        { ...untitled, type: "development", prompt: "Check the cache" },
        pr,
      ),
    ).toBe("Check the cache");
  });

  it("a Development draft binds a PR only once one is attached (always as author); Chat ignores it", () => {
    const task = { ...draft, type: "development" };
    expect(usesPullRequest({ ...task, prUrl: "" })).toBe(false);
    expect(usesPullRequest(task)).toBe(true);
    expect(effectivePrRole({ ...task, prRole: "reviewer" }, pr)).toBe("author");
    const chat = { ...draft, type: "chat", where: WHERE_NONE };
    expect(usesPullRequest(chat)).toBe(false);
    expect(submitBlocker(chat, "start", null)).toBeNull();
  });

  it("a Development draft whose prompt names a PR in a local repository suggests Review on it", () => {
    const repos = new Set(["github.com/arnac-io/arnac"]);
    const dev = { type: "development", prUrl: "" };
    expect(
      reviewSuggestion(
        {
          ...dev,
          prompt:
            "review Dans pr (https://github.com/arnac-io/arnac/pull/28046).",
        },
        repos,
      ),
    ).toEqual({
      type: "review",
      url: "https://github.com/arnac-io/arnac/pull/28046",
      number: 28046,
    });
    expect(
      reviewSuggestion(
        {
          ...dev,
          prompt:
            "see https://github.com/other/repo/pull/1 then github.com/Arnac-io/arnac/pull/9/files",
        },
        repos,
      ),
    ).toMatchObject({ number: 9, url: "github.com/Arnac-io/arnac/pull/9" });
    expect(
      reviewSuggestion(
        {
          ...dev,
          prompt: "look at [this](https://github.com/arnac-io/arnac/pull/5)",
        },
        repos,
      ),
    ).toMatchObject({ url: "https://github.com/arnac-io/arnac/pull/5" });
    const prompt = "review https://github.com/arnac-io/arnac/pull/28046";
    expect(reviewSuggestion({ ...dev, prompt }, new Set())).toBeUndefined();
    expect(
      reviewSuggestion(
        { ...dev, prompt: "fix https://github.com/arnac-io/arnac/issues/3" },
        repos,
      ),
    ).toBeUndefined();
    expect(
      reviewSuggestion({ ...dev, prompt, prUrl: "https://x/pull/1" }, repos),
    ).toBeUndefined();
    expect(
      reviewSuggestion({ ...dev, prompt, type: "review" }, repos),
    ).toBeUndefined();
    expect(reviewSuggestion({ ...dev, prompt, type: "chat" }, repos)).toBe(
      undefined,
    );
    expect(
      reviewSuggestion({ ...dev, prompt }, repos, [
        { id: "development", folder: "worktree" },
      ]),
    ).toBeUndefined();
  });

  it("the role defaults from the PR (viewerIsAuthor → author, else reviewer) unless overridden", () => {
    expect(effectivePrRole(draft, pr)).toBe("reviewer");
    expect(effectivePrRole(draft, { viewerIsAuthor: true })).toBe("author");
    expect(effectivePrRole(draft, null)).toBe("reviewer");
    expect(
      effectivePrRole(
        { ...draft, prRole: "author" },
        { viewerIsAuthor: false },
      ),
    ).toBe("author");
  });

  it("creates a task bound to the PR in its repository, with the role (the Create review task path)", () => {
    expect(planSubmit(draft, "start", null, pr)).toEqual({
      command: "createTask",
      input: {
        type: "review",
        title: "Review the API change",
        initialPrompt: "",
        repositoryId: "github.com/acme/api",
        pullRequest: 12,
        role: "reviewer",
        start: true,
      },
    });
    expect(
      planSubmit({ ...draft, type: "development" }, "park", null, pr).input,
    ).toMatchObject({ type: "development", pullRequest: 12, role: "author" });
    expect(
      planSubmit({ ...draft, type: "development" }, "park", null, pr).input,
    ).not.toHaveProperty("start");
  });

  it("a PR's title is no prompt title; a prompt line standing in for an attached PR's is", () => {
    const untitled = { ...draft, title: "", prompt: "Check the cache" };
    expect(submitTitleSource(untitled, pr)).toBeUndefined();
    expect(submitTitleSource({ ...untitled, type: "development" }, pr)).toBe(
      "prompt",
    );
    expect(
      submitTitleSource({ ...untitled, type: "development", prompt: "" }, pr),
    ).toBeUndefined();
    expect(
      planSubmit({ ...untitled, type: "development" }, "start", null, pr).input,
    ).toMatchObject({ title: "Check the cache", titleSource: "prompt" });
  });

  it("round-trips through storage (a Review draft included) and counts as content", () => {
    expect(
      parseDraft(serializeDraft({ ...draft, prRole: "reviewer" })),
    ).toMatchObject({
      type: "review",
      prUrl: draft.prUrl,
      prRole: "reviewer",
    });
    expect(parseDraft(JSON.stringify({ prRole: "boss" }))?.prRole).toBe("");
    expect(isDraftEmpty({ ...emptyDraft(), prUrl: "x" })).toBe(false);
  });
});
