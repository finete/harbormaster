// The herdr reader's per-pane info and the pane control (docs/import.md R2,
// R3, F14, F15) against state recorded from the real herdr 0.9.5 by
// scripts/record-herdr-panes.mjs (tests/fixtures/import/herdr/0.9.5/panes/):
// Pi, Claude Code and Codex panes (idle / done / working), panes without the
// agent integration, `pane process-info`, `pane close`, a real server restart.
//
// The only fake is a `herdr` shell stand-in printing those recorded outputs
// (our wiring: which arguments are spawned, which environment). A test that
// alters a copy of a recording says so.

import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ImportHerdrAccess } from "../src/access/import-herdr-access.js";
import type {
  ImportOrchestratorRecord,
  ImportPaneControl,
  ImportSessionRecord,
} from "../src/contracts/import.js";
import { buildImportCandidates } from "../src/engines/import.js";

const RECORDED = join(
  dirname(fileURLToPath(import.meta.url)),
  "fixtures",
  "import",
  "herdr",
  "0.9.5",
  "panes",
);
const READ = { since: new Date(0) };

let temp: string;
let log: string;

const expand = (text: string): string =>
  text.split("__ROOT__").join(temp).split("__HOME__").join(`${temp}/home`);

function copyTree(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    const source = join(from, name);
    if (statSync(source).isDirectory()) copyTree(source, join(to, name));
    else writeFileSync(join(to, name), expand(readFileSync(source, "utf8")));
  }
}

const recorded = (name: string): string =>
  expand(readFileSync(join(RECORDED, name), "utf8"));

interface Fake {
  /** `session list --json` file (default: both sessions running). */
  list?: string;
  /** Files answering `api snapshot` per session; absent = like a stopped server. */
  snapshots?: Record<string, string | undefined>;
  /** `pane process-info --pane <id>` → file (a recorded answer). */
  info?: Record<string, string>;
  /** Make `pane process-info` print this and exit 1 (instead of the recording). */
  infoFails?: { stdout?: string; stderr?: string };
  /** `pane close <id>` → success for these ids; any other id answers the recorded failure. */
  closeOk?: string[];
}

/** A `herdr` stand-in printing recorded outputs; each call and its relevant environment is appended to `log`. */
function fakeHerdr(fake: Fake = {}): string {
  const snapshots = fake.snapshots ?? {
    panes: "api-snapshot-panes.json",
    plain: "api-snapshot-plain.json",
  };
  const failure = (file: string): string => {
    const { stderr } = JSON.parse(recorded(file)) as { stderr: string };
    return `printf '%s' '${stderr.replace(/'/g, "'\\''")}' >&2; exit 1`;
  };
  const snapshotCases = ["panes", "plain"]
    .map((name) => {
      const file = snapshots[name];
      return `  "--session ${name} api snapshot") ${
        file
          ? `cat '${temp}/${file}'`
          : "echo 'herdr is not running' >&2; exit 1"
      } ;;`;
    })
    .join("\n");
  const infoCases = Object.entries(fake.info ?? {})
    .map(
      ([pane, file]) =>
        `  "--session panes pane process-info --pane ${pane}") ${
          fake.infoFails
            ? `printf '%s' '${fake.infoFails.stdout ?? ""}'; printf '%s' '${fake.infoFails.stderr ?? ""}' >&2; exit 1`
            : `cat '${temp}/${file}'`
        } ;;`,
    )
    .join("\n");
  const closeCases = (fake.closeOk ?? [])
    .map(
      (pane) =>
        `  "--session panes pane close ${pane}") cat '${temp}/pane-close-ok.json' ;;
  "pane close ${pane}") cat '${temp}/pane-close-ok.json' ;;`,
    )
    .join("\n");
  const script = `#!/bin/sh
echo "$* | HERDR_PANE_ID=\${HERDR_PANE_ID:-unset} XDG_CONFIG_HOME=\${XDG_CONFIG_HOME:-unset}" >> '${log}'
case "$*" in
  "session list --json") cat '${temp}/${fake.list ?? "session-list-running.json"}' ;;
${snapshotCases}
${infoCases}
${closeCases}
  "--session panes pane process-info --pane "*|"--session panes pane close "*) ${failure("process-info-notfound.json")} ;;
  *) echo "unexpected: $*" >&2; exit 2 ;;
esac
`;
  const path = join(temp, "bin", "herdr");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, script);
  chmodSync(path, 0o755);
  return path;
}

