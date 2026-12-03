// Task titles (docs/task-titles.md): a prompt-derived title is replaced by
// the agent session's own title when a turn ends, or by the agent through
// `set_task_title`; a title the user wrote is never touched; an agent that
// titles no session itself is asked to name the task in its first prompt.
// Real JSON state files in a temp dir; the harness is a fake.

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  PullRequestAccess,
  VersionAccess,
} from "../src/contracts/github.js";
import type {
  HarnessAdapter,
  HarnessCapabilities,
  HarnessModelCatalog,
  LaunchSpec,
  PresenceStatus,
  SessionTitle,
  SessionTitleQuery,
} from "../src/contracts/harness.js";
import type { Clock, GitRepositoryAccess } from "../src/contracts/index.js";
import { noopCoreLogger } from "../src/contracts/logger.js";
import type { Task } from "../src/contracts/model.js";
import {
  adoptSessionTitle,
  asksAgentForTitle,
  cleanAgentTitle,
  MAX_AGENT_TITLE_CHARS,
  TITLE_REQUEST,
} from "../src/engines/task-title.js";
import {
  CoreEventBus,
  CoreManager,
  JsonConfigAccess,
  JsonTaskStateAccess,
  JsonWorkspaceBindingAccess,
  LocalScratchWorkspaceAccess,
  LocalSessionFileAccess,
  SessionPresenceAccess,
} from "../src/index.js";
import { TitleRuntime } from "../src/manager/title-runtime.js";
import { dispatchToolCall } from "../src/tools/catalog.js";

class TestClock implements Clock {
  private ms = Date.parse("2026-12-01T00:00:00.000Z");
  now(): Date {
    const current = new Date(this.ms);
    this.ms += 1000;
    return current;
  }
}

class TitleHarness implements Partial<HarnessAdapter> {
  readonly id = "pi";
  readonly label = "Fake";
  readonly messaging = {
    receive: false,
    steer: false,
    followUp: false,
    images: false,
  };
  readonly capabilities: Pick<HarnessCapabilities, "sessionTitle">;
  /** What the session calls itself right now. */
  sessionTitle: SessionTitle | undefined;
  readonly queries: SessionTitleQuery[] = [];
  constructor(sessionTitle: HarnessCapabilities["sessionTitle"]) {
    this.capabilities = { sessionTitle };
  }
  async readSessionTitle(query: SessionTitleQuery) {
    this.queries.push(query);
    return this.sessionTitle;
  }
  async listModels(): Promise<HarnessModelCatalog> {
    return { harness: this.id, label: this.label, models: [] };
  }
  async defaults(): Promise<Record<string, never>> {
    return {};
  }
  async presence(): Promise<PresenceStatus> {
    return { live: false, runningTurn: false };
  }
  buildLaunchSpec(): LaunchSpec {
    throw new Error("not used");
  }
  async stopHeadless(): Promise<void> {}
  async attach(): Promise<void> {}
}

const noGithub = new Proxy({} as PullRequestAccess & VersionAccess, {
  get: () => () => {
    throw new Error("GitHub/HTTP access must not be used in these tests");
  },
});

let root: string;
let tasks: JsonTaskStateAccess;
let bindings: JsonWorkspaceBindingAccess;
let events: CoreEventBus;
let ids = 0;

function build(harness: TitleHarness): CoreManager {
  return new CoreManager({
    tasks,
    clock: new TestClock(),
    ids: { next: () => `id-${String(++ids).padStart(4, "0")}` },
    events,
    config: new JsonConfigAccess(join(root, "config.json")),
    repositories: {
      discoverRepositories: async () => [],
    } as unknown as GitRepositoryAccess,
    worktrees: {} as never,
    bindings,
    sessions: new LocalSessionFileAccess(),
    scratch: new LocalScratchWorkspaceAccess(join(root, "scratch")),
    pullRequests: noGithub,
    versions: noGithub,
    harness: harness as unknown as HarnessAdapter,
    presence: new SessionPresenceAccess(join(root, "presence")),
  });
}

function runtime(harness: TitleHarness): TitleRuntime {
  return new TitleRuntime({
    tasks,
    sessions: new LocalSessionFileAccess(),
    clock: new TestClock(),
    logger: noopCoreLogger,
    adapterFor: async () => harness as unknown as HarnessAdapter,
    bindingFor: (taskId) => bindings.getBindingForTask(taskId),
    publish: async () => {},
  });
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "harbormaster-titles-"));
  await writeFile(
    join(root, "config.json"),
    JSON.stringify({ automation: false, movers: [] }),
  );
  tasks = new JsonTaskStateAccess(
    join(root, "tasks.json"),
    join(root, "tasks.lock"),
  );
  bindings = new JsonWorkspaceBindingAccess(
    join(root, "bindings.json"),
    join(root, "bindings.lock"),
  );
  events = new CoreEventBus();
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A started scratch task whose first session was launched (it has a session id). */
async function startedTask(
  manager: CoreManager,
  input: { title?: string; prompt?: boolean } = {},
): Promise<Task> {
  const task = await manager.createTask({
    title: input.title ?? "Fix the flaky login test in CI please",
    ...(input.title ? {} : { titleSource: "prompt" as const }),
    initialPrompt: "Fix the flaky login test in CI please",
    start: true,
  });
  await manager.claimSessionLaunch(task.id);
  return task;
}

