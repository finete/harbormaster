// The agent (harness adapter) contract suite (decision R15): every adapter
// the registry can hand out must pass the same checks, so adding an agent
// is "make this file green". Two layers:
//
// 1. Pure: launch-spec shape for every `SessionLaunch` mode, the env
//    markers, prompt defusing, permission bypass, messaging capabilities
//    consistent with what the launch spec wires up, and model catalogs that
//    never throw.
// 2. Process: the spec is actually exec'd (no shell, like node-pty) with
//    the adapter's command pointed at a fake CLI script that echoes its
//    argv/env as JSON, emits an OSC 7501 report, and, when the spec passes
//    Claude-style `--settings` hooks, runs the Stop hook command it was
//    given through `sh -c` (as Claude does). The output goes through the
//    real `ProgramStatusParser`.

import { execFile } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type HarnessAdapter,
  type HarnessModelCatalogAccess,
  type LaunchSpec,
  MAX_LAUNCH_ARG_CHARS,
  PTY_TYPING_CHANNEL,
  type SessionLaunch,
} from "../src/contracts/harness.js";
import type { PresenceAccess } from "../src/contracts/services.js";
import { compareSemver } from "../src/engines/review-support.js";
import { promptFilePath } from "../src/harness/adapter-common.js";
import { ClaudeCodeHarnessAdapter } from "../src/harness/claude-code-adapter.js";
import { CodexHarnessAdapter } from "../src/harness/codex-adapter.js";
import { CursorHarnessAdapter } from "../src/harness/cursor-adapter.js";
import { CustomHarnessAdapter } from "../src/harness/custom-adapter.js";
import {
  deliveryAgreesWithMessaging,
  harnessCommandEnvName,
} from "../src/harness/descriptor.js";
import {
  PI_CAPABILITIES,
  PiHarnessAdapter,
} from "../src/harness/pi-adapter.js";
import { createHarnessRegistry } from "../src/harness/registry.js";
import { ProgramStatusParser } from "../src/utilities/program-status.js";

const execFileAsync = promisify(execFile);

const STATE = "/state";
const WORK = "/work/task-1";
const CLI = "/opt/Harbor Master/bin/harbormaster";
const SESSION = "0b8a2f4e-0000-4000-8000-000000000001";
const OTHER = "0b8a2f4e-0000-4000-8000-000000000002";

const MODES: Record<string, SessionLaunch | undefined> = {
  none: undefined,
  new: { mode: "new", sessionId: SESSION, model: "m-1", thinking: "high" },
  resume: { mode: "resume", sessionId: SESSION },
  resumeWithPath: {
    mode: "resume",
    sessionId: SESSION,
    sessionPath: "/s/session.jsonl",
  },
  fork: { mode: "fork", sessionId: SESSION, forkFrom: OTHER },
  open: { mode: "open", sessionPath: "/s/session.jsonl" },
  continue: { mode: "continue" },
};

const noPresence = new Proxy({} as PresenceAccess, {
  get: (_target, key) =>
    key === "read" ? async () => undefined : async () => {},
});

const failingModels: HarnessModelCatalogAccess = {
  listModels: async () => {
    throw new Error("model list exploded");
  },
  defaults: async () => {
    throw new Error("settings exploded");
  },
};

interface Subject {
  name: string;
  /** Env var that swaps the launched command for a fake (custom agents use their configured command). */
  commandEnv?: string;
  /** How the adapter keeps a prompt from parsing as options: `--` before it, or nothing (generic CLIs). */
  defuse: "double-dash" | "none";
  /** A long prompt's leading `/name` / `$name` stays inline (the agent is verified to run it from the launch prompt). */
  keepsLeadingCommand?: boolean;
  make(options: {
    cliPath?: string;
    models?: HarnessModelCatalogAccess;
    command?: string;
  }): HarnessAdapter;
}

