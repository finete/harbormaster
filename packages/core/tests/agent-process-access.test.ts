// Process detection (docs/import.md F3, F6, I13) on the recorded `ps` /
// `lsof` output and Claude registry (scripts/record-import-fixtures.mjs
// --harness processes).

import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  AgentProcessAccess,
  buildRunningAgents,
  classifyAgentProcess,
  parseClaudeRegistryEntry,
  parseCodexLockHolders,
  parseLsofCwds,
  parsePs,
} from "../src/access/agent-process-access.js";
import { IMPORT_FIXTURES } from "./helpers/import-fixtures.js";

const DIR = join(IMPORT_FIXTURES, "processes");
const ROOT = "/tmp/hm-recorded-root";
const fill = (text: string) =>
  text.split("__ROOT__").join(ROOT).split("__HOME__").join("/Users/someone");
const ps = fill(readFileSync(join(DIR, "ps.txt"), "utf8"));
// `ps lstart` is local time, and production parses it in the same zone `ps`
// ran in. Replay it in the recording's zone, not the runner's (CI is UTC).
const recording = JSON.parse(
  readFileSync(join(DIR, "recording.json"), "utf8"),
) as { timeZone: string };
const runnerTimeZone = process.env.TZ;
process.env.TZ = recording.timeZone;
afterAll(() => {
  if (runnerTimeZone === undefined) delete process.env.TZ;
  else process.env.TZ = runnerTimeZone;
});
const lsof = fill(readFileSync(join(DIR, "lsof.txt"), "utf8"));
const registry = readdirSync(join(DIR, "claude-sessions")).map((name) =>
  parseClaudeRegistryEntry(
    fill(readFileSync(join(DIR, "claude-sessions", name), "utf8")),
  ),
);

describe("ps / lsof parsing (recorded)", () => {
  const rows = parsePs(ps);
  const cwds = parseLsofCwds(lsof);

  it("parses every recorded ps line with its start time", () => {
    expect(rows.length).toBe(ps.split("\n").filter(Boolean).length);
    expect(rows.every((row) => row.pid > 0 && row.startedAtMs > 0)).toBe(true);
  });

  it("classifies the four recorded agents and none of the daemons", () => {
    const own = rows.filter((row) => cwds.get(row.pid) === `${ROOT}/wt`);
    const kinds = own.map((row) => classifyAgentProcess(row.tokens));
    // a Pi (plus its helper processes), Claude, Codex, Cursor's agent; Cursor's worker-server is not one
    expect(new Set(kinds.filter(Boolean))).toEqual(
      new Set(["pi", "claude-code", "codex", "cursor"]),
    );
    expect(kinds).toContain(undefined); // cursor worker-server
    const daemons = rows.filter((row) => row.tokens.includes("app-server"));
    expect(daemons.length).toBeGreaterThan(0);
    for (const row of daemons)
      expect(classifyAgentProcess(row.tokens)).toBeUndefined();
    const workers = rows.filter((row) => row.tokens.includes("worker-server"));
    expect(workers.length).toBeGreaterThan(0);
    for (const row of workers)
      expect(classifyAgentProcess(row.tokens)).toBeUndefined();
  });

  it("reads each process's cwd from the one batched lsof output", () => {
    expect(cwds.size).toBeGreaterThan(5);
    expect([...cwds.values()]).toContain(`${ROOT}/wt`);
  });

  it("a live Claude process with a fresh registry file is session-exact; others are folder-level", () => {
    const entry = registry[0];
    expect(entry?.cwd).toBe(`${ROOT}/wt`);
    const agents = buildRunningAgents(
      rows,
      cwds,
      registry.filter((e) => !!e),
    );
    const claude = agents.filter(
      (agent) => agent.cwd === `${ROOT}/wt` && agent.harness === "claude-code",
    );
    expect(claude).toEqual([
      {
        harness: "claude-code",
        pid: entry?.pid,
        cwd: `${ROOT}/wt`,
        sessionId: entry?.sessionId,
      },
    ]);
    const others = agents.filter((agent) => agent.harness !== "claude-code");
    expect(others.length).toBeGreaterThan(3);
    expect(others.every((agent) => agent.sessionId === undefined)).toBe(true);
  });

  it("a registry file whose pid is dead, or recycled (start time mismatch), is stale", () => {
    const entry = registry[0];
    if (!entry) throw new Error("no recorded registry file");
    const stale = [
      { ...entry, pid: 1 }, // no such Claude process
      { ...entry, startedAt: entry.startedAt + 3 * 60 * 60_000 }, // same pid, a different start
    ];
    for (const candidate of stale) {
      const agents = buildRunningAgents(rows, cwds, [candidate]);
      expect(agents.filter((agent) => agent.sessionId)).toEqual([]);
    }
    // the Claude process is still reported, folder-level
    const agents = buildRunningAgents(rows, cwds, [{ ...entry, startedAt: 0 }]);
    expect(agents.find((agent) => agent.pid === entry.pid)).toMatchObject({
      harness: "claude-code",
      cwd: `${ROOT}/wt`,
    });
  });

  it("classification edge cases", () => {
    expect(classifyAgentProcess(["pi", "pi"])).toBe("pi");
    expect(classifyAgentProcess(["claude", "claude", "--resume", "x"])).toBe(
      "claude-code",
    );
    expect(
      classifyAgentProcess(["/usr/bin/vim", "vim", "claude.md"]),
    ).toBeUndefined();
    expect(
      classifyAgentProcess(["codex", "/x/vendor/bin/codex", "exec", "hi"]),
    ).toBeUndefined();
    expect(
      classifyAgentProcess(["codex", "/x/vendor/bin/codex", "-c", "a=b"]),
    ).toBe("codex");
  });
});