async function titleOf(
  taskId: string,
): Promise<Pick<Task, "title" | "titleSource">> {
  const task = await tasks.getTask(taskId);
  if (!task) throw new Error("task gone");
  return {
    title: task.title,
    ...(task.titleSource ? { titleSource: task.titleSource } : {}),
  };
}

describe("cleanAgentTitle", () => {
  it("keeps one trimmed line without wrapping quotes", () => {
    expect(cleanAgentTitle('  "Fix login\n  test"  ')).toBe("Fix login test");
    expect(cleanAgentTitle("`Cache warmup`")).toBe("Cache warmup");
    expect(cleanAgentTitle('"Fix" and "test"')).toBe('"Fix" and "test"');
    expect(cleanAgentTitle("  ")).toBeUndefined();
    expect(cleanAgentTitle('""')).toBeUndefined();
    expect(cleanAgentTitle(undefined)).toBeUndefined();
  });

  it("cuts a long title at a word", () => {
    const long = cleanAgentTitle(`${"word ".repeat(40)}end`) ?? "";
    expect(long.length).toBeLessThanOrEqual(MAX_AGENT_TITLE_CHARS + 1);
    expect(long.endsWith("word\u2026")).toBe(true);
  });
});

describe("adoptSessionTitle", () => {
  const agent = { title: "Agent title", byUser: false };
  const person = { title: "Person title", byUser: true };

  it("lets the agent's own title replace only the prompt's first line", () => {
    expect(
      adoptSessionTitle({ title: "p", titleSource: "prompt" }, agent),
    ).toEqual({
      title: "Agent title",
      titleSource: "session",
    });
    for (const titleSource of ["session", "agent"] as const) {
      expect(
        adoptSessionTitle({ title: "t", titleSource }, agent),
      ).toBeUndefined();
    }
    expect(
      adoptSessionTitle({ title: "Agent title", titleSource: "prompt" }, agent),
    ).toBeUndefined();
  });

  it("makes a person's rename the user's title over anything but the user's", () => {
    for (const titleSource of ["prompt", "session", "agent"] as const) {
      expect(adoptSessionTitle({ title: "t", titleSource }, person)).toEqual({
        title: "Person title",
      });
    }
    expect(adoptSessionTitle({ title: "Mine" }, person)).toBeUndefined();
  });
});

describe("asksAgentForTitle", () => {
  it("asks only an agent that names no session itself, for a prompt title", () => {
    expect(asksAgentForTitle({ titleSource: "prompt" }, "named")).toBe(true);
    expect(asksAgentForTitle({ titleSource: "prompt" }, "generated")).toBe(
      false,
    );
    expect(asksAgentForTitle({ titleSource: "prompt" }, "none")).toBe(false);
    expect(asksAgentForTitle({}, "named")).toBe(false);
    expect(asksAgentForTitle({ titleSource: "session" }, "named")).toBe(false);
  });
});