const calls = (): string[] => {
  try {
    return readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
  } catch {
    return [];
  }
};

function reader(
  herdrBinary: string,
  extra: { env?: NodeJS.ProcessEnv } = {},
): ImportHerdrAccess {
  return new ImportHerdrAccess({
    configDir: join(temp, "cfg", "herdr"),
    herdrBinary,
    ...extra,
  });
}

function folder(
  records: ImportOrchestratorRecord[],
  session: string,
  name: string,
): ImportOrchestratorRecord {
  const record = records.find(
    (r) => r.orchestratorSession === session && r.cwd.endsWith(`/${name}`),
  );
  if (!record) throw new Error(`no record for ${session}:${name}`);
  return record;
}

beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), "hm-herdr-panes-"));
  log = join(temp, "calls.log");
  copyTree(RECORDED, temp);
});
afterEach(() => rmSync(temp, { recursive: true, force: true }));

describe("ImportHerdrAccess: live panes (recorded)", () => {
  it("each agent pane joins the record of its folder with its status and its own session (Pi, Claude Code, Codex)", async () => {
    const { orchestrations } = await reader(fakeHerdr()).read(READ);
    const codex = folder(orchestrations, "panes", "codex-work");
    expect(codex).toMatchObject({
      workspaceId: "w1",
      workspaceName: "Codex work",
      running: true,
      serverRunning: true,
    });
    expect(codex.panes).toEqual([
      {
        paneId: "w1:p1",
        agent: "codex",
        harness: "codex",
        session: expect.objectContaining({
          agent: "codex",
          harness: "codex",
          sessionId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        }),
        live: true,
        agentStatus: "idle",
        lastInWorkspace: true,
      },
    ]);
    const claude = folder(orchestrations, "panes", "claude-work");
    expect(claude.panes).toEqual([
      expect.objectContaining({
        paneId: "w2:p1",
        harness: "claude-code",
        live: true,
        agentStatus: "done",
        session: expect.objectContaining({
          harness: "claude-code",
          sessionId: expect.any(String),
        }),
      }),
    ]);
    // Pi reports a session FILE; the workspace's second (shell) pane is no agent pane
    const duo = folder(orchestrations, "panes", "pi-duo");
    expect(duo.panes).toEqual([
      expect.objectContaining({
        paneId: "w3:p1",
        harness: "pi",
        agentStatus: "done",
        session: expect.objectContaining({
          sessionPath: expect.stringMatching(/\.jsonl$/),
        }),
      }),
    ]);
    // the Pi pane shares its workspace with a shell pane: closing it keeps the workspace
    expect(duo.panes?.[0]?.lastInWorkspace).toBe(false);
    // each ref belongs to its pane's record only
    expect(codex.sessions).toHaveLength(1);
    expect(duo.sessions).toHaveLength(1);
    expect(orchestrations.every((r) => r.serverRunning === true)).toBe(true);
  });

  it("a mid-turn pane is `working`", async () => {
    const { orchestrations } = await reader(
      fakeHerdr({
        snapshots: {
          panes: "api-snapshot-working.json",
          plain: "api-snapshot-plain.json",
        },
      }),
    ).read(READ);
    expect(folder(orchestrations, "panes", "pi-solo").panes).toEqual([
      expect.objectContaining({ paneId: "w4:p1", agentStatus: "working" }),
    ]);
  });

  it("a pane WITHOUT the integration has an agent and a status but no session (F14)", async () => {
    const { orchestrations } = await reader(fakeHerdr()).read(READ);
    const pi = folder(orchestrations, "plain", "plain-pi");
    expect(pi.running).toBe(true);
    expect(pi.sessions).toEqual([]);
    expect(pi.panes).toEqual([
      {
        paneId: "w1:p1",
        agent: "pi",
        harness: "pi",
        live: true,
        agentStatus: "idle",
        lastInWorkspace: true,
      },
    ]);
    const codex = folder(orchestrations, "plain", "plain-codex");
    expect(codex.panes?.[0]).toMatchObject({
      agent: "codex",
      harness: "codex",
      agentStatus: "done",
    });
    expect(codex.panes?.[0]).not.toHaveProperty("session");
  });

  it("a folder with no agent pane is not running and has no panes (the Subshell workspace)", async () => {
    const { orchestrations } = await reader(fakeHerdr()).read(READ);
    const sub = folder(orchestrations, "panes", "subshell");
    expect(sub.running).toBe(false);
    expect(sub.panes).toEqual([]);
  });

  it("a live agent belongs to the folder of its foreground process, not the shell's (altered copy: the recorded Subshell pane runs `sleep` elsewhere; here it is an agent)", async () => {
    // Recorded: w5:p1's `cwd` (the shell's, also what session.json saves) is
    // …/subshell while `foreground_cwd` is …/elsewhere. Only `agent` is added.
    const snapshot = JSON.parse(recorded("api-snapshot-panes.json"));
    const pane = snapshot.result.snapshot.panes.find(
      (p: { pane_id: string }) => p.pane_id === "w5:p1",
    );
    expect(pane.cwd).not.toBe(pane.foreground_cwd);
    pane.agent = "pi";
    pane.agent_status = "idle";
    writeFileSync(join(temp, "altered.json"), JSON.stringify(snapshot));
    const { orchestrations } = await reader(
      fakeHerdr({
        snapshots: { panes: "altered.json", plain: "api-snapshot-plain.json" },
      }),
    ).read(READ);
    const there = folder(orchestrations, "panes", "elsewhere");
    expect(there).toMatchObject({ workspaceId: "w5", running: true });
    expect(there.workspaceName).toBe("Subshell");
    expect(there.panes?.[0]?.paneId).toBe("w5:p1");
    expect(folder(orchestrations, "panes", "subshell").running).toBe(false);
  });

  it("keeps the saved panes (not live) when the server's snapshot cannot be read", async () => {
    const { orchestrations } = await reader(
      fakeHerdr({ snapshots: { panes: undefined, plain: undefined } }),
    ).read(READ);
    const codex = folder(orchestrations, "panes", "codex-work");
    expect(codex.serverRunning).toBe(true);
    expect(codex.running).toBe(false);
    expect(codex.panes?.map((p) => p.live)).toEqual([false]);
  });
});

