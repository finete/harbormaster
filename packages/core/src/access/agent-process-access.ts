// Resource Access: agents running on this machine outside Harbormaster's
// ptys (docs/import.md F3, F6). `ps` for the process table, ONE batched
// `lsof -a -d cwd -p <pids> -Fpn` for their folders, and Claude Code's own
// registry (`<claude config>/sessions/<pid>.json`) for the exact session of
// each Claude process. Codex threads come from their writer locks (R5, F16):
// ONE `lsof +d <codex home>/thread-writer-locks -Fpn`, every held
// `<threadId>.lock` is a session-exact entry (`host: "app-server"` when the
// holder is `codex app-server`). The parsing is pure and unit-tested on
// recorded output (tests/fixtures/import/processes/, …/codex-locks/); only
// `listRunningAgents` / `alivePids` do I/O, through an injectable runner.

import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type {
  ImportProcessAccess,
  RunningAgentProcess,
} from "../contracts/import.js";
import { type RunOutcome, runOutcome } from "../utilities/run.js";
import {
  type ImportReaderOptions,
  readerEnv,
  readerHome,
} from "./import-reader-common.js";

/** One `ps -axo pid=,lstart=,comm=,args=` line. */
export interface PsRow {
  pid: number;
  /** Process start, epoch ms (`lstart` is local time). */
  startedAtMs: number;
  /** `comm` and `args` of the line, whitespace-split (`comm` is cut at 16 characters by the OS). */
  tokens: string[];
}

const PS_LINE =
  /^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.*)$/;

/** Parse `ps -axo pid=,lstart=,comm=,args=` output; unparseable lines are skipped. */
export function parsePs(text: string): PsRow[] {
  const rows: PsRow[] = [];
  for (const line of text.split("\n")) {
    const match = PS_LINE.exec(line);
    if (!match) continue;
    const startedAtMs = Date.parse((match[2] as string).replace(/\s+/g, " "));
    rows.push({
      pid: Number(match[1]),
      startedAtMs: Number.isNaN(startedAtMs) ? 0 : startedAtMs,
      tokens: (match[3] as string).trim().split(/\s+/),
    });
  }
  return rows;
}

const basename = (path: string | undefined): string =>
  (path ?? "").split("/").at(-1) ?? "";

/**
 * Which harness an interactive agent process belongs to (docs/import.md F6),
 * or `undefined`. `tokens` = `comm` then the argument vector:
 * - Pi rewrites its process title: `comm` is `pi`.
 * - Claude Code: the executable is named `claude` (a bare `claude` or an
 *   installed path such as `~/.local/bin/claude`).
 * - Codex: the vendor binary `…/bin/codex`, never `codex app-server` (the
 *   desktop/IDE daemon) or the other non-interactive subcommands.
 * - Cursor: the `agent` launcher running `cursor-agent/versions/<v>/index.js`,
 *   never its `worker-server` child.
 */
export function classifyAgentProcess(
  tokens: readonly string[],
): string | undefined {
  const [comm, argv0, ...rest] = tokens;
  const args = [argv0, ...rest].filter((value): value is string => !!value);
  if (comm === "pi" && (!argv0 || basename(argv0) === "pi")) return "pi";
  if (basename(argv0 ?? comm) === "claude") return "claude-code";
  if (
    basename(argv0) === "codex" &&
    !args.some((arg) => arg === "app-server" || arg === "mcp-server") &&
    !["exec", "login", "logout", "mcp", "proto"].includes(
      args.slice(1).find((arg) => !arg.startsWith("-")) ?? "",
    )
  ) {
    return "codex";
  }
  if (
    args.some((arg) => /cursor-agent\/versions\/[^/]+\/index\.js$/.test(arg)) &&
    !args.includes("worker-server")
  ) {
    return "cursor";
  }
  return undefined;
}

/** Parse `lsof -a -d cwd -p … -Fpn` output (`p<pid>` then `fcwd` then `n<path>`) into pid → cwd. */
export function parseLsofCwds(text: string): Map<number, string> {
  const cwds = new Map<number, string>();
  let pid: number | undefined;
  for (const line of text.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid !== undefined && !cwds.has(pid)) {
      cwds.set(pid, line.slice(1));
    }
  }
  return cwds;
}

/** One open Codex thread lock: the holder and the thread. */
export interface CodexLockHolder {
  pid: number;
  threadId: string;
}

/**
 * Parse `lsof +d <locks dir> -Fpn` output (`p<pid>`, then `f<fd>` / `n<path>`
 * lines per open file) into the held `<threadId>.lock` files. The
 * `.coordination.lock` and anything else is skipped. `undefined` when the
 * text is not lsof's field output (no `p` line at all).
 */