const SUBJECTS: Subject[] = [
  {
    name: "pi",
    commandEnv: "HARBORMASTER_PI_COMMAND",
    defuse: "double-dash",
    make: ({ cliPath, models }) =>
      new PiHarnessAdapter({
        presence: noPresence,
        ...(cliPath ? { cliPath } : {}),
        ...(models ? { models } : {}),
      }),
  },
  {
    name: "claude-code",
    commandEnv: "HARBORMASTER_CLAUDE_COMMAND",
    defuse: "double-dash",
    keepsLeadingCommand: true,
    make: ({ cliPath, models }) =>
      new ClaudeCodeHarnessAdapter({
        presence: noPresence,
        transcripts: { find: () => "/t/session.jsonl" },
        ...(cliPath ? { cliPath } : {}),
        ...(models ? { models } : {}),
      }),
  },
  {
    name: "codex",
    commandEnv: "HARBORMASTER_CODEX_COMMAND",
    defuse: "double-dash",
    make: ({ cliPath, models }) =>
      new CodexHarnessAdapter({
        presence: noPresence,
        transcripts: { exists: () => true },
        ...(cliPath ? { cliPath } : {}),
        ...(models ? { models } : {}),
      }),
  },
  {
    name: "cursor",
    commandEnv: "HARBORMASTER_CURSOR_COMMAND",
    defuse: "double-dash",
    make: ({ cliPath, models }) =>
      new CursorHarnessAdapter({
        presence: noPresence,
        transcripts: { exists: () => true },
        resolveCommand: () => ["agent"],
        ...(cliPath ? { cliPath } : {}),
        ...(models ? { models } : {}),
      }),
  },
  {
    name: "custom",
    defuse: "none",
    make: ({ cliPath, command }) =>
      new CustomHarnessAdapter(
        {
          id: "any",
          label: "Any CLI",
          command: command ?? "any-cli",
          args: ["--flag", "x"],
        },
        { presence: noPresence, ...(cliPath ? { cliPath } : {}) },
      ),
  },
];

function spec(
  adapter: HarnessAdapter,
  session: SessionLaunch | undefined,
  extra: { initialPrompt?: string; permissions?: "bypass" | "default" } = {},
): LaunchSpec {
  return adapter.buildLaunchSpec({
    taskId: "task-1",
    workspacePath: WORK,
    stateDir: STATE,
    ...(session ? { session } : {}),
    ...extra,
  });
}

function flagValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}

// --- Descriptor + capabilities (docs/harness-additions.md P2/P6) ----------

const REGISTERED = createHarnessRegistry({ presence: noPresence }).list([
  { id: "any", label: "Any CLI", command: "any-cli" },
  {
    id: "reviewer",
    label: "Reviewer CLI",
    command: "/opt/bin/reviewer",
    reviewCommand: "/review {url}",
  },
]);