describe("ImportHerdrAccess: saved panes of a stopped server (recorded)", () => {
  /** The recorded stopped-session list with the recorded pre-stop session.json (keys 3 and 5 map to w3:p1 and w4:p1). */
  const stopped = (): ImportHerdrAccess => {
    const list = JSON.parse(recorded("restart/session-list-stopped.json"));
    const byName = (name: string) =>
      list.sessions.find((s: { name: string }) => s.name === name);
    expect(byName("panes").running).toBe(false);
    // altered copy: the recording stopped only `panes`; stop `plain` as well
    byName("plain").running = false;
    writeFileSync(join(temp, "both-stopped.json"), JSON.stringify(list));
    return reader(fakeHerdr({ list: "both-stopped.json" }));
  };

  it("lists each saved agent pane with its public id (public_pane_numbers) and saved session, live: false; no snapshot is asked", async () => {
    const { orchestrations } = await stopped().read(READ);
    const duo = folder(orchestrations, "panes", "pi-duo");
    expect(duo.serverRunning).toBe(false);
    expect(duo.running).toBe(false);
    // key "3" in session.json is the public pane w3:p1; key "4" (shell) has no agent
    expect(duo.panes).toEqual([
      expect.objectContaining({
        paneId: "w3:p1",
        agent: "pi",
        harness: "pi",
        live: false,
      }),
    ]);
    expect(duo.panes?.[0]).not.toHaveProperty("agentStatus");
    expect(duo.panes?.[0]?.session?.sessionPath).toMatch(/\.jsonl$/);
    // workspace w4's pane key is "5": its public id is w4:p1
    expect(folder(orchestrations, "panes", "pi-solo").panes?.[0]?.paneId).toBe(
      "w4:p1",
    );
    expect(calls().some((c) => c.includes("api snapshot"))).toBe(false);
  });

  it("a saved pane that has an agent but no session ref is listed without a session (no integration)", async () => {
    const { orchestrations } = await stopped().read(READ);
    // the plain session's file: managed_agent_kind only
    const plain = folder(orchestrations, "plain", "plain-pi");
    expect(plain.serverRunning).toBe(false);
    expect(plain.panes).toEqual([
      { paneId: "w1:p1", agent: "pi", harness: "pi", live: false },
    ]);
  });

  it("a saved pane without a public number or workspace id is still listed (fallback id), so its session stays marked (altered copy of the recorded session.json)", async () => {
    const file = join(
      temp,
      "cfg",
      "herdr",
      "sessions",
      "panes",
      "session.json",
    );
    const saved = JSON.parse(readFileSync(file, "utf8"));
    const [codexWs, claudeWs] = saved.workspaces;
    delete codexWs.public_pane_numbers["1"];
    delete claudeWs.id;
    writeFileSync(file, JSON.stringify(saved));
    const { orchestrations } = await stopped().read(READ);
    const codex = folder(orchestrations, "panes", "codex-work");
    expect(codex.panes).toEqual([
      expect.objectContaining({
        paneId: "w1:p1",
        live: false,
        session: expect.objectContaining({ sessionId: expect.any(String) }),
      }),
    ]);
    const claude = folder(orchestrations, "panes", "claude-work");
    expect(claude.panes?.[0]).toMatchObject({
      paneId: "w?:p1",
      live: false,
      harness: "claude-code",
    });
    expect(claude.sessions).toHaveLength(1);
  });

  it("reads the unknown-server case as serverRunning absent (herdr cannot answer)", async () => {
    const script = join(temp, "bin", "dead");
    mkdirSync(dirname(script), { recursive: true });
    writeFileSync(script, "#!/bin/sh\nexit 3\n");
    chmodSync(script, 0o755);
    const { orchestrations } = await reader(script).read(READ);
    expect(orchestrations.length).toBeGreaterThan(0);
    expect(orchestrations.every((r) => r.serverRunning === undefined)).toBe(
      true,
    );
  });
});

