import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LocalOnboardingProbeAccess } from "../src/access/local-onboarding-probe-access.js";
import { agentCheck } from "../src/engines/doctor.js";
import { harnessLaunchCommand } from "../src/harness/descriptor.js";
import {
  createHarnessRegistry,
  desktopAgentCommands,
} from "../src/harness/registry.js";
import { createCore } from "../src/index.js";
import { probeAgentCommand } from "../src/manager/agent-probe.js";
import { setProcessRunner } from "../src/utilities/run.js";

let systemRoot: string;
let home: string;

beforeEach(() => {
  systemRoot = mkdtempSync(join(tmpdir(), "hm-agents-"));
  home = join(systemRoot, "User Home");
});

afterEach(() => {
  setProcessRunner(undefined);
  vi.unstubAllEnvs();
  rmSync(systemRoot, { recursive: true, force: true });
});

function install(path: string, mode = 0o755) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "", { mode });
  return path;
}

function discover(platform: NodeJS.Platform, env: NodeJS.ProcessEnv = {}) {
  return desktopAgentCommands(env, { platform, home, systemRoot });
}

it("resolves macOS desktop binaries for both the version probe and the launch", async () => {
  const codex = install(
    join(
      systemRoot,
      "Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
    ),
  );
  const root = join(home, "Library/Application Support/Claude/claude-code");
  const binary = "claude.app/Contents/MacOS/claude";
  install(join(root, "2.1.9", binary));
  const claude = install(join(root, "2.1.346", binary));
  install(join(root, "2.1.347", binary), 0o644);
  install(join(root, "2.1.348.partial", binary));
  const registry = createHarnessRegistry({
    discoveredCommands: discover("darwin"),
  });
  const probes = new LocalOnboardingProbeAccess({ env: {} });
  probes.runVersion = async () => ({
    ok: true,
    output: "",
    notFound: false,
    timedOut: false,
  });
  for (const [id, path, command] of [
    ["claude-code", claude, "claude"],
    ["codex", codex, "codex"],
  ] as const) {
    const adapter = registry.resolve(id);
    const probe = await probeAgentCommand(adapter.descriptor, probes);
    expect(probe.path).toBe(path);
    expect(harnessLaunchCommand(adapter, {})).toBe(path);
    expect(
      agentCheck({ descriptor: adapter.descriptor, probe, isDefault: false })
        .agentCommand,
    ).toBe(command);
  }
  expect(discover("linux")).toEqual({});
});

it("finds the earlier Codex desktop layout in user Applications", () => {
  const binary = install(
    join(home, "Applications/Codex.app/Contents/Resources/codex"),
  );
  expect(discover("darwin").codex).toBe(binary);
});

it("uses Linux desktop locations and respects the XDG config root", () => {
  const codex = install(join(systemRoot, "usr/lib/chatgpt/resources/codex"));
  const claude = install(
    join(home, ".config/Claude/claude-code/2.1.346/claude"),
  );
  expect(discover("linux")).toEqual({
    codex,
    "claude-code": claude,
  });
  const config = join(home, "settings");
  const other = install(join(config, "Claude/claude-code/2.1.345/claude"));
  expect(discover("linux", { XDG_CONFIG_HOME: config })["claude-code"]).toBe(
    other,
  );
  expect(discover("darwin")).toEqual({});
  expect(discover("win32")).toEqual({});
});

it.each(["darwin", "linux"] as const)(
  "uses managed installs without bin links on %s",
  (platform) => {
    const claude = install(join(home, ".local/share/claude/versions/2.1.346"));
    const versions = join(home, ".local/share/cursor-agent/versions");
    install(join(versions, "2026.09.01-abc1234/cursor-agent"));
    const cursor = install(join(versions, "2026.12.10-bbb5732/cursor-agent"));
    install(join(versions, ".tmp-2026.12.11-abc1234/cursor-agent"));
    const pi = install(join(home, ".pi/agent/bin/pi"));
    const bin = join(home, "bin");
    install(join(bin, "agent"));
    expect(discover(platform, { PATH: bin })).toEqual({
      "claude-code": claude,
      cursor,
      pi,
    });
    const custom = join(home, "custom");
    const managed = install(join(custom, "bin/pi"));
    expect(discover(platform, { PI_CODING_AGENT_DIR: custom }).pi).toBe(
      managed,
    );
  },
);

