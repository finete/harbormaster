import { describe, expect, it } from "vitest";
import type {
  CoreCommands,
  LaunchTaskInput,
} from "../src/contracts/commands.js";
import type { RepositoryInfo } from "../src/contracts/workspace.js";
import { dispatchToolCall, TOOL_CATALOG } from "../src/tools/catalog.js";
import {
  buildLaunchResultText,
  isBuiltinLaunchType,
  launchKindOfType,
  launchRepositoryLabel,
  looksLikeCloneUrl,
  pullRequestMention,
  repositoryShortName,
  resolveLaunchRepository,
  resolveLaunchType,
  resolveLaunchTypeId,
} from "../src/tools/launch-repository.js";

function repo(id: string): RepositoryInfo {
  return {
    id,
    root: `/code/${repositoryShortName(id)}`,
    defaultBranch: "main",
    checkouts: [{ root: `/code/${repositoryShortName(id)}`, isPrimary: true }],
  };
}

describe("looksLikeCloneUrl", () => {
  it("recognizes https/ssh/git URLs", () => {
    expect(looksLikeCloneUrl("https://github.com/org/repo")).toBe(true);
    expect(looksLikeCloneUrl("ssh://git@github.com/org/repo.git")).toBe(true);
    expect(looksLikeCloneUrl("git@github.com:org/repo.git")).toBe(true);
  });
  it("rejects plain repository ids and short names", () => {
    expect(looksLikeCloneUrl("github.com/org/repo")).toBe(false);
    expect(looksLikeCloneUrl("repo")).toBe(false);
    expect(looksLikeCloneUrl("none")).toBe(false);
  });
});

describe("resolveLaunchRepository", () => {
  const repos = [
    repo("github.com/org/gadgets"),
    repo("github.com/other/widgets"),
  ];

  it('resolves "none" (case-insensitive) to no repository', () => {
    expect(resolveLaunchRepository("none", repos)).toEqual({ none: true });
    expect(resolveLaunchRepository("None", repos)).toEqual({ none: true });
    expect(resolveLaunchRepository("  NONE  ", repos)).toEqual({ none: true });
  });

  it("resolves a clone URL straight through, without matching repos", () => {
    expect(
      resolveLaunchRepository("https://github.com/org/new-repo", repos),
    ).toEqual({ cloneUrl: "https://github.com/org/new-repo" });
  });

  it("resolves an exact repository id", () => {
    expect(resolveLaunchRepository("github.com/org/gadgets", repos)).toEqual({
      repositoryId: "github.com/org/gadgets",
    });
  });

  it("resolves registered folders by path or unique name, and absolute paths as folders", () => {
    const locations = [
      { path: "/Users/me/notes", name: "notes" },
      {
        path: "/Users/me/side",
        name: "side",
        repositoryId: "github.com/o/side",
      },
    ];
    expect(resolveLaunchRepository("notes", repos, locations)).toEqual({
      folderPath: "/Users/me/notes",
    });
    expect(
      resolveLaunchRepository("/Users/me/notes", repos, locations),
    ).toEqual({ folderPath: "/Users/me/notes" });
    expect(resolveLaunchRepository("/tmp/elsewhere", repos, locations)).toEqual(
      { folderPath: "/tmp/elsewhere" },
    );
    // A git folder is a repository (listRepositories has it), never a folder by name.
    expect(() => resolveLaunchRepository("side", repos, locations)).toThrow(
      /Unknown repository/,
    );
  });

  it("resolves a unique short name", () => {
    expect(resolveLaunchRepository("gadgets", repos)).toEqual({
      repositoryId: "github.com/org/gadgets",
    });
  });

  it("rejects an ambiguous short name, listing candidates", () => {
    const ambiguous = [
      repo("github.com/org-a/widgets"),
      repo("github.com/org-b/widgets"),
    ];
    expect(() => resolveLaunchRepository("widgets", ambiguous)).toThrow(
      /Ambiguous repository "widgets".*org-a\/widgets.*org-b\/widgets/s,
    );
  });

  it("rejects an unknown repository, listing known candidates", () => {
    expect(() => resolveLaunchRepository("nope", repos)).toThrow(
      /Unknown repository "nope".*github\.com\/org\/gadgets/s,
    );
  });

  it("rejects an unknown repository with no candidates discovered", () => {
    expect(() => resolveLaunchRepository("nope", [])).toThrow(
      /Unknown repository "nope"\. No repositories are discovered/,
    );
  });

  it("rejects an empty repository string", () => {
    expect(() => resolveLaunchRepository("   ", repos)).toThrow(
      /repository is required/,
    );
  });
});