describe("ImportHerdrAccess: pane control (recorded)", () => {
  const target = (paneId: string, session = "panes") => ({
    orchestratorSession: session,
    paneId,
  });
  const control = (fake: Fake): ImportPaneControl => reader(fakeHerdr(fake));

  it("inspectPane: the pane's live agent, status, session, the foreground pids (not the shell's) and whether it is the last pane", async () => {
    const state = await control({
      info: { "w1:p1": "process-info-codex.json" },
    }).inspectPane(target("w1:p1"));
    const info = JSON.parse(recorded("process-info-codex.json")).result
      .process_info;
    expect(state).toMatchObject({
      agent: "codex",
      agentStatus: "idle",
      session: { agent: "codex", sessionId: expect.any(String) },
      lastInWorkspace: true,
    });
    expect(state?.pids).toEqual([info.foreground_process_group_id]);
    expect(state?.pids).not.toContain(info.shell_pid);
    expect(calls()).toEqual(
      expect.arrayContaining([
        expect.stringContaining("--session panes api snapshot"),
        expect.stringContaining(
          "--session panes pane process-info --pane w1:p1",
        ),
      ]),
    );
  });

  it("inspectPane: a pane with a sibling is not the last one; the default session takes no --session", async () => {
    const duo = await control({
      info: { "w3:p1": "process-info-duo.json" },
    }).inspectPane(target("w3:p1"));
    expect(duo).toMatchObject({ agent: "pi", lastInWorkspace: false });
    expect(duo?.pids.length).toBeGreaterThan(0);
    // `default`: the call carries no --session argument
    const script = join(temp, "bin", "herdr-default");
    writeFileSync(
      script,
      `#!/bin/sh
echo "$*" >> '${log}'
case "$*" in
  "api snapshot") cat '${temp}/api-snapshot-panes.json' ;;
  "pane process-info --pane w1:p1") cat '${temp}/process-info-codex.json' ;;
  *) echo "unexpected: $*" >&2; exit 2 ;;
esac
`,
    );
    chmodSync(script, 0o755);
    const viaDefault = await reader(script).inspectPane(
      target("w1:p1", "default"),
    );
    expect(viaDefault?.agent).toBe("codex");
  });

  it("inspectPane: undefined for a pane that is gone, and for a server that is not running", async () => {
    expect(await control({}).inspectPane(target("w9:p9"))).toBeUndefined();
    expect(
      await control({
        snapshots: { panes: undefined, plain: undefined },
      }).inspectPane(target("w1:p1")),
    ).toBeUndefined();
    // closed between the snapshot and process-info: herdr's recorded pane_not_found
    expect(
      await control({
        info: { "w1:p1": "process-info-codex.json" },
        infoFails: {
          stdout: "",
          stderr: JSON.parse(recorded("process-info-notfound.json")).stderr,
        },
      }).inspectPane(target("w1:p1")),
    ).toBeUndefined();
  });

  it("inspectPane THROWS when the pane exists but its processes cannot be read (never 'no processes')", async () => {
    await expect(
      control({
        info: { "w1:p1": "process-info-codex.json" },
        infoFails: { stderr: "boom" },
      }).inspectPane(target("w1:p1")),
    ).rejects.toThrow(/process-info w1:p1 failed: boom/);
  });

  it("closePane runs exactly `herdr --session <s> pane close <pane>` (the default session without --session)", async () => {
    await control({ closeOk: ["w3:p1"] }).closePane(target("w3:p1"));
    expect(calls().at(-1)).toMatch(/^--session panes pane close w3:p1 \|/);
    await control({ closeOk: ["w3:p1"] }).closePane(target("w3:p1", "default"));
    expect(calls().at(-1)).toMatch(/^pane close w3:p1 \|/);
  });

  it("closePane throws with herdr's own error text (recorded pane_not_found)", async () => {
    await expect(control({}).closePane(target("w9:p9"))).rejects.toThrow(
      /pane close w9:p9 failed: pane not found/,
    );
  });

  it("closePane reports a missing binary and a hang", async () => {
    await expect(
      new ImportHerdrAccess({
        configDir: join(temp, "cfg", "herdr"),
        herdrBinary: join(temp, "bin", "nope"),
      }).closePane(target("w1:p1")),
    ).rejects.toThrow(/herdr not found/);
    const hang = join(temp, "bin", "hang");
    mkdirSync(dirname(hang), { recursive: true });
    writeFileSync(hang, "#!/bin/sh\nsleep 5\n");
    chmodSync(hang, 0o755);
    await expect(
      new ImportHerdrAccess({
        configDir: join(temp, "cfg", "herdr"),
        herdrBinary: hang,
        timeoutMs: 200,
      }).closePane(target("w1:p1")),
    ).rejects.toThrow(/timed out/);
  });

  it("spawns herdr against the reader's config dir with every HERDR_* variable unset (inspect and close alike)", async () => {
    const c = reader(
      fakeHerdr({
        closeOk: ["w3:p1"],
        info: { "w3:p1": "process-info-duo.json" },
      }),
      {
        env: { HERDR_PANE_ID: "w9:p9", HERDR_SOCKET_PATH: "/x" },
      },
    );
    // the fake sees the spawn environment: HERDR_* come from this process, so set one for real
    process.env.HERDR_PANE_ID = "w9:p9";
    try {
      await c.inspectPane(target("w3:p1"));
      await c.closePane(target("w3:p1"));
    } finally {
      delete process.env.HERDR_PANE_ID;
    }
    const lines = calls().filter((l) => /pane (close|process-info)/.test(l));
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line).toContain("HERDR_PANE_ID=unset");
      expect(line).toContain(`XDG_CONFIG_HOME=${join(temp, "cfg")}`);
    }
  });
});

