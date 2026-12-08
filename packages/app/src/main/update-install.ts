// The update card's "Install and restart": the Homebrew upgrade, then a
// check that the installed app really changed (app-bundle-guard.ts) before
// main relaunches into it.
import { spawn } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
} from "node:fs";
import { dirname } from "node:path";

export const BREW_UPDATE_ARGS = ["update"];
export const BREW_UPGRADE_ARGS = ["upgrade", "--cask", "harbormaster"];
export const BREW_TIMEOUT_MS = 10 * 60 * 1000;
const OUTPUT_TAIL_CHARS = 16_384;
const ERROR_MAX_CHARS = 300;

export type InstallOutcome = { ok: true } | { ok: false; error: string };

/** `restarting: false`: installed, but agents were mid-turn, so the restart is the user's call. */
export type UpdateInstallResult =
  | { ok: true; restarting: boolean }
  | { ok: false; error: string };

export interface BrewRun {
  /** Exit code, or `null` when brew could not start, was killed, or timed out. */
  code: number | null;
  output: string;
}

export const NOT_REPLACED_ERROR =
  "Homebrew finished without installing a new version. The cask may not be published yet; try again in a few minutes.";

/** The line of brew's output worth showing: its last `Error:` line, else its last line. */
export function brewErrorLine(output: string): string | undefined {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const line =
    [...lines].reverse().find((candidate) => /^Error:/i.test(candidate)) ??
    lines.at(-1);
  if (!line) return undefined;
  return line.length <= ERROR_MAX_CHARS
    ? line
    : `${line.slice(0, ERROR_MAX_CHARS)}…`;
}

/**
 * `brew update` first, like the copyable command: Homebrew refreshes taps at
 * most daily on its own, so a bare upgrade right after a release can find
 * nothing to do. Its failure alone is not fatal (an unrelated broken tap
 * fails it too); the upgrade and the bundle check decide.
 */
export async function installUpdate(deps: {
  run: (args: string[]) => Promise<BrewRun>;
  replaced: () => boolean;
}): Promise<InstallOutcome> {
  const update = await deps.run(BREW_UPDATE_ARGS);
  const upgrade = await deps.run(BREW_UPGRADE_ARGS);
  if (upgrade.code !== 0) {
    return {
      ok: false,
      error: brewErrorLine(upgrade.output) ?? "brew upgrade failed.",
    };
  }
  if (deps.replaced()) return { ok: true };
  const updateError =
    update.code === 0 ? undefined : brewErrorLine(update.output);
  return {
    ok: false,
    error: updateError
      ? `${NOT_REPLACED_ERROR} brew update said: ${updateError}`
      : NOT_REPLACED_ERROR,
  };
}

function readFrom(path: string, offset: number): string {
  try {
    return readFileSync(path)
      .subarray(offset)
      .toString()
      .slice(-OUTPUT_TAIL_CHARS);
  } catch {
    return "";
  }
}

/**
 * Runs `command args` with no stdin, so a brew prompt fails instead of
 * hanging, and its output appended to `logPath` rather than piped: brew
 * outlives an app quit mid-install, and a closed pipe would abort it
 * halfway through swapping the app bundle.
 */
export function spawnBrew(
  command: string,
  args: string[],
  logPath: string,
  timeoutMs = BREW_TIMEOUT_MS,
): Promise<BrewRun> {
  return new Promise((resolve) => {
    mkdirSync(dirname(logPath), { recursive: true });
    appendFileSync(
      logPath,
      `[${new Date().toISOString()}] $ ${command} ${args.join(" ")}\n`,
    );
    const offset = statSync(logPath).size;
    const fd = openSync(logPath, "a");
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, {
        stdio: ["ignore", fd, fd],
        detached: true,
        env: {
          ...process.env,
          HOMEBREW_NO_AUTO_UPDATE: "1",
          HOMEBREW_NO_ENV_HINTS: "1",
          HOMEBREW_NO_COLOR: "1",
        },
      });
    } finally {
      closeSync(fd);
    }
    // brew's own children (curl, git) would outlive a kill of brew alone.
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid) process.kill(-child.pid, "SIGTERM");
      } catch {}
    }, timeoutMs);
    child.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      resolve({
        code: null,
        output:
          error.code === "ENOENT"
            ? `Error: Homebrew (${command}) was not found.`
            : `Error: ${error.message}`,
      });
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      const output = readFrom(logPath, offset);
      const run = `${command} ${args.join(" ")}`;
      if (timedOut) {
        resolve({
          code: null,
          output: `${output}\nError: ${run} timed out after ${Math.round(timeoutMs / 1000)}s.`,
        });
      } else if (signal) {
        resolve({
          code: null,
          output: `${output}\nError: ${run} stopped (${signal}).`,
        });
      } else {
        resolve({ code, output });
      }
    });
  });
}
