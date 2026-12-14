import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { LocalOnboardingProbeAccess } from "../src/access/local-onboarding-probe-access.js";
import { agentCheck } from "../src/engines/doctor.js";
import { harnessLaunchCommand } from "../src/harness/descriptor.js";
import {
  createHarnessRegistry,
  desktopAgentCommands,
} from "../src/harness/registry.js";
import { probeAgentCommand } from "../src/manager/agent-probe.js";

let systemRoot: string;
let home: string;

beforeEach(() => {
  systemRoot = mkdtempSync(join(tmpdir(), "hm-agents-"));
  home = join(systemRoot, "User Home");
});

afterEach(() => rmSync(systemRoot, { recursive: true, force: true }));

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
  const env = discover("darwin");
  const probes = new LocalOnboardingProbeAccess({ env });
  probes.runVersion = async () => ({
    ok: true,
    output: "",
    notFound: false,
    timedOut: false,
  });
  const registry = createHarnessRegistry();
  for (const [id, path, command] of [
    ["claude-code", claude, "claude"],
    ["codex", codex, "codex"],
  ] as const) {
    const adapter = registry.resolve(id);
    const probe = await probeAgentCommand(adapter.descriptor, probes);
    expect(probe.path).toBe(path);
    expect(harnessLaunchCommand(adapter, env)).toBe(path);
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
  expect(discover("darwin").HARBORMASTER_CODEX_COMMAND).toBe(binary);
});

it("uses Linux desktop locations and respects the XDG config root", () => {
  const codex = install(join(systemRoot, "usr/lib/chatgpt/resources/codex"));
  const claude = install(
    join(home, ".config/Claude/claude-code/2.1.346/claude"),
  );
  expect(discover("linux")).toEqual({
    HARBORMASTER_CODEX_COMMAND: codex,
    HARBORMASTER_CLAUDE_COMMAND: claude,
  });
  const config = join(home, "settings");
  const other = install(join(config, "Claude/claude-code/2.1.345/claude"));
  expect(
    discover("linux", { XDG_CONFIG_HOME: config }).HARBORMASTER_CLAUDE_COMMAND,
  ).toBe(other);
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
      HARBORMASTER_CLAUDE_COMMAND: claude,
      HARBORMASTER_CURSOR_COMMAND: cursor,
      HARBORMASTER_PI_COMMAND: pi,
      HARBORMASTER_PI_LIST_MODELS_COMMAND: pi,
    });
    const custom = join(home, "custom");
    const managed = install(join(custom, "bin/pi"));
    const result = discover(platform, {
      PI_CODING_AGENT_DIR: custom,
      HARBORMASTER_PI_LIST_MODELS_COMMAND: "/models",
    });
    expect(result.HARBORMASTER_PI_COMMAND).toBe(managed);
    expect(result.HARBORMASTER_PI_LIST_MODELS_COMMAND).toBeUndefined();
  },
);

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