describe("launchRepositoryLabel", () => {
  it("labels each repository variant", () => {
    expect(launchRepositoryLabel({ none: true })).toBe("no repository");
    expect(launchRepositoryLabel({ cloneUrl: "https://x/y" })).toBe(
      "https://x/y",
    );
    expect(launchRepositoryLabel({ repositoryId: "github.com/org/repo" })).toBe(
      "github.com/org/repo",
    );
  });
});

describe("buildLaunchResultText", () => {
  it("states the title, id, relation, repository, and QUEUED status", () => {
    const text = buildLaunchResultText({
      title: "Fix the bug",
      id: "task-2",
      relation: "standalone",
      repositoryLabel: "github.com/org/repo",
    });
    expect(text).toContain('"Fix the bug" (task-2)');
    expect(text).toContain("standalone task in github.com/org/repo");
    expect(text).toContain("QUEUED");
    expect(text).not.toContain("subtask_status");
  });

  it("mentions subtask_status for a child launch", () => {
    const text = buildLaunchResultText({
      title: "Fix the bug",
      id: "task-2",
      relation: "child",
      repositoryLabel: "no repository",
    });
    expect(text).toContain("subtask_status");
  });
});

describe("resolveLaunchTypeId (type, with the deprecated mode alias)", () => {
  it("is development by default", () => {
    expect(resolveLaunchTypeId({})).toBe("development");
  });

  it("type wins, trimmed, and may be any user type id", () => {
    expect(resolveLaunchTypeId({ type: "review" })).toBe("review");
    expect(resolveLaunchTypeId({ type: " triage " })).toBe("triage");
    expect(resolveLaunchTypeId({ type: "chat", mode: "review" })).toBe("chat");
  });

  it("reads mode only when type is absent: task becomes development", () => {
    expect(resolveLaunchTypeId({ mode: "task" })).toBe("development");
    expect(resolveLaunchTypeId({ mode: "review" })).toBe("review");
    expect(resolveLaunchTypeId({ mode: "chat" })).toBe("chat");
    expect(resolveLaunchTypeId({ type: "", mode: "task" })).toBe("development");
  });

  it("rejects an unknown mode, pointing at type", () => {
    expect(() => resolveLaunchTypeId({ mode: "constructor" })).toThrow(
      /mode must be one of: task, review, chat .*pass type instead/,
    );
  });
});

describe("launchKindOfType", () => {
  const types = [
    { id: "triage", folder: "in-place" as const },
    { id: "hotfix", folder: "worktree" as const },
    { id: "audit", folder: "pr-checkout" as const },
  ];

  it("built-in ids are their own shape, without loading any type", () => {
    expect(launchKindOfType("development")).toBe("development");
    expect(launchKindOfType("review")).toBe("review");
    expect(launchKindOfType("chat")).toBe("chat");
    expect(isBuiltinLaunchType("triage")).toBe(false);
  });

  it("a user type follows its folder setup", () => {
    expect(launchKindOfType("triage", types)).toBe("chat");
    expect(launchKindOfType("hotfix", types)).toBe("development");
    expect(launchKindOfType("audit", types)).toBe("review");
  });

  it("an unknown type lists what is available", () => {
    expect(() => launchKindOfType("nope", types)).toThrow(
      'Unknown type "nope". Available: development, review, chat, triage, hotfix, audit.',
    );
  });
});

describe("resolveLaunchType", () => {
  it("development by default; chat runs in place", () => {
    expect(
      resolveLaunchType({ kind: "development", repository: "widgets" }),
    ).toEqual({ repository: "widgets" });
    expect(resolveLaunchType({ kind: "chat", repository: "widgets" })).toEqual({
      repository: "widgets",
      inPlace: true,
    });
  });

  it("review takes a PR URL (supplying the repository) or a number with repository; role from GitHub unless given", () => {
    expect(
      resolveLaunchType({
        kind: "review",
        pullRequest: "https://github.com/Acme/Widgets/pull/12",
      }),
    ).toEqual({ repository: "github.com/acme/widgets", pullRequest: 12 });
    expect(
      resolveLaunchType({
        kind: "review",
        repository: "widgets",
        pullRequest: "#12",
        role: "reviewer",
      }),
    ).toEqual({ repository: "widgets", pullRequest: 12, role: "reviewer" });
  });

  it("development with a PR continues it as author", () => {
    expect(
      resolveLaunchType({
        kind: "development",
        pullRequest: "https://github.com/acme/widgets/pull/3",
      }),
    ).toEqual({
      repository: "github.com/acme/widgets",
      pullRequest: 3,
      role: "author",
    });
  });

  it("rejects contradictions readably, naming the type", () => {
    expect(() =>
      resolveLaunchType({ kind: "review", repository: "w" }),
    ).toThrow(/type "review" needs pullRequest/);
    expect(() =>
      resolveLaunchType({
        kind: "chat",
        type: "triage",
        repository: "w",
        pullRequest: "1",
      }),
    ).toThrow(/type "triage" takes no pullRequest; use type "review"/);
    expect(() =>
      resolveLaunchType({ kind: "review", pullRequest: "12" }),
    ).toThrow(/needs repository/);
    expect(() =>
      resolveLaunchType({
        kind: "development",
        repository: "w",
        pullRequest: "main",
      }),
    ).toThrow(/PR URL .* or number/);
    expect(() =>
      resolveLaunchType({
        kind: "development",
        repository: "w",
        role: "author",
      }),
    ).toThrow(/role only applies/);
    expect(() => resolveLaunchType({ kind: "development" })).toThrow(
      /repository is required/,
    );
  });
});