export function parseCodexLockHolders(
  text: string,
): CodexLockHolder[] | undefined {
  const holders = new Map<string, CodexLockHolder>();
  let pid: number | undefined;
  let sawProcess = false;
  for (const line of text.split("\n")) {
    if (line.startsWith("p")) {
      const value = Number(line.slice(1));
      pid = Number.isInteger(value) && value > 0 ? value : undefined;
      sawProcess = true;
    } else if (line.startsWith("n") && pid !== undefined) {
      const name = basename(line.slice(1));
      if (name.endsWith(".lock") && name !== ".coordination.lock") {
        const threadId = name.slice(0, -".lock".length);
        if (threadId) holders.set(`${pid}:${threadId}`, { pid, threadId });
      }
    }
  }
  return sawProcess ? [...holders.values()] : undefined;
}

/** Is this `ps` row `codex app-server …` (the daemon behind the desktop app, an IDE or a TUI)? */
export function isCodexAppServer(row: PsRow | undefined): boolean {
  if (!row) return false;
  const [, argv0, ...rest] = row.tokens;
  return basename(argv0) === "codex" && rest.includes("app-server");
}

/** One `<claude config>/sessions/<pid>.json`. */
export interface ClaudeRegistryEntry {
  pid: number;
  sessionId: string;
  cwd?: string;
  /** Epoch ms the process started (the file's `startedAt`). */
  startedAt: number;
}

/**
 * How far apart a registry file's `startedAt` and the live process's start
 * may be and still be the same process (the file is written a moment after
 * the process starts; a recycled pid starts far later). `procStart` in the
 * file is the same instant in UTC, whereas `ps` prints local time, so the
 * epoch `startedAt` is what is compared.
 */
export const REGISTRY_START_TOLERANCE_MS = 60_000;

/**
 * Combine a process table with the cwds and Claude's registry into the
 * running agents. A Claude registry entry counts only while its pid is a
 * live Claude process started when the file says (a crashed process leaves
 * a stale file); such a process carries its exact `sessionId`, every other
 * agent is folder-level.
 */
export function buildRunningAgents(
  rows: readonly PsRow[],
  cwds: ReadonlyMap<number, string>,
  registry: readonly ClaudeRegistryEntry[],
): RunningAgentProcess[] {
  const byPid = new Map(registry.map((entry) => [entry.pid, entry]));
  const agents: RunningAgentProcess[] = [];
  for (const row of rows) {
    const harness = classifyAgentProcess(row.tokens);
    if (!harness) continue;
    const entry = harness === "claude-code" ? byPid.get(row.pid) : undefined;
    const fresh =
      entry !== undefined &&
      Math.abs(entry.startedAt - row.startedAtMs) <=
        REGISTRY_START_TOLERANCE_MS;
    const cwd = cwds.get(row.pid) ?? (fresh ? entry.cwd : undefined);
    if (!cwd) continue;
    agents.push({
      harness,
      pid: row.pid,
      cwd,
      ...(fresh ? { sessionId: entry.sessionId } : {}),
    });
  }
  return agents;
}

/** Parse one registry file's text. */
export function parseClaudeRegistryEntry(
  text: string,
): ClaudeRegistryEntry | undefined {
  try {
    const data = JSON.parse(text);
    if (
      typeof data?.pid === "number" &&
      typeof data.sessionId === "string" &&
      typeof data.startedAt === "number"
    ) {
      return {
        pid: data.pid,
        sessionId: data.sessionId,
        startedAt: data.startedAt,
        ...(typeof data.cwd === "string" ? { cwd: data.cwd } : {}),
      };
    }
  } catch {}
  return undefined;
}

/** Runs a command and returns its stdout (even from a nonzero exit: `lsof` exits 1 when a pid is gone). */
export type CommandOutput = (
  command: string,
  args: string[],
) => Promise<string>;

/** Runs a command and returns how it ended (the lock scan and `alivePids` must tell "none" from "could not run"). */
export type CommandOutcome = (
  command: string,
  args: string[],
) => Promise<
  Pick<RunOutcome, "stdout" | "notFound" | "timedOut" | "exitCode"> & {
    ok: boolean;
  }
>;

export interface AgentProcessAccessOptions extends ImportReaderOptions {
  /** Claude's config dir (default `$CLAUDE_CONFIG_DIR`, else `<home>/.claude`). */
  claudeConfigDir?: string;
  /** Codex's home (default `$CODEX_HOME`, else `<home>/.codex`); its `thread-writer-locks` dir is scanned. */
  codexHome?: string;
  /** Overrides how `ps` / `lsof` run; tests inject recorded output. */
  output?: CommandOutput;
  /** Overrides how the lock scan and `alivePids` run (default: `output` wrapped as a success, else a real spawn). */
  outcome?: CommandOutcome;
}

const defaultOutput: CommandOutput = async (command, args) =>
  (await runOutcome(command, args, { timeoutMs: 10_000 })).stdout;