describe("AgentProcessAccess", () => {
  it("runs ps, then ONE lsof for the agent pids, with injected output", async () => {
    const calls: string[][] = [];
    const access = new AgentProcessAccess({
      home: "/nonexistent-home",
      output: async (command, args) => {
        calls.push([command, ...args]);
        return command === "ps" ? ps : lsof;
      },
    });
    const agents = await access.listRunningAgents();
    expect(calls.filter(([command]) => command === "lsof")).toHaveLength(1);
    expect(calls[1]?.[5]).toMatch(/^\d+(,\d+)+$/);
    expect(agents.length).toBeGreaterThan(5);
  });

  it('no agents: no lsof at all; a failed ps (no output) is an error, never "nothing runs"', async () => {
    const calls: string[] = [];
    const shellOnly = ps
      .split("\n")
      .filter(
        (line) => line && !classifyAgentProcess(parsePs(line)[0]?.tokens ?? []),
      )
      .join("\n");
    const access = (psOutput: string) =>
      new AgentProcessAccess({
        home: "/nonexistent-home",
        output: async (command) => {
          calls.push(command);
          return command === "ps" ? psOutput : "";
        },
      });
    expect(await access(shellOnly).listRunningAgents()).toEqual([]);
    expect(calls).toEqual(["ps"]);
    await expect(access("").listRunningAgents()).rejects.toThrow(
      /ps returned no processes/,
    );
  });
});