describe.each(REGISTERED.map((adapter) => ({ name: adapter.id, adapter })))(
  "descriptor complete: $name",
  ({ adapter }) => {
    const builtin = createHarnessRegistry()
      .list()
      .some((entry) => entry.id === adapter.id);
    const { descriptor, capabilities } = adapter;

    it("fills every field", () => {
      expect(descriptor.id).toBe(adapter.id);
      expect(descriptor.label).toBe(adapter.label);
      expect(descriptor.commands.length).toBeGreaterThan(0);
      for (const argv of descriptor.commands) {
        expect(argv.length).toBeGreaterThan(0);
        for (const word of argv) expect(word.trim()).toBe(word);
        expect(argv[0]?.length).toBeGreaterThan(0);
      }
      expect(descriptor.commandEnv).toContain(
        harnessCommandEnvName(adapter.id),
      );
      expect(descriptor.installHint.trim().length).toBeGreaterThan(0);
      expect(descriptor.versionArgs.length).toBeGreaterThan(0);
      if (descriptor.versionIdentifies) {
        // Only the CLI's own version form counts (Cursor: a date version).
        expect(descriptor.parseVersion("2026.11.13-eacade1\n")).toBe(
          "2026.11.13",
        );
        expect(descriptor.parseVersion("tool v1.2.3 (build)")).toBeUndefined();
      } else {
        expect(descriptor.parseVersion("tool v1.2.3 (build)")).toBe("1.2.3");
      }
      expect(descriptor.parseVersion("no version here")).toBeUndefined();
      expect(typeof descriptor.configDir({}, "/home/me")).toMatch(
        builtin ? /^string$/ : /^(string|undefined)$/,
      );
      expect(Array.isArray(descriptor.reviewPieces)).toBe(true);
      expect(
        descriptor.isShim("/var/folders/ab/T/cmux-cli-shims/1234/claude"),
      ).toBe(true);
      expect(descriptor.isShim("/Users/me/.local/bin/claude")).toBe(false);
      if (builtin) {
        // Built-ins carry floors; custom agents never do.
        expect(descriptor.minVersion).toMatch(/^\d+\.\d+\.\d+$/);
        expect(descriptor.verifiedVersion).toMatch(/^\d+\.\d+\.\d+$/);
        expect(descriptor.configDir({}, "/home/me")).toMatch(/^\/home\/me\//);
      } else {
        expect(descriptor.minVersion).toBeUndefined();
        expect(descriptor.verifiedVersion).toBeUndefined();
      }
      if (descriptor.minVersion && descriptor.verifiedVersion) {
        expect(
          compareSemver(descriptor.minVersion, descriptor.verifiedVersion),
        ).toBeLessThanOrEqual(0);
      }
    });

    it("needs review pieces exactly when it can start a review", () => {
      expect(descriptor.reviewPieces.length > 0).toBe(Boolean(adapter.review));
      expect(capabilities.review).toBe(Boolean(adapter.review));
    });

    it("reads session titles exactly when it has them (docs/task-titles.md)", () => {
      expect(["generated", "named", "none"]).toContain(
        capabilities.sessionTitle,
      );
      expect(typeof adapter.readSessionTitle === "function").toBe(
        capabilities.sessionTitle !== "none",
      );
    });

    it("reads session recaps exactly when it has them (docs/catch-me-up.md)", () => {
      expect(["generated", "none"]).toContain(capabilities.sessionRecap);
      expect(typeof adapter.readSessionRecap === "function").toBe(
        capabilities.sessionRecap !== "none",
      );
    });

    it("declares capabilities consistent with its messaging", () => {
      expect(["preassign", "learned"]).toContain(capabilities.sessionId);
      expect(typeof capabilities.fork).toBe("boolean");
      expect(["osc7501", "hooks", "none"]).toContain(
        capabilities.status.protocol,
      );
      expect(Array.isArray(capabilities.status.quirks)).toBe(true);
      for (const state of capabilities.status.states) {
        expect(["idle", "working", "blocked", "done", "error"]).toContain(
          state,
        );
      }
      const { delivery } = capabilities;
      expect(deliveryAgreesWithMessaging(delivery, adapter.messaging)).toBe(
        true,
      );
      // A delivered kind names its channel; an undelivered one has none.
      expect(Boolean(delivery.channels.steer)).toBe(delivery.steer);
      expect(Boolean(delivery.channels.followUp)).toBe(delivery.followUp);
      // Typing into the pane is the one idle channel that is not a wake-up
      // "without typing" (Cursor, C4).
      expect(
        Boolean(delivery.channels.wakeIdle) &&
          delivery.channels.wakeIdle !== PTY_TYPING_CHANNEL,
      ).toBe(delivery.wakeIdle);
      if (capabilities.status.protocol === "osc7501") {
        expect(typeof capabilities.status.probe).toBe("boolean");
      }
    });

    it("names a recorded fixture (or says unrecorded) in every status quirk (S3)", () => {
      const recorded = recordedScenarios(adapter.id);
      for (const quirk of capabilities.status.quirks) {
        const fixture = /\[fixture: ([a-z-]+)\]/.exec(quirk)?.[1];
        if (fixture) {
          expect(recorded, `${adapter.id}: ${quirk}`).toContain(fixture);
        } else {
          expect(quirk, `${adapter.id}: names no fixture`).toMatch(
            /\[unrecorded\]/,
          );
        }
      }
    });
  },
);

/** The scenario ids recorded for a harness under tests/fixtures/status/<id>/<version>/ (any version). */
function recordedScenarios(harnessId: string): string[] {
  const root = join(import.meta.dirname, "fixtures", "status", harnessId);
  if (!existsSync(root)) return [];
  return readdirSync(root).flatMap((version) =>
    readdirSync(join(root, version))
      .filter((file) => file.endsWith(".txt"))
      .map((file) => file.slice(0, -".txt".length)),
  );
}

it("declares Pi's status dialect quirk-free (S3)", () => {
  expect(PI_CAPABILITIES.status.quirks).toEqual([]);
});

it("keeps the legacy command override names", () => {
  const registry = createHarnessRegistry();
  expect(registry.get("pi")?.descriptor.commandEnv).toContain(
    "HARBORMASTER_PI_COMMAND",
  );
  expect(registry.get("claude-code")?.descriptor.commandEnv).toEqual([
    "HARBORMASTER_CLAUDE_CODE_COMMAND",
    "HARBORMASTER_CLAUDE_COMMAND",
  ]);
});

describe.each(SUBJECTS)("agent contract: $name", (subject) => {
  const adapter = subject.make({ cliPath: CLI });

  it("is in the registry under its id (built-ins) with a label", () => {
    expect(adapter.id).toMatch(/^[a-z0-9-]+$/);
    expect(adapter.label.length).toBeGreaterThan(0);
    if (subject.name !== "custom") {
      expect(createHarnessRegistry().get(adapter.id)?.id).toBe(adapter.id);
    }
  });

  it.each(Object.entries(MODES))(
    "builds a well-formed launch spec for session mode %s",
    (_mode, session) => {
      const built = spec(adapter, session, { initialPrompt: "do it" });
      expect(typeof built.command).toBe("string");
      expect(built.command.length).toBeGreaterThan(0);
      expect(built.cwd).toBe(WORK);
      expect(Array.isArray(built.args)).toBe(true);
      for (const arg of built.args) expect(typeof arg).toBe("string");
      for (const value of Object.values(built.env)) {
        expect(typeof value).toBe("string");
      }
      // Env markers (identity + where core lives) on every launch.
      expect(built.env).toMatchObject({
        HARBORMASTER: "1",
        HARBORMASTER_TASK_ID: "task-1",
        HARBORMASTER_STATE_DIR: STATE,
        HARBORMASTER_SOCKET: "/state/harbormaster.sock",
        HARBORMASTER_CLI: CLI,
      });
      if (session && "sessionId" in session) {
        // A learned id (Codex) is only known for a session it reopens; a
        // new or forked one reports its own from the session-start hook.
        const placeholder =
          adapter.capabilities.sessionId === "learned" &&
          (session.mode === "new" || session.mode === "fork");
        expect(built.env.HARBORMASTER_SESSION_ID).toBe(
          placeholder ? undefined : session.sessionId,
        );
      }
      // The prompt reaches the program exactly once.
      expect(built.args.filter((arg) => arg.includes("do it"))).toHaveLength(1);
    },
  );

  it("never offers the CLI or tools without a CLI path", () => {
    const bare = subject.make({});
    const built = spec(bare, MODES.new);
    expect(built.env.HARBORMASTER_CLI).toBeUndefined();
    expect(built.env.HARBORMASTER_MCP_SERVER).toBeUndefined();
    expect(built.args).not.toContain("--mcp-config");
    expect(built.args).not.toContain("--settings");
    expect(built.args).not.toContain("--plugin-dir");
    expect(built.prepare).toBeUndefined();
    expect(built.args.join(" ")).not.toMatch(/hooks\.|mcp_servers\./);
  });

  it("defuses prompts that look like options or attachments", () => {
    for (const prompt of [
      "-rf --help",
      "--model evil",
      "@secret.txt",
      "a\nb",
    ]) {
      const built = spec(adapter, MODES.new, { initialPrompt: prompt });
      const last = built.args.at(-1) ?? "";
      expect(last.trim()).toBe(prompt.trim());
      if (subject.defuse === "double-dash") {
        expect(built.args.at(-2)).toBe("--");
      }
    }
    // No prompt = no positional at all (and no dangling `--`).
    const none = spec(adapter, MODES.resume, { initialPrompt: "  " });
    expect(none.args.at(-1)).not.toBe("--");
  });

  it("never puts an argument near the exec-kill limit on the command line; a long prompt travels as a file", () => {
    // A managed Mac SIGKILLs interpreter + script launches with a 943+
    // char argument (MAX_LAUNCH_ARG_CHARS): every mode, every option, a
    // 10 KB prompt and a deep workspace path stay under the limit.
    const prompt = `Review the PR. ${"Context line. ".repeat(800)}`;
    const deep = {
      taskId: "task-1",
      workspacePath: `${WORK}/${"nested-folder/".repeat(20)}`,
      stateDir: `${STATE}/${"state-folder/".repeat(10)}`,
      initialPrompt: prompt,
      permissions: "bypass" as const,
    };
    for (const session of Object.values(MODES)) {
      const built = subject
        .make({ cliPath: "/opt/hm/bin/harbormaster" })
        .buildLaunchSpec({ ...deep, session });
      for (const arg of built.args) {
        expect(arg.length, arg.slice(0, 80)).toBeLessThan(MAX_LAUNCH_ARG_CHARS);
      }
      expect(built.promptFile?.text).toBe(prompt);
      expect(built.promptFile?.path).toBe(
        promptFilePath(deep.stateDir, deep.taskId),
      );
      expect(built.args.join(" ")).toContain(built.promptFile?.path ?? "?");
    }
    // A long prompt that starts with a skill / command (the composer's `/`
    // menu) keeps it first in the message where the agent is known to run
    // one it starts with; elsewhere the whole prompt travels as the file.
    for (const command of ["/review", "/caveman:caveman", "$plannotator"]) {
      const commanded = subject
        .make({ cliPath: "/opt/hm/bin/harbormaster" })
        .buildLaunchSpec({
          ...deep,
          initialPrompt: `${command} ${prompt}`,
          session: MODES.new,
        });
      if (subject.keepsLeadingCommand) {
        expect(commanded.args.at(-1)).toBe(
          `${command} Read the file ${promptFilePath(deep.stateDir, deep.taskId)} and follow it as your task brief.`,
        );
        expect(commanded.promptFile?.text).toBe(prompt.trim());
      } else {
        expect(commanded.promptFile?.text).toBe(`${command} ${prompt}`);
        expect(commanded.args.join(" ")).not.toContain(command);
      }
    }
    // A short prompt stays inline, with no file.
    const short = spec(adapter, MODES.new, { initialPrompt: "Fix the bug" });
    expect(short.promptFile).toBeUndefined();
    expect(short.args.at(-1)).toBe("Fix the bug");
  });

  it("bypasses permissions only when the launch says so", () => {
    const bypass = spec(adapter, MODES.new, { permissions: "bypass" });
    const normal = spec(adapter, MODES.new, { permissions: "default" });
    const omitted = spec(adapter, MODES.new);
    expect(normal.args).toEqual(omitted.args);
    expect(normal.args).not.toContain("--dangerously-skip-permissions");
    if (subject.name === "claude-code") {
      expect(bypass.args).toContain("--dangerously-skip-permissions");
    } else if (subject.name === "cursor") {
      expect(bypass.args).toContain("-f");
      expect(normal.args).not.toContain("-f");
    } else if (subject.name === "codex") {
      expect(bypass.args).toContain(
        "--dangerously-bypass-approvals-and-sandbox",
      );
      expect(normal.args).not.toContain(
        "--dangerously-bypass-approvals-and-sandbox",
      );
    } else {
      // No permission system: the flag changes nothing.
      expect(bypass.args).toEqual(normal.args);
    }
  });

  it("declares messaging capabilities consistent with its inbox glue", () => {
    const { receive, steer, followUp, images } = adapter.messaging;
    if (!receive) {
      expect({ steer, followUp, images }).toEqual({
        steer: false,
        followUp: false,
        images: false,
      });
    } else {
      expect(steer || followUp).toBe(true);
    }
    const built = spec(adapter, MODES.new);
    const settings = flagValue(built.args, "--settings");
    if (settings) {
      // Hook-based glue: a hook per supported mode, nothing more.
      const hooks = (JSON.parse(settings) as { hooks: Record<string, unknown> })
        .hooks;
      expect("PostToolUse" in hooks).toBe(steer);
      expect("Stop" in hooks).toBe(followUp);
    }
    const overrides = built.args.filter((arg) => arg.startsWith("hooks."));
    if (overrides.length > 0) {
      // Codex: steer rides PostToolUse, catch-up UserPromptSubmit; follow-up
      // and idle wake-up go through its deliver command (`codex queue`).
      expect(
        overrides.some((arg) => arg.startsWith("hooks.PostToolUse=")),
      ).toBe(steer);
      expect(Boolean(adapter.deliverCommand?.("followUp", SESSION, "hi"))).toBe(
        followUp,
      );
    }
    if (built.prepare) {
      // Cursor: hooks in the plugin dir; steer would ride postToolUse's
      // context, which Cursor's model ignores (C4): postToolUse only
      // reports the tool boundary, stop carries the follow-up.
      const hooks = JSON.parse(
        built.prepare.files["hooks/hooks.json"] ?? "{}",
      ) as { hooks: Record<string, Array<{ command: string }>> };
      expect(hooks.hooks.stop?.[0]?.command).toMatch(/--event stop$/);
      expect(followUp).toBe(true);
      expect(steer).toBe(false);
    }
    if (subject.name === "custom") expect(receive).toBe(false);
    else expect(receive).toBe(true);
  });

  it("reads session usage (built-ins) or declares none (custom), never throwing on a missing file", async () => {
    // docs/costs.md: a harness without a reader makes usage `unavailable`.
    if (subject.name === "custom") {
      expect(adapter.readSessionUsage).toBeUndefined();
      return;
    }
    expect(adapter.readSessionUsage).toBeTypeOf("function");
    await expect(
      adapter.readSessionUsage?.("/nonexistent/session.jsonl"),
    ).resolves.toBeUndefined();
  });

  it("never throws from its model catalog, even when the source fails", async () => {
    const failing = subject.make({ cliPath: CLI, models: failingModels });
    const catalog = await failing.listModels();
    expect(catalog.harness).toBe(failing.id);
    expect(catalog.label).toBe(failing.label);
    expect(Array.isArray(catalog.models)).toBe(true);
    await expect(failing.defaults()).resolves.toBeTypeOf("object");
    const real = await adapter.listModels();
    expect(Array.isArray(real.models)).toBe(true);
  });
});

// --- process level -------------------------------------------------------

let root: string;
let fakeCli: string;
let fakeHarbormaster: string;
const saved: Record<string, string | undefined> = {};

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "harbormaster-contract-"));
  // A stand-in `harbormaster`: answers the inbox hook like the real CLI does.
  fakeHarbormaster = join(root, "harbor master");
  writeFileSync(
    fakeHarbormaster,
    `#!/bin/sh\nprintf '{"decision":"block","reason":"inbox for %s (%s)"}' "$HARBORMASTER_TASK_ID" "$*"\n`,
  );
  chmodSync(fakeHarbormaster, 0o755);
  // The fake agent: echoes argv/env, emits OSC 7501, runs the Stop hook.
  fakeCli = join(root, "fake-agent.mjs");
  writeFileSync(
    fakeCli,
    String.raw`#!/usr/bin/env node
import { execSync } from "node:child_process";
const args = process.argv.slice(2);
let hook = null;
const at = args.indexOf("--settings");
if (at !== -1) {
  const command = JSON.parse(args[at + 1]).hooks.Stop[0].hooks[0].command;
  hook = JSON.parse(execSync(command, { shell: "/bin/sh", encoding: "utf8" }));
}
// Cursor: --plugin-dir <dir> with hooks/hooks.json (the launcher wrote it)
const plugin = args.indexOf("--plugin-dir");
if (plugin !== -1) {
  const { readFileSync } = await import("node:fs");
  const hooks = JSON.parse(readFileSync(args[plugin + 1] + "/hooks/hooks.json", "utf8"));
  hook = JSON.parse(execSync(hooks.hooks.stop[0].command, { shell: "/bin/sh", encoding: "utf8", input: "{}" }));
}
// Codex: -c hooks.Stop=[{hooks=[{type="command",command=<TOML literal>,…}]}]
const stop = args.find((arg) => arg.startsWith("hooks.Stop="));
if (stop) {
  const command = /command='''(.*?)'''/.exec(stop)[1];
  hook = JSON.parse(execSync(command, { shell: "/bin/sh", encoding: "utf8", input: "{}" }));
}
const env = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => key.startsWith("HARBORMASTER")),
);
process.stdout.write("\x1b]7501;state=working\x07");
process.stdout.write(JSON.stringify({ args, cwd: process.cwd(), env, hook }));
process.stdout.write("\x1b]7501;state=blocked:kind=question\x07");
`,
  );
  chmodSync(fakeCli, 0o755);
  for (const key of [
    "HARBORMASTER_PI_COMMAND",
    "HARBORMASTER_CLAUDE_COMMAND",
    "HARBORMASTER_CODEX_COMMAND",
    "HARBORMASTER_CURSOR_COMMAND",
  ]) {
    saved[key] = process.env[key];
    process.env[key] = fakeCli;
  }
});

