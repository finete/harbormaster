// resolvePrimaryLaunch must catch a binding whose worktree directory no
// longer exists BEFORE claiming the one-shot session slot / initial prompt,
// so a pane never spawns pi into a dead cwd (the bare `[process exited with
// code 1]` the board showed for an old `.pi-home-worktrees` task whose
// worktree had been reaped). See primary-launch.ts.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BuildLaunchSpecInput } from "@harbormaster/core";
import { afterEach, describe, expect, it } from "vitest";
import type {
  PrimaryLaunchCore,
  PrimaryLaunchHarness,
} from "../src/main/primary-launch";
import { resolvePrimaryLaunch } from "../src/main/primary-launch";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

/** A core stub whose only live binding points at `worktreePath`; records whether either one-shot claim was invoked. */
function fakeCore(worktreePath: string | undefined): {
  core: PrimaryLaunchCore;
  claims: { session: number; prompt: number };
} {
  const claims = { session: 0, prompt: 0 };
  const core: PrimaryLaunchCore = {
    getTaskWorkspace: async () =>
      worktreePath
        ? ({
            id: "b1",
            taskId: "t1",
            worktreePath,
            branch: "feature/x",
            detached: false,
            createdAt: "",
            updatedAt: "",
          } as Awaited<ReturnType<PrimaryLaunchCore["getTaskWorkspace"]>>)
        : undefined,
    claimSessionLaunch: async () => {
      claims.session += 1;
      return undefined;
    },
    claimInitialPrompt: async () => {
      claims.prompt += 1;
      return undefined;
    },
  };
  return { core, claims };
}

const harness: PrimaryLaunchHarness = {
  buildLaunchSpec: (input) => ({
    // A command that definitely exists so a *present* worktree would pass the
    // commandExists gate — isolates the worktree-existence check under test.
    command: "/bin/sh",
    args: [],
    cwd: input.workspacePath,
    env: {},
  }),
};

describe("resolvePrimaryLaunch worktree existence", () => {
  it("flags a missing worktree and claims neither the session nor the prompt", async () => {
    const gone = join(tmpdir(), `harbormaster-missing-${Date.now()}`);
    const { core, claims } = fakeCore(gone);

    const result = await resolvePrimaryLaunch("t1", "/state", core, harness);

    expect(result.worktreeMissing).toBe(true);
    expect(result.spec).toBeUndefined();
    expect(result.commandMissing).toBe(false);
    // One-shot claims must survive a launch that cannot happen.
    expect(claims.session).toBe(0);
    expect(claims.prompt).toBe(0);
  });

  it("launches normally when the worktree exists", async () => {
    const live = mkdtempSync(join(tmpdir(), "harbormaster-live-"));
    tempDirs.push(live);
    const { core, claims } = fakeCore(live);

    const result = await resolvePrimaryLaunch("t1", "/state", core, harness);

    expect(result.worktreeMissing).toBe(false);
    expect(result.commandMissing).toBe(false);
    expect(result.spec?.cwd).toBe(live);
    expect(claims.session).toBe(1);
    expect(claims.prompt).toBe(1);
  });

  it("resolves the task's own agent and passes the launch's permissions through", async () => {
    const live = mkdtempSync(join(tmpdir(), "harbormaster-live-"));
    tempDirs.push(live);
    const { core } = fakeCore(live);
    const seen: Array<string | undefined> = [];
    const resolved: string[] = [];
    const claude: PrimaryLaunchHarness = {
      command: "claude",
      buildLaunchSpec: (input) => {
        seen.push(input.permissions);
        return {
          command: "/bin/sh",
          args: [],
          cwd: input.workspacePath,
          env: {},
        };
      },
    };
    const result = await resolvePrimaryLaunch(
      "t1",
      "/state",
      core,
      async (taskId) => {
        resolved.push(taskId);
        return claude;
      },
      { permissions: "bypass" },
    );
    expect(resolved).toEqual(["t1"]);
    expect(result.agentCommand).toBe("claude");
    // Probe spec and the real spec both see the launch's permissions.
    expect(seen).toEqual(["bypass", "bypass"]);
    const interactive = await resolvePrimaryLaunch(
      "t1",
      "/state",
      core,
      claude,
    );
    expect(interactive.spec).toBeDefined();
    expect(seen.slice(2)).toEqual(["default", "default"]);
  });

  it("passes the open-url handler (and captureBrowser) to the adapter", async () => {
    const live = mkdtempSync(join(tmpdir(), "harbormaster-live-"));
    tempDirs.push(live);
    const { core } = fakeCore(live);
    const inputs: Array<
      Pick<BuildLaunchSpecInput, "openUrlHandler" | "captureBrowser">
    > = [];
    const recording: PrimaryLaunchHarness = {
      buildLaunchSpec: (input) => {
        inputs.push({
          openUrlHandler: input.openUrlHandler,
          captureBrowser: input.captureBrowser,
        });
        return {
          command: "/bin/sh",
          args: [],
          cwd: input.workspacePath,
          env: {},
        };
      },
    };
    await resolvePrimaryLaunch("t1", "/state", core, recording, {
      openUrlHandler: "/app/bin/harbormaster-open-url",
      captureBrowser: true,
    });
    await resolvePrimaryLaunch("t1", "/state", core, recording);
    expect(inputs).toEqual([
      {
        openUrlHandler: "/app/bin/harbormaster-open-url",
        captureBrowser: true,
      },
      {
        openUrlHandler: "/app/bin/harbormaster-open-url",
        captureBrowser: true,
      },
      { openUrlHandler: undefined, captureBrowser: undefined },
      { openUrlHandler: undefined, captureBrowser: undefined },
    ]);
  });

  it("reports no worktree when the task has no binding", async () => {
    const { core } = fakeCore(undefined);

    const result = await resolvePrimaryLaunch("t1", "/state", core, harness);

    expect(result.binding).toBeUndefined();
    expect(result.worktreeMissing).toBe(false);
    expect(result.spec).toBeUndefined();
  });
});