describe("the session's own title", () => {
  it("names a prompt-titled task when its turn ends", async () => {
    const harness = new TitleHarness("generated");
    const manager = build(harness);
    const task = await startedTask(manager);
    const changed = vi.fn();
    events.on("task-changed", changed);

    harness.sessionTitle = { title: "Flaky login test", byUser: false };
    await manager.reportPresence(task.id, { pid: 4242, state: "working" });
    expect(harness.queries).toEqual([]);
    await manager.reportPresence(task.id, { pid: 4242, state: "idle" });

    await vi.waitFor(async () =>
      expect(await titleOf(task.id)).toEqual({
        title: "Flaky login test",
        titleSource: "session",
      }),
    );
    expect(changed).toHaveBeenCalled();
    expect(harness.queries[0]).toMatchObject({
      cwd: join(root, "scratch", task.id),
      sessionId: expect.any(String),
    });
  });

  it("takes the agent's own title once: a later one never renames the task", async () => {
    const harness = new TitleHarness("generated");
    const manager = build(harness);
    const titles = runtime(harness);
    const task = await startedTask(manager);

    harness.sessionTitle = { title: "First name", byUser: false };
    await titles.sync(task.id);
    harness.sessionTitle = { title: "Later name", byUser: false };
    await titles.sync(task.id);
    expect(await titleOf(task.id)).toEqual({
      title: "First name",
      titleSource: "session",
    });
  });

  it("makes a person's rename in the agent the user's title, then reads no more", async () => {
    const harness = new TitleHarness("generated");
    const manager = build(harness);
    const titles = runtime(harness);
    const task = await startedTask(manager);
    await manager.setTaskTitleFromAgent(task.id, "Agent's name");

    const renamed =
      `Renamed in Claude ${"and kept whole like a sidebar rename ".repeat(3)}`.trim();
    harness.sessionTitle = { title: renamed, byUser: true };
    await titles.sync(task.id);
    expect(await titleOf(task.id)).toEqual({ title: renamed });

    const reads = harness.queries.length;
    harness.sessionTitle = { title: "Renamed again", byUser: true };
    await titles.sync(task.id);
    expect(harness.queries).toHaveLength(reads);
    expect(await titleOf(task.id)).toEqual({ title: renamed });
  });

  it("never touches a title the user wrote", async () => {
    const harness = new TitleHarness("generated");
    const manager = build(harness);
    const titles = runtime(harness);
    const task = await startedTask(manager);

    await manager.updateTaskState(task.id, { title: "Mine" });
    harness.sessionTitle = { title: "Agent's name", byUser: false };
    await titles.sync(task.id);
    expect(await titleOf(task.id)).toEqual({ title: "Mine" });

    const typed = await startedTask(manager, { title: "Typed" });
    await titles.sync(typed.id);
    expect(await titleOf(typed.id)).toEqual({ title: "Typed" });
    expect(harness.queries).toEqual([]);
  });

  it("leaves the prompt title while the session has none", async () => {
    const harness = new TitleHarness("generated");
    const manager = build(harness);
    const task = await startedTask(manager);
    await runtime(harness).sync(task.id);
    expect(await titleOf(task.id)).toEqual({
      title: "Fix the flaky login test in CI please",
      titleSource: "prompt",
    });
  });
});

describe("set_task_title", () => {
  it("renames a task the user did not name, and session titles stop replacing it", async () => {
    const harness = new TitleHarness("named");
    const manager = build(harness);
    const titles = runtime(harness);
    const task = await startedTask(manager);

    const result = await dispatchToolCall(
      manager,
      "set_task_title",
      { title: "  Login test flake  " },
      { taskId: task.id },
    );
    expect(result.text).toBe('Task renamed to "Login test flake".');
    harness.sessionTitle = { title: "Session name", byUser: false };
    await titles.sync(task.id);
    expect(await titleOf(task.id)).toEqual({
      title: "Login test flake",
      titleSource: "agent",
    });
  });

  it("keeps a title the user wrote, and refuses an empty one", async () => {
    const manager = build(new TitleHarness("named"));
    const task = await startedTask(manager, { title: "Typed" });

    const result = await dispatchToolCall(
      manager,
      "set_task_title",
      { title: "Other" },
      { taskId: task.id },
    );
    expect(result.text).toBe(
      'Kept the title "Typed": the user named this task.',
    );
    expect(await titleOf(task.id)).toEqual({ title: "Typed" });
    await expect(
      dispatchToolCall(
        manager,
        "set_task_title",
        { title: " " },
        { taskId: task.id },
      ),
    ).rejects.toThrow(/empty/);
    await expect(
      dispatchToolCall(manager, "set_task_title", { title: "X" }, {}),
    ).rejects.toThrow(/only available inside a Harbormaster task session/);
  });
});

describe("the first prompt's naming request", () => {
  async function claimed(
    sessionTitle: HarnessCapabilities["sessionTitle"],
    input: { title?: string; prompt?: string } = {},
  ): Promise<string | undefined> {
    const manager = build(new TitleHarness(sessionTitle));
    const prompt = input.prompt ?? "Fix the flaky login test";
    const task = await manager.createTask({
      title: input.title ?? prompt,
      ...(input.title ? {} : { titleSource: "prompt" as const }),
      initialPrompt: prompt,
      start: true,
    });
    return manager.claimInitialPrompt(task.id);
  }

  it("asks an agent that names no session itself", async () => {
    expect(await claimed("named")).toBe(
      `Fix the flaky login test\n\n${TITLE_REQUEST}`,
    );
  });

  it("asks no agent that titles its sessions, nor for a typed title or a /command", async () => {
    expect(await claimed("generated")).toBe("Fix the flaky login test");
    expect(await claimed("none")).toBe("Fix the flaky login test");
    expect(await claimed("named", { title: "Typed" })).toBe(
      "Fix the flaky login test",
    );
    expect(await claimed("named", { prompt: "/review the cache" })).toBe(
      "/review the cache",
    );
  });
});