describe("pullRequestMention", () => {
  it("finds a PR URL anywhere, or a numbered PR next to the word review", () => {
    expect(
      pullRequestMention(
        "Test review",
        "Look at https://github.com/acme/widgets/pull/26873 please",
      ),
    ).toBe("https://github.com/acme/widgets/pull/26873");
    expect(pullRequestMention("Review PR #26873", "go")).toBe("#26873");
    expect(pullRequestMention("CR", "please review pull request 12")).toBe(
      "#12",
    );
    expect(pullRequestMention("Fix PR #12 flake", "no reviewing")).toBe("#12");
    expect(pullRequestMention("Fix the build", "PR #12 broke it")).toBe(
      undefined,
    );
    expect(pullRequestMention("Fix the build", "just do it")).toBe(undefined);
  });
});

describe("launch_task / review_pull_request (tool calls)", () => {
  const userTypes = [
    { id: "triage", label: "Triage", folder: "in-place" },
    { id: "hotfix", label: "Hotfix", folder: "worktree" },
    { id: "audit", label: "Audit", folder: "pr-checkout" },
  ];
  function fakeCommands(
    launched: LaunchTaskInput[],
    typeListing: { calls: number } = { calls: 0 },
  ): CoreCommands {
    return {
      listTaskTypes: async () => {
        typeListing.calls += 1;
        return userTypes;
      },
      listRepositories: async () => [repo("github.com/acme/widgets")],
      listLocations: async () => [],
      launchTask: async (input: LaunchTaskInput) => {
        launched.push(input);
        return { id: "t-1", title: input.title };
      },
    } as unknown as CoreCommands;
  }
  const caller = { taskId: "parent-1", cwd: "/tmp" };

  it("refuses a launch_task that names a PR without pullRequest, pointing at review_pull_request", async () => {
    const launched: LaunchTaskInput[] = [];
    await expect(
      dispatchToolCall(
        fakeCommands(launched),
        "launch_task",
        {
          relation: "child",
          title: "Test review PR #26873",
          prompt: "Review https://github.com/acme/widgets/pull/26873",
          repository: "github.com/acme/widgets",
        },
        caller,
      ),
    ).rejects.toThrow(
      /review_pull_request \(pullRequest: "https:\/\/github\.com\/acme\/widgets\/pull\/26873"\)/,
    );
    expect(launched).toEqual([]);

    // "none" confirms new work that only mentions the PR.
    await dispatchToolCall(
      fakeCommands(launched),
      "launch_task",
      {
        relation: "child",
        title: "Follow-up to PR #26873",
        prompt:
          "Review notes from https://github.com/acme/widgets/pull/26873 call for a new helper",
        repository: "github.com/acme/widgets",
        pullRequest: "none",
      },
      caller,
    );
    expect(launched[0]?.pullRequest).toBeUndefined();
  });

  it("review_pull_request launches a review child on the PR, titled after it", async () => {
    const launched: LaunchTaskInput[] = [];
    await dispatchToolCall(
      fakeCommands(launched),
      "review_pull_request",
      {
        pullRequest: "https://github.com/acme/widgets/pull/26873",
        prompt: "Review only this PR's own diff.",
      },
      caller,
    );
    expect(launched).toHaveLength(1);
    expect(launched[0]).toMatchObject({
      relation: "child",
      fromTaskId: "parent-1",
      title: "Review PR #26873",
      repository: { repositoryId: "github.com/acme/widgets" },
      pullRequest: 26873,
      // Also for your own PR: a review never takes the branch.
      role: "reviewer",
    });
  });

  const base = {
    relation: "standalone",
    title: "Work",
    prompt: "p",
    repository: "github.com/acme/widgets",
  };

  it("type maps onto the launch: core derives it when absent, chat runs in place", async () => {
    const launched: LaunchTaskInput[] = [];
    const listing = { calls: 0 };
    const commands = fakeCommands(launched, listing);
    await dispatchToolCall(commands, "launch_task", base, caller);
    await dispatchToolCall(
      commands,
      "launch_task",
      { ...base, type: "chat" },
      caller,
    );
    await dispatchToolCall(
      commands,
      "launch_task",
      {
        ...base,
        type: "review",
        pullRequest: "https://github.com/acme/widgets/pull/9",
      },
      caller,
    );
    // No type given: core derives it from what the launch binds (a
    // repository here, so Development).
    expect(launched[0]?.type).toBeUndefined();
    expect(launched[0]?.inPlace).toBeUndefined();
    expect(launched[1]).toMatchObject({ type: "chat", inPlace: true });
    expect(launched[2]).toMatchObject({ type: "review", pullRequest: 9 });
    // Built-in types never need the type files loaded.
    expect(listing.calls).toBe(0);
  });

  it("mode is a deprecated alias read only when type is absent (task becomes development)", async () => {
    const launched: LaunchTaskInput[] = [];
    const commands = fakeCommands(launched);
    await dispatchToolCall(
      commands,
      "launch_task",
      { ...base, mode: "task" },
      caller,
    );
    await dispatchToolCall(
      commands,
      "launch_task",
      { ...base, mode: "chat" },
      caller,
    );
    await dispatchToolCall(
      commands,
      "launch_task",
      { ...base, mode: "chat", type: "development" },
      caller,
    );
    await dispatchToolCall(
      commands,
      "launch_task",
      {
        ...base,
        mode: "review",
        pullRequest: "https://github.com/acme/widgets/pull/4",
      },
      caller,
    );
    expect(launched.map((input) => input.type)).toEqual([
      "development",
      "chat",
      "development",
      "review",
    ]);
    expect(launched[1]?.inPlace).toBe(true);
    expect(launched[2]?.inPlace).toBeUndefined();
    await expect(
      dispatchToolCall(commands, "launch_task", { ...base, mode: "x" }, caller),
    ).rejects.toThrow(/mode must be one of: task, review, chat/);
  });

  it("a user type launches the way its folder setup says, and an unknown type lists the choices", async () => {
    const launched: LaunchTaskInput[] = [];
    const commands = fakeCommands(launched);
    await dispatchToolCall(
      commands,
      "launch_task",
      { ...base, type: "triage" },
      caller,
    );
    await dispatchToolCall(
      commands,
      "launch_task",
      { ...base, type: "hotfix" },
      caller,
    );
    expect(launched[0]).toMatchObject({ type: "triage", inPlace: true });
    expect(launched[1]).toMatchObject({ type: "hotfix" });
    expect(launched[1]?.inPlace).toBeUndefined();
    await expect(
      dispatchToolCall(
        commands,
        "launch_task",
        { ...base, type: "nope" },
        caller,
      ),
    ).rejects.toThrow(/Unknown type "nope"\. Available: .*triage/);
    await expect(
      dispatchToolCall(
        commands,
        "launch_task",
        { ...base, type: "audit" },
        caller,
      ),
    ).rejects.toThrow(/type "audit" needs pullRequest/);
  });

  it("review_pull_request launches type review, or a user type that checks out a PR; never a chat type", async () => {
    const launched: LaunchTaskInput[] = [];
    const commands = fakeCommands(launched);
    const pullRequest = "https://github.com/acme/widgets/pull/12";
    await dispatchToolCall(
      commands,
      "review_pull_request",
      { pullRequest, prompt: "p", mode: "chat" },
      caller,
    );
    await dispatchToolCall(
      commands,
      "review_pull_request",
      { pullRequest, prompt: "p", type: "audit" },
      caller,
    );
    expect(launched.map((input) => input.type)).toEqual(["review", "audit"]);
    await expect(
      dispatchToolCall(
        commands,
        "review_pull_request",
        { pullRequest, prompt: "p", type: "chat" },
        caller,
      ),
    ).rejects.toThrow(
      /review_pull_request launches a type that works on a pull request/,
    );
  });

  it("the tool descriptions speak of types, stages and phases, never of modes, columns or awaiting", () => {
    const launch = TOOL_CATALOG.find((tool) => tool.name === "launch_task");
    expect(launch?.inputSchema.properties).toHaveProperty("type");
    expect(launch?.description).toContain("`type` is the kind of work");
    expect(launch?.description).not.toMatch(/`mode`|column|awaiting/i);
    for (const name of ["subtask_status", "find_tasks"]) {
      const description = TOOL_CATALOG.find(
        (tool) => tool.name === name,
      )?.description;
      expect(description).toMatch(/type, stage/);
      expect(description).not.toMatch(/column|awaiting/i);
    }
  });
});