describe("resolvePrimaryLaunch: an imported session held outside Harbormaster (docs/import.md I3)", () => {
  it("starts nothing and claims neither one-shot slot while core says the session is busy; launches once it is free", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harbormaster-busy-"));
    tempDirs.push(dir);
    const { core, claims } = fakeCore(dir);
    let busy: string | undefined =
      "This session is running outside Harbormaster: close it there, then open the task again.";
    core.importedSessionBusy = async () => busy;

    const refused = await resolvePrimaryLaunch("t1", "/state", core, harness);
    expect(refused.sessionBusy).toBe(busy);
    expect(refused.spec).toBeUndefined();
    expect(claims).toEqual({ session: 0, prompt: 0 });

    busy = undefined;
    const launched = await resolvePrimaryLaunch("t1", "/state", core, harness);
    expect(launched.sessionBusy).toBeUndefined();
    expect(launched.spec).toBeDefined();
    expect(claims.session).toBe(1);
  });
});

describe("resolvePrimaryLaunch: a pane opened without a worktree", () => {
  // The flake in e2e/terminal-resize-hidden.spec.ts: a task opened while its
  // Start was still creating the worktree read no binding, so its first pane
  // was a plain shell (no cwd). Its `pty:create` then found the binding and
  // launched the agent there, and TaskWorkspace, seeing the worktree a moment
  // later, added the agent's pane and launched it a second time.
  it("stays a shell even when the binding landed since, claiming nothing", async () => {
    const live = mkdtempSync(join(tmpdir(), "harbormaster-live-"));
    tempDirs.push(live);
    const { core, claims } = fakeCore(live);

    const shell = await resolvePrimaryLaunch("t1", "/state", core, harness, {
      pane: {},
    });

    expect(shell.spec).toBeUndefined();
    expect(shell.worktreeMissing).toBe(false);
    expect(shell.commandMissing).toBe(false);
    expect(claims).toEqual({ session: 0, prompt: 0 });

    // The agent's pane, opened in the worktree, launches it (once).
    const agent = await resolvePrimaryLaunch("t1", "/state", core, harness, {
      pane: { cwd: live },
    });
    expect(agent.spec?.cwd).toBe(live);
    expect(claims).toEqual({ session: 1, prompt: 1 });
  });
});