afterAll(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe.each(SUBJECTS)("agent contract (process): $name", (subject) => {
  it("argv, env and the 7501 reports survive a real exec; hooks run", async () => {
    const adapter = subject.make({
      cliPath: fakeHarbormaster,
      command: fakeCli,
    });
    const prompt = "-n 'quoted' $HOME `x` @file\nline two";
    const built = adapter.buildLaunchSpec({
      taskId: "task-9",
      workspacePath: root,
      stateDir: root,
      session: { mode: "new", sessionId: SESSION },
      initialPrompt: prompt,
      permissions: "bypass",
    });
    expect(built.command).toBe(fakeCli);
    // The launcher's part (the app's pty layer): materialize `prepare`.
    if (built.prepare) {
      for (const [relative, text] of Object.entries(built.prepare.files)) {
        const path = join(built.prepare.dir, relative);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, text);
      }
    }
    const { stdout } = await execFileAsync(built.command, built.args, {
      cwd: built.cwd,
      env: { PATH: process.env.PATH, ...built.env },
    });
    const parsed = new ProgramStatusParser().feed(stdout);
    expect(parsed.reports.map((report) => report.state)).toEqual([
      "working",
      "blocked",
    ]);
    const echoed = JSON.parse(parsed.output) as {
      args: string[];
      env: Record<string, string>;
      hook: { decision: string; reason: string } | null;
    };
    expect(echoed.args).toEqual(built.args);
    expect(echoed.args.at(-1)?.trim()).toBe(prompt.trim());
    expect(echoed.env.HARBORMASTER_TASK_ID).toBe("task-9");
    if (adapter.messaging.followUp && subject.name === "claude-code") {
      expect(echoed.hook).toEqual({
        decision: "block",
        reason: "inbox for task-9 (hook inbox --mode follow-up)",
      });
    } else if (subject.name === "cursor") {
      // hooks/hooks.json carried the shell-quoted path with its space.
      expect(echoed.hook).toEqual({
        decision: "block",
        reason: "inbox for task-9 (hook cursor --event stop)",
      });
    } else if (subject.name === "codex") {
      // The TOML literal carried the shell-quoted path with its space.
      expect(echoed.hook).toEqual({
        decision: "block",
        reason: "inbox for task-9 (hook codex --event stop)",
      });
    } else {
      expect(echoed.hook).toBeNull();
    }
  });
});