export class AgentProcessAccess implements ImportProcessAccess {
  constructor(private readonly options: AgentProcessAccessOptions = {}) {}

  private outcome(): CommandOutcome {
    const { outcome, output } = this.options;
    if (outcome) return outcome;
    if (output) {
      return async (command, args) => ({
        ok: true,
        stdout: await output(command, args),
        notFound: false,
        timedOut: false,
      });
    }
    return (command, args) => runOutcome(command, args, { timeoutMs: 10_000 });
  }

  async listRunningAgents(): Promise<RunningAgentProcess[]> {
    const output = this.options.output ?? defaultOutput;
    const rows = parsePs(
      await output("ps", ["-axo", "pid=,lstart=,comm=,args="]),
    );
    // `ps` always lists at least itself: nothing means it failed or timed
    // out, which must read as "unknown", never as "nothing runs" (I13).
    if (rows.length === 0) throw new Error("ps returned no processes");
    const agents = rows.filter((row) => classifyAgentProcess(row.tokens));
    const locks = await this.codexLocks();
    const pids = [
      ...new Set([
        ...agents.map((row) => row.pid),
        ...locks.map((lock) => lock.pid),
      ]),
    ];
    if (pids.length === 0) return [];
    // One batched lsof for every agent pid and lock holder.
    const lsof = await output("lsof", [
      "-a",
      "-d",
      "cwd",
      "-p",
      pids.join(","),
      "-Fpn",
    ]);
    const registry = await this.claudeRegistry();
    const cwds = parseLsofCwds(lsof);
    const running = buildRunningAgents(agents, cwds, registry);
    const byPid = new Map(rows.map((row) => [row.pid, row]));
    for (const lock of locks) {
      running.push({
        harness: "codex",
        pid: lock.pid,
        // The holder's own folder when lsof gave it (a managed daemon starts
        // in its TUI's folder); "/" otherwise: an exact entry marks its
        // session wherever it is, the folder only decides nothing.
        cwd: cwds.get(lock.pid) ?? "/",
        sessionId: lock.threadId,
        ...(isCodexAppServer(byPid.get(lock.pid))
          ? { host: "app-server" as const }
          : {}),
      });
    }
    return running;
  }

  /**
   * The Codex threads whose writer lock is open (R5, F16). A missing locks
   * dir holds nothing; a failed lsof (not found, timeout, unparseable, an
   * exit status other than lsof's 1) throws: unknown is never "free". lsof
   * exits 1 both with and without matches, so only the output tells.
   */
  private async codexLocks(): Promise<CodexLockHolder[]> {
    const env = readerEnv(this.options);
    const dir = join(
      this.options.codexHome ??
        env.CODEX_HOME ??
        join(readerHome(this.options), ".codex"),
      "thread-writer-locks",
    );
    try {
      await stat(dir);
    } catch {
      return [];
    }
    const result = await this.outcome()("lsof", ["+d", dir, "-Fpn"]);
    if (result.notFound) throw new Error("lsof not found (Codex lock scan)");
    if (result.timedOut) throw new Error("lsof timed out (Codex lock scan)");
    if (result.stdout.trim() === "") {
      if (result.ok || result.exitCode === 1) return [];
      throw new Error(
        `lsof failed (Codex lock scan, exit ${result.exitCode ?? "unknown"})`,
      );
    }
    const holders = parseCodexLockHolders(result.stdout);
    if (!holders) throw new Error("lsof output unreadable (Codex lock scan)");
    return holders;
  }

  async alivePids(pids: readonly number[]): Promise<number[]> {
    if (pids.length === 0) return [];
    const result = await this.outcome()("ps", [
      "-o",
      "pid=",
      "-p",
      pids.join(","),
    ]);
    if (result.notFound) throw new Error("ps not found");
    if (result.timedOut) throw new Error("ps timed out");
    const alive = result.stdout
      .split("\n")
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pids.includes(pid));
    if (alive.length === 0 && !result.ok && result.exitCode !== 1) {
      throw new Error(`ps failed (exit ${result.exitCode ?? "unknown"})`);
    }
    return alive;
  }

  private async claudeRegistry(): Promise<ClaudeRegistryEntry[]> {
    const env = readerEnv(this.options);
    const dir = join(
      this.options.claudeConfigDir ??
        env.CLAUDE_CONFIG_DIR ??
        join(readerHome(this.options), ".claude"),
      "sessions",
    );
    let names: string[];
    try {
      names = (await readdir(dir)).filter((name) => name.endsWith(".json"));
    } catch {
      return [];
    }
    const entries: ClaudeRegistryEntry[] = [];
    for (const name of names) {
      try {
        const entry = parseClaudeRegistryEntry(
          await readFile(join(dir, name), "utf8"),
        );
        if (entry) entries.push(entry);
      } catch {}
    }
    return entries;
  }
}
