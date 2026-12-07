import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BREW_UPDATE_ARGS,
  BREW_UPGRADE_ARGS,
  type BrewRun,
  brewErrorLine,
  installUpdate,
  NOT_REPLACED_ERROR,
  spawnBrew,
} from "../src/main/update-install";

const ok: BrewRun = { code: 0, output: "" };

describe("installUpdate", () => {
  it("runs brew update, then the cask upgrade, and succeeds once the installed app changed", async () => {
    const run = vi.fn(async (_args: string[]) => ok);
    const result = await installUpdate({ run, replaced: () => true });
    expect(result).toEqual({ ok: true });
    expect(run.mock.calls.map(([args]) => args)).toEqual([
      ["update"],
      ["upgrade", "--cask", "harbormaster"],
    ]);
    expect(BREW_UPDATE_ARGS).toEqual(["update"]);
    expect(BREW_UPGRADE_ARGS).toEqual(["upgrade", "--cask", "harbormaster"]);
  });

  it("reports brew's error line when the upgrade fails, and does not consult the bundle", async () => {
    const replaced = vi.fn(() => true);
    const result = await installUpdate({
      run: async (args) =>
        args[0] === "upgrade"
          ? {
              code: 1,
              output:
                "==> Upgrading harbormaster\nError: Download failed on Cask 'harbormaster'\n==> Purging files\n",
            }
          : ok,
      replaced,
    });
    expect(result).toEqual({
      ok: false,
      error: "Error: Download failed on Cask 'harbormaster'",
    });
    expect(replaced).not.toHaveBeenCalled();
  });

  it("still upgrades when brew update fails, and fails if nothing was installed, quoting brew update", async () => {
    const run = vi.fn(async (args: string[]) =>
      args[0] === "update"
        ? {
            code: 1,
            output: "Error: Fetching /opt/homebrew/Library/Taps/x failed!",
          }
        : {
            code: 0,
            output:
              "Warning: Not upgrading harbormaster, the latest version is already installed",
          },
    );
    const result = await installUpdate({ run, replaced: () => false });
    expect(run).toHaveBeenCalledTimes(2);
    expect(result).toEqual({
      ok: false,
      error: `${NOT_REPLACED_ERROR} brew update said: Error: Fetching /opt/homebrew/Library/Taps/x failed!`,
    });
  });

  it("fails without a reason from brew update when that succeeded", async () => {
    const result = await installUpdate({
      run: async () => ok,
      replaced: () => false,
    });
    expect(result).toEqual({ ok: false, error: NOT_REPLACED_ERROR });
  });
});

describe("brewErrorLine", () => {
  it("prefers the last Error: line, else the last line, and caps its length", () => {
    expect(brewErrorLine("a\nError: one\nb\nError: two\nc\n")).toBe(
      "Error: two",
    );
    expect(brewErrorLine("first\r\nlast\r\n\r\n")).toBe("last");
    expect(brewErrorLine("  \n")).toBeUndefined();
    expect(brewErrorLine(`Error: ${"x".repeat(500)}`)).toHaveLength(301);
  });
});

describe("spawnBrew", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  function scratch(): string {
    dir ??= mkdtempSync(path.join(tmpdir(), "hm-brew-"));
    return dir;
  }

  function script(body: string): string {
    const file = path.join(scratch(), "brew");
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
    return file;
  }

  it("passes args, logs stdout and stderr to the file and returns this run's part, gives no stdin, and sets Homebrew's quiet env", async () => {
    const brew = script(
      'echo "args: $*"; echo "auto: $HOMEBREW_NO_AUTO_UPDATE" >&2; read line && echo "got stdin"; exit 3',
    );
    const log = path.join(scratch(), "logs", "brew-update.log");
    await spawnBrew(brew, ["update"], log);
    const result = await spawnBrew(
      brew,
      ["upgrade", "--cask", "harbormaster"],
      log,
    );
    expect(result.code).toBe(3);
    expect(result.output).toBe("args: upgrade --cask harbormaster\nauto: 1\n");
    const written = readFileSync(log, "utf8");
    expect(written).toContain("args: update\n");
    expect(written).toMatch(/\] \$ .*brew upgrade --cask harbormaster\n/);
    expect(written).not.toContain("got stdin");
  });

  it("reports a missing brew and a timed-out one as failures", async () => {
    const log = path.join(scratch(), "brew-update.log");
    const missing = await spawnBrew("/nonexistent/brew", ["update"], log);
    expect(missing).toEqual({
      code: null,
      output: "Error: Homebrew (/nonexistent/brew) was not found.",
    });
    const pidFile = path.join(scratch(), "sleep.pid");
    const brew = script(`sleep 30 & echo $! > '${pidFile}'; wait`);
    const stuck = await spawnBrew(brew, ["update"], log, 300);
    expect(stuck.code).toBeNull();
    expect(brewErrorLine(stuck.output)).toBe(
      `Error: ${brew} update timed out after 0s.`,
    );
    const sleepPid = Number(readFileSync(pidFile, "utf8"));
    const alive = (): boolean => {
      try {
        process.kill(sleepPid, 0);
        return true;
      } catch {
        return false;
      }
    };
    await vi.waitFor(() => expect(alive()).toBe(false), { timeout: 2_000 });
  });
});