// Codex thread locks (docs/import.md R5, F16) and alivePids, on output
// recorded from a real `codex app-server` by scripts/record-codex-locks.mjs.
describe("Codex thread locks (recorded)", () => {
  const LOCKS = join(IMPORT_FIXTURES, "codex-locks", "0.170.0");
  const meta = JSON.parse(readFileSync(join(LOCKS, "meta.json"), "utf8")) as {
    threadId: string;
    holderPid: number;
    deadPid: number;
  };
  const recorded = (name: string): string =>
    readFileSync(join(LOCKS, name), "utf8");
  /** A recorded `… # exit N` capture as the runner's outcome. */
  const outcomeOf = (name: string, home: string) => {
    const text = recorded(name).split("__CODEX_HOME__").join(home);
    const exit = /# exit (\d+)\s*$/.exec(text);
    return {
      stdout: text.replace(/# exit \d+\s*$/, ""),
      ok: exit?.[1] === "0",
      notFound: false,
      timedOut: false,
      ...(exit ? { exitCode: Number(exit[1]) } : {}),
    };
  };

  let home: string;
  const homes: string[] = [];
  const makeHome = (withLocksDir = true): string => {
    home = mkdtempSync(join(tmpdir(), "hm-codex-locks-"));
    homes.push(home);
    if (withLocksDir) mkdirSync(join(home, "thread-writer-locks"));
    return home;
  };
  afterAll(() => {
    for (const dir of homes) rmSync(dir, { recursive: true, force: true });
  });

  /** ps = the shared fixture + the recorded holder row; cwd lsof = the shared one + the recorded holder cwd. */
  const output =
    (calls?: string[][]) =>
    async (command: string, args: string[]): Promise<string> => {
      calls?.push([command, ...args]);
      if (command === "ps") {
        return `${ps}\n${recorded("ps-held.txt")}`;
      }
      return `${lsof}\n${recorded("lsof-cwd.txt").split("__CWD__").join("/recorded/cwd")}`;
    };

  it("parses the recorded lsof: the held <threadId>.lock, its holder", () => {
    expect(
      parseCodexLockHolders(
        recorded("lsof-held.txt").split("__CODEX_HOME__").join("/h"),
      ),
    ).toEqual([{ pid: meta.holderPid, threadId: meta.threadId }]);
    // nothing open: lsof prints nothing (and exits 1)
    expect(parseCodexLockHolders("")).toBeUndefined();
  });

  it("a held thread is a session-exact codex entry, host app-server, cwd from the batched lsof", async () => {
    const calls: string[][] = [];
    const codexHome = makeHome();
    const access = new AgentProcessAccess({
      home: "/nonexistent-home",
      codexHome,
      output: output(calls),
      outcome: async () => outcomeOf("lsof-held.txt", codexHome),
    });
    const agents = await access.listRunningAgents();
    expect(agents).toContainEqual({
      harness: "codex",
      pid: meta.holderPid,
      cwd: "/recorded/cwd",
      sessionId: meta.threadId,
      host: "app-server",
    });
    // the holder's pid went through the same ONE batched cwd lsof
    const cwdCalls = calls.filter(
      ([command, flag]) => command === "lsof" && flag === "-a",
    );
    expect(cwdCalls).toHaveLength(1);
    expect(cwdCalls[0]?.[5]?.split(",")).toContain(String(meta.holderPid));
  });

  it("scans the locks dir of $CODEX_HOME, else <home>/.codex, with one lsof +d … -Fpn", async () => {
    const codexHome = makeHome();
    const seen: string[][] = [];
    const run = async (command: string, args: string[]) => {
      seen.push([command, ...args]);
      return outcomeOf("lsof-before.txt", codexHome);
    };
    await new AgentProcessAccess({
      home: "/nonexistent-home",
      env: { CODEX_HOME: codexHome },
      output: output(),
      outcome: run,
    }).listRunningAgents();
    expect(seen).toEqual([
      ["lsof", "+d", join(codexHome, "thread-writer-locks"), "-Fpn"],
    ]);
    const fake = mkdtempSync(join(tmpdir(), "hm-codex-home-"));
    homes.push(fake);
    mkdirSync(join(fake, ".codex", "thread-writer-locks"), { recursive: true });
    seen.length = 0;
    await new AgentProcessAccess({
      home: fake,
      output: output(),
      outcome: run,
    }).listRunningAgents();
    expect(seen[0]?.[2]).toBe(join(fake, ".codex", "thread-writer-locks"));
  });

  it("nothing held (lsof exit 1, no output) and a missing locks dir are no entries; a missing dir spawns no lsof", async () => {
    const codexHome = makeHome();
    const none = await new AgentProcessAccess({
      home: "/nonexistent-home",
      codexHome,
      output: output(),
      outcome: async () => outcomeOf("lsof-before.txt", codexHome),
    }).listRunningAgents();
    expect(none.filter((agent) => agent.sessionId === meta.threadId)).toEqual(
      [],
    );
    expect(none.some((agent) => agent.host === "app-server")).toBe(false);
    let spawned = 0;
    const missing = await new AgentProcessAccess({
      home: "/nonexistent-home",
      codexHome: join(makeHome(false), "absent"),
      output: output(),
      outcome: async () => {
        spawned += 1;
        return outcomeOf("lsof-held.txt", codexHome);
      },
    }).listRunningAgents();
    expect(spawned).toBe(0);
    expect(
      missing.some(
        (agent) => agent.sessionId !== undefined && agent.harness === "codex",
      ),
    ).toBe(false);
  });

  const failing: [string, Partial<ReturnType<typeof outcomeOf>>, RegExp][] = [
    ["lsof not found", { notFound: true, ok: false, stdout: "" }, /not found/],
    ["lsof timed out", { timedOut: true, ok: false, stdout: "" }, /timed out/],
    [
      "lsof killed (exit 2, no output)",
      { ok: false, exitCode: 2, stdout: "" },
      /exit 2/,
    ],
    [
      "lsof output that is not -F output",
      { ok: true, stdout: "lsof: WARNING: can't stat\n" },
      /unreadable/,
    ],
  ];
  it.each(failing)(
    "%s throws: unknown is running",
    async (_name, outcome, message) => {
      const codexHome = makeHome();
      const access = new AgentProcessAccess({
        home: "/nonexistent-home",
        codexHome,
        output: output(),
        outcome: async () => ({
          ...outcomeOf("lsof-before.txt", codexHome),
          ...outcome,
        }),
      });
      await expect(access.listRunningAgents()).rejects.toThrow(message);
    },
  );

  it("skips .coordination.lock and other files; a TUI holder carries no host (synthetic edit of the recording: another pid, extra files)", async () => {
    const codexHome = makeHome();
    const tui = parsePs(ps).find(
      (row) => classifyAgentProcess(row.tokens) === "codex",
    );
    expect(tui).toBeDefined();
    const synthetic = [
      `p${tui?.pid}`,
      "f9",
      `n${codexHome}/thread-writer-locks/.coordination.lock`,
      "f10",
      `n${codexHome}/thread-writer-locks/aaaa-bbbb.lock`,
      "f11",
      `n${codexHome}/thread-writer-locks/not-a-lock.txt`,
      "",
    ].join("\n");
    const agents = await new AgentProcessAccess({
      home: "/nonexistent-home",
      codexHome,
      output: output(),
      outcome: async () => ({
        stdout: synthetic,
        ok: true,
        notFound: false,
        timedOut: false,
      }),
    }).listRunningAgents();
    const exact = agents.filter(
      (agent) => agent.sessionId !== undefined && agent.harness === "codex",
    );
    expect(exact).toHaveLength(1);
    expect(exact[0]).toMatchObject({ pid: tui?.pid, sessionId: "aaaa-bbbb" });
    expect(exact[0]).not.toHaveProperty("host");
  });

  it("alivePids: the recorded ps -p keeps the live pid, drops the dead one; none alive is []", async () => {
    const calls: string[][] = [];
    const run = (name: string) => async (command: string, args: string[]) => {
      calls.push([command, ...args]);
      return outcomeOf(name, "/unused");
    };
    const access = (name: string) =>
      new AgentProcessAccess({
        home: "/nonexistent-home",
        outcome: run(name),
      });
    expect(
      await access("ps-alive.txt").alivePids([meta.holderPid, meta.deadPid]),
    ).toEqual([meta.holderPid]);
    expect(calls[0]).toEqual([
      "ps",
      "-o",
      "pid=",
      "-p",
      `${meta.holderPid},${meta.deadPid}`,
    ]);
    expect(await access("ps-alive-none.txt").alivePids([meta.deadPid])).toEqual(
      [],
    );
    expect(await access("ps-alive.txt").alivePids([])).toEqual([]);
    expect(calls).toHaveLength(2); // an empty list spawns nothing
  });

  it("alivePids throws when ps cannot answer: not found, timeout, a failure that is not 'none alive'", async () => {
    const answer = (outcome: object) =>
      new AgentProcessAccess({
        home: "/nonexistent-home",
        outcome: async () => ({
          stdout: "",
          ok: false,
          notFound: false,
          timedOut: false,
          ...outcome,
        }),
      }).alivePids([1]);
    await expect(answer({ notFound: true })).rejects.toThrow(/not found/);
    await expect(answer({ timedOut: true })).rejects.toThrow(/timed out/);
    await expect(answer({ exitCode: 2 })).rejects.toThrow(/exit 2/);
    await expect(answer({ exitCode: 1 })).resolves.toEqual([]);
  });
});