describe("herdr restart (F15, recorded)", () => {
  it("herdr resumed every saved agent pane on the same session after the server started again", () => {
    const result = JSON.parse(recorded("restart/result.json")) as {
      before: { pane_id: string; session: string }[];
      after: { pane_id: string; session: string }[];
      resumedSameSession: { resumed: boolean }[];
    };
    expect(result.before.length).toBeGreaterThanOrEqual(2);
    expect(result.resumedSameSession.every((r) => r.resumed)).toBe(true);
    // and the saved file (the stopped session) still lists those sessions: that is what Move here must not leave behind
    const saved = recorded("restart/session-stopped.json");
    for (const pane of result.before) expect(saved).toContain(pane.session);
  });

  it("closing a pane removes it from the saved state (session.json) and kills its processes at once", () => {
    const meta = JSON.parse(recorded("meta.json")) as {
      piDuo?: unknown;
      panes: { piDuo: string };
      duoPidsAfterClose: { alive: number[] };
    };
    expect(meta.duoPidsAfterClose.alive).toEqual([]);
    const before = recorded("cfg/herdr/sessions/panes/session.json");
    const after = recorded("cfg-after-close/herdr/sessions/panes/session.json");
    expect(before).toContain('"agent_name": "pi-w3-p1"');
    expect(after).not.toContain('"agent_name": "pi-w3-p1"');
    // the workspace stays (it had a second pane)
    expect(after).toContain('"custom_name": "Pi duo"');
    // closing a workspace's last pane closes the workspace
    const last = JSON.parse(recorded("api-snapshot-after-last-close.json"));
    expect(
      last.result.snapshot.workspaces.map((w: { label?: string }) => w.label),
    ).not.toContain("Pi solo");
  });
});