it("keeps discovered commands local to one registry, out of task environments and other registries", () => {
  const commands = {
    "claude-code": install(join(home, ".local/share/claude/versions/2.1.346")),
    cursor: install(
      join(
        home,
        ".local/share/cursor-agent/versions/2026.12.10-bbb5732/cursor-agent",
      ),
    ),
    pi: install(join(home, ".pi/agent/bin/pi")),
    codex: install(join(systemRoot, "usr/lib/chatgpt/resources/codex")),
  };
  vi.stubEnv("PATH", "");
  const plain = createHarnessRegistry();
  for (const adapter of plain.list()) {
    for (const name of adapter.descriptor.commandEnv)
      vi.stubEnv(name, undefined);
  }
  vi.stubEnv("HARBORMASTER_PI_LIST_MODELS_COMMAND", undefined);
  const registry = createHarnessRegistry({
    discoveredCommands: discover("linux", process.env),
  });
  const input = { taskId: "task", workspacePath: home, stateDir: systemRoot };
  for (const [id, path] of Object.entries(commands)) {
    const adapter = registry.resolve(id);
    const spec = adapter.buildLaunchSpec(input);
    expect(spec.command).toBe(path);
    expect(Object.values(spec.env)).not.toContain(path);
    expect(plain.resolve(id).buildLaunchSpec(input).command).toBe(
      adapter.command,
    );
    for (const name of adapter.descriptor.commandEnv) {
      expect(process.env[name]).toBeUndefined();
      expect(harnessLaunchCommand(adapter, { [name]: "/explicit" })).toBe(
        "/explicit",
      );
    }
  }
  expect(
    registry.resolve("codex").deliverCommand?.("wakeIdle", "id", "hi")?.command,
  ).toBe(commands.codex);
  expect(process.env.HARBORMASTER_PI_LIST_MODELS_COMMAND).toBeUndefined();
});

it("uses registry commands for model lists and Claude review probes without exporting them", async () => {
  const calls: string[][] = [];
  setProcessRunner(async ({ command, args }) => {
    calls.push([command, ...args]);
    return { stdout: "", stderr: "" };
  });
  const discoveredCommands = {
    pi: "/local/pi",
    cursor: "/local/cursor-agent",
    "claude-code": "/local/claude",
  };
  for (const adapter of createHarnessRegistry().list()) {
    for (const name of adapter.descriptor.commandEnv)
      vi.stubEnv(name, undefined);
  }
  vi.stubEnv("HARBORMASTER_PI_LIST_MODELS_COMMAND", undefined);
  const harnesses = createHarnessRegistry({ discoveredCommands });
  const core = createCore({ stateDir: systemRoot, harnesses });
  try {
    await core.commands.listModels();
    await core.commands.reviewSupport();
    expect(calls).toContainEqual(["/local/pi", "--list-models"]);
    expect(calls).toContainEqual(["/local/cursor-agent", "--list-models"]);
    expect(calls).toContainEqual(["/local/claude", "plugin", "list", "--json"]);
    expect(calls).toContainEqual(["/local/claude", "--version"]);
    vi.stubEnv("HARBORMASTER_PI_LIST_MODELS_COMMAND", "/explicit/models");
    await createHarnessRegistry({ discoveredCommands })
      .resolve("pi")
      .listModels();
    expect(calls).toContainEqual(["/explicit/models", "--list-models"]);
  } finally {
    core.close();
  }
});

it("keeps PATH commands and explicit overrides ahead of managed installs", () => {
  install(join(home, ".local/share/claude/versions/2.1.346"));
  install(
    join(
      home,
      ".local/share/cursor-agent/versions/2026.12.10-bbb5732/cursor-agent",
    ),
  );
  install(join(home, ".pi/agent/bin/pi"));
  install(join(systemRoot, "usr/lib/chatgpt/resources/codex"));
  const bin = join(home, "bin");
  for (const name of ["claude", "cursor-agent", "pi", "codex"])
    install(join(bin, name));
  expect(discover("linux", { PATH: bin })).toEqual({});
  const env = {
    HARBORMASTER_CLAUDE_CODE_COMMAND: "/override/claude",
    HARBORMASTER_CURSOR_COMMAND: "/override/cursor",
    HARBORMASTER_PI_COMMAND: "/override/pi",
    HARBORMASTER_CODEX_COMMAND: "/override/codex",
  };
  expect(discover("linux", env)).toEqual({});
  expect(
    discover("linux", {
      ...env,
      HARBORMASTER_CLAUDE_CODE_COMMAND: "",
      HARBORMASTER_CLAUDE_COMMAND: "/legacy",
    }),
  ).toEqual({});
});