// The access and the engine together on the recordings (docs/import.md R2,
// R3): what the user who reported "greyed out" sees now. The sessions are
// those the recorded panes name, plus one Claude Code session that ran in a
// herdr folder outside herdr (never touched by a Pi pane without its ref).
describe("herdr recordings through the engine (R2, R3)", () => {
  const session = (
    harness: string,
    cwd: string,
    ref: { sessionId?: string; sessionPath?: string },
    sessionId = ref.sessionId ?? `${harness}-${cwd}`,
  ): ImportSessionRecord => ({
    harness,
    sessionId,
    sessionPath: ref.sessionPath ?? `/store/${sessionId}.jsonl`,
    cwd,
    lastActiveAt: "2026-12-01T10:00:00.000Z",
    userPrompts: 5,
  });

  async function listing(snapshot = "api-snapshot-panes.json") {
    const { orchestrations } = await reader(
      fakeHerdr({
        snapshots: { panes: snapshot, plain: "api-snapshot-plain.json" },
      }),
    ).read(READ);
    const sessions: ImportSessionRecord[] = [];
    for (const record of orchestrations) {
      for (const pane of record.panes ?? []) {
        if (pane.harness && pane.session) {
          sessions.push(session(pane.harness, record.cwd, pane.session));
        }
      }
    }
    const plainPi = folder(orchestrations, "plain", "plain-pi");
    sessions.push(session("claude-code", plainPi.cwd, {}, "claude-outside"));
    sessions.push(session("pi", plainPi.cwd, {}, "pi-older"));
    const groups = buildImportCandidates({
      sessions,
      orchestrations,
      running: [],
      canonical: (path) => path,
      facts: () => ({ exists: true, kind: "folder" }),
      board: {
        folders: new Map(),
        sessionIds: new Map(),
        sessionPaths: new Map(),
      },
      pullRequest: () => undefined,
      canFork: () => true,
      now: new Date("2026-12-01T12:00:00.000Z"),
      moveEnabled: true,
    });
    const bySession = new Map(
      groups
        .flatMap((group) => group.candidates)
        .flatMap((candidate) => candidate.sessions)
        .map((entry) => [entry.sessionId, entry]),
    );
    return { orchestrations, bySession };
  }

  it("idle/done agents with a session offer Move here; a mid-turn one does not", async () => {
    const { orchestrations, bySession } = await listing();
    const codexRef = folder(orchestrations, "panes", "codex-work").panes?.[0]
      ?.session?.sessionId as string;
    const claudeRef = folder(orchestrations, "panes", "claude-work").panes?.[0]
      ?.session?.sessionId as string;
    expect(bySession.get(codexRef)?.moveHere).toMatchObject({
      paneId: "w1:p1",
      agentStatus: "idle",
      confirm: expect.stringContaining("Its workspace closes with it."),
    });
    expect(bySession.get(claudeRef)?.moveHere).toMatchObject({
      paneId: "w2:p1",
      agentStatus: "done",
    });
    const working = await listing("api-snapshot-working.json");
    const solo = folder(working.orchestrations, "panes", "pi-solo").panes?.[0];
    const soloSession = [...working.bySession.values()].find(
      (entry) => entry.sessionPath === solo?.session?.sessionPath,
    );
    expect(soloSession?.running?.where).toBe("herdr");
    expect(soloSession?.moveHere).toBeUndefined();
  });

  it("a pane without the integration marks its harness in its folder only, never another agent's session", async () => {
    const { bySession } = await listing();
    expect(bySession.get("pi-older")?.running).toMatchObject({
      where: "herdr",
      precision: "folder",
    });
    expect(bySession.get("pi-older")?.moveHere).toBeUndefined();
    expect(bySession.get("claude-outside")?.running).toBeUndefined();
  });
});
