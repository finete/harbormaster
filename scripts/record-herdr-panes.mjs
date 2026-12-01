#!/usr/bin/env node
// Records REAL herdr pane state for the import reader and the pane control
// (docs/import.md R2, R3, F14, F15): agent panes of Pi, Claude Code and
// Codex in idle / done / working states, panes WITHOUT herdr's agent
// integration, `pane process-info`, `pane close` (a pane, an unknown pane,
// a workspace's last pane), and a real server restart (does herdr resume
// the saved agents on the same session?). Companion of
// record-herdr-fixtures.mjs; writes
//
//   packages/core/tests/fixtures/import/herdr/<version>/panes/
//     api-snapshot-{panes,working,plain}.json  `herdr api snapshot`, cut to the
//                                              fields the reader reads (compactSnapshot)
//     cfg/herdr/sessions/{panes,plain}/session.json  herdr's saved state, as written
//     session-list-running.json, restart/session-list-stopped.json
//     process-info-{codex,duo,notfound}.json, pane-close-ok.json
//     close/result.json    what a close did (pane gone from session.json,
//                          processes exited, last pane closed its workspace)
//     restart/result.json  agents before the stop and after the restart
//     meta.json
//
// Everything runs in TEMP homes, never the user's: herdr in a temp
// `XDG_CONFIG_HOME` (sessions `panes` and `plain`), Pi in a temp
// `PI_CODING_AGENT_DIR` and Codex in a temp `CODEX_HOME` (copies of
// `auth.json` only; herdr's integration installed into them for `panes`, not
// for `plain`). Codex's managed daemons of those homes are stopped at the
// end. Claude Code keeps its login in its real config dir, so its
// integration goes there through `claudeGuard` (installed only when absent,
// removed again, settings.json restored byte-for-byte). Spends a few tokens
// (needs a logged-in pi, claude and codex). Run:
//
//   node scripts/record-herdr-panes.mjs [--herdr <path>] [--out <dir>] [--keep-temp]

import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  claudeGuard,
  compactSnapshot,
  FIXTURES,
  flags,
  git,
  herdrCli,
  makeRepo,
  sleep,
  waitFor,
  writeFixtures,
} from "./recording-common.mjs";

const flag = flags();
const KEEP_TEMP = flag.has("--keep-temp");
const temp = realpathSync(mkdtempSync(join("/tmp", "hm-panes-")));
const cfg = join(temp, "cfg");
mkdirSync(cfg, { recursive: true });
const herdr = herdrCli(flag.value("--herdr") ?? "herdr", cfg);
const { cli, raw } = herdr;
const claude = claudeGuard(cli);
const realCodex = process.env.CODEX_HOME || join(homedir(), ".codex");
const realPi =
  process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");

/** A temp agent home holding only the real login, with herdr's integration when asked. */
function makeHome(name, kind, integration) {
  const dir = join(temp, name);
  mkdirSync(dir, { recursive: true });
  // No Pi settings.json: its `packages` make Pi npm-install on the first start.
  const login = join(kind === "pi" ? realPi : realCodex, "auth.json");
  if (existsSync(login)) copyFileSync(login, join(dir, "auth.json"));
  if (integration) {
    cli(["integration", "install", kind], {
      json: false,
      extra: kind === "pi" ? { PI_CODING_AGENT_DIR: dir } : { CODEX_HOME: dir },
    });
  }
  return dir;
}

const at = (session) => ["--session", session];
const snapshotOf = (session) =>
  cli([...at(session), "api", "snapshot"], { allowFail: true })?.result
    ?.snapshot;
const paneOf = (session, paneId) =>
  snapshotOf(session)?.panes?.find((pane) => pane.pane_id === paneId);
const sessionFile = (session) =>
  join(cfg, "herdr", "sessions", session, "session.json");
const read = (file) => readFileSync(file, "utf8");
const savedPanes = (session) => {
  try {
    return JSON.parse(read(sessionFile(session))).workspaces.flatMap((ws) =>
      ws.tabs.flatMap((tab) => Object.values(tab.panes)),
    );
  } catch {
    return [];
  }
};

/** Answers the first-run prompts of Codex (folder trust, hook review, update) and Claude Code (folder trust). */
async function settle(session, name, pane, kind) {
  const screen = () =>
    cli([...at(session), "agent", "read", name], {
      json: false,
      allowFail: true,
    }) ?? "";
  const keys = (...names) => {
    for (const key of names) {
      cli([...at(session), "agent", "send-keys", name, key], {
        json: false,
        allowFail: true,
      });
    }
  };
  let calm = 0;
  for (let attempt = 0; attempt < 12; attempt++) {
    const text = screen();
    if (kind === "codex" && /Skip until next version/i.test(text)) {
      // `1. Update now` would run `npm install -g` on this machine: only ever pick "Skip".
      calm = 0;
      keys("down");
      await sleep(1500);
      const moved = screen();
      if (/Skip until next version/i.test(moved)) {
        if (!/›\s*2\. Skip\b/.test(moved)) {
          throw new Error(
            `could not select Skip on Codex's update dialog:\n${moved}`,
          );
        }
        keys("enter");
      }
    } else if (kind === "codex" && /Hooks need review/i.test(text)) {
      calm = 0;
      keys("down");
      await sleep(500);
      keys("enter");
    } else if (kind === "codex" && /Trust this folder\?/i.test(text)) {
      calm = 0;
      keys("enter");
    } else if (kind === "claude" && /trust this folder/i.test(text)) {
      keys("down");
      await sleep(500);
      keys("enter");
    } else if (
      // Codex reports `idle` before its first-run prompts show: wait for the composer.
      kind === "codex"
        ? /Ask Codex to do anything/.test(text) && ++calm >= 3
        : paneOf(session, pane)?.agent_status === "idle"
    ) {
      return;
    }
    await sleep(1500);
  }
}

/** Starts a `kind` agent in `pane`, answers its first-run prompts, prompts it once. */
async function startAgent(kind, session, pane) {
  const name = `${kind}-${pane.replace(":", "-")}`;
  try {
    cli([
      ...at(session),
      ...["agent", "start", name, "--kind", kind, "--pane", pane],
      ...["--timeout", "90000"],
    ]);
  } catch (error) {
    // Codex and Claude Code may be blocked by a first-run prompt: settle answers it.
    if (kind === "pi") throw error;
  }
  await settle(session, name, pane, kind);
  cli([
    ...at(session),
    ...["agent", "prompt", name, "Reply with exactly the word OK."],
    ...["--wait", "--timeout", "180000"],
  ]);
  if (session === "panes") {
    await waitFor(
      `${name}'s agent_session`,
      () => paneOf(session, pane)?.agent_session,
    );
  }
  return name;
}

/** Pids of a pane: its shell and its foreground processes. */
function panePids(session, pane) {
  const info = cli([...at(session), "pane", "process-info", "--pane", pane])
    .result.process_info;
  return [info.shell_pid, ...info.foreground_processes.map((p) => p.pid)];
}

/** Which of `pids` are still alive after at most 10 s, and when that was known. */
async function waitExit(pids) {
  const started = Date.now();
  for (;;) {
    const alive = pids.filter(
      (pid) => spawnSync("ps", ["-p", String(pid)]).status === 0,
    );
    if (alive.length === 0 || Date.now() - started > 10_000) {
      return { alive, afterMs: Date.now() - started };
    }
    await sleep(100);
  }
}

const agentSummary = (pane) => ({
  pane_id: pane.pane_id,
  agent: pane.agent,
  agent_status: pane.agent_status,
  session: pane.agent_session?.value,
});

let failure;
const codexHomes = [];
try {
  const version = herdr.version();
  const out = flag.value("--out") ?? join(FIXTURES, "herdr", version, "panes");

  const repo = makeRepo(join(temp, "orders-api"));
  const folders = {};
  for (const name of [
    "codex-work",
    "claude-work",
    "pi-duo",
    "pi-solo",
    "plain-pi",
    "plain-codex",
    "subshell",
  ]) {
    folders[name] = join(temp, "worktrees", name);
    git(["worktree", "add", "-q", "-b", name, folders[name]], repo);
  }
  const elsewhere = join(temp, "elsewhere");
  mkdirSync(elsewhere);

  const homes = {
    panes: {
      PI_CODING_AGENT_DIR: makeHome("pi-hooks", "pi", true),
      CODEX_HOME: makeHome("codex-hooks", "codex", true),
    },
    plain: {
      PI_CODING_AGENT_DIR: makeHome("pi-plain", "pi", false),
      CODEX_HOME: makeHome("codex-plain", "codex", false),
    },
  };
  codexHomes.push(homes.panes.CODEX_HOME, homes.plain.CODEX_HOME);
  claude.install();
  await herdr.startServer("panes", homes.panes);
  await herdr.startServer("plain", homes.plain);

  const workspace = (session, label, cwd) =>
    cli([
      ...at(session),
      ...["workspace", "create", "--cwd", cwd, "--label", label, "--no-focus"],
    ]).result;

  // Session `panes`: integration installed.
  const codexWs = workspace("panes", "Codex work", folders["codex-work"]);
  await startAgent("codex", "panes", codexWs.root_pane.pane_id);
  const claudeWs = workspace("panes", "Claude work", folders["claude-work"]);
  await startAgent("claude", "panes", claudeWs.root_pane.pane_id);
  const duoWs = workspace("panes", "Pi duo", folders["pi-duo"]);
  const duoPane = duoWs.root_pane.pane_id;
  await startAgent("pi", "panes", duoPane);
  // A second, shell-only pane: closing the Pi pane is not the workspace's last.
  cli([
    ...at("panes"),
    ...["pane", "split", duoPane, "--direction", "right", "--no-focus"],
  ]);
  const soloWs = workspace("panes", "Pi solo", folders["pi-solo"]);
  const soloPane = soloWs.root_pane.pane_id;
  const soloName = await startAgent("pi", "panes", soloPane);
  // A shell pane whose foreground process runs elsewhere: `cwd` vs `foreground_cwd`.
  const subPane = workspace("panes", "Subshell", folders.subshell).root_pane
    .pane_id;
  cli(
    [
      ...at("panes"),
      "pane",
      "run",
      subPane,
      `(cd '${elsewhere}' && sleep 3000)`,
    ],
    { json: false },
  );

  // Session `plain`: no integration.
  const plainPi = workspace("plain", "Plain Pi", folders["plain-pi"]);
  await startAgent("pi", "plain", plainPi.root_pane.pane_id);
  const plainCodex = workspace("plain", "Plain Codex", folders["plain-codex"]);
  await startAgent("codex", "plain", plainCodex.root_pane.pane_id);

  const savedSessions = () =>
    savedPanes("panes").filter((p) => p.agent_session);
  await waitFor("persisted agent sessions", () => savedSessions().length >= 4);
  await waitFor("the shell pane to move", () => {
    const pane = paneOf("panes", subPane);
    return pane && pane.foreground_cwd !== pane.cwd;
  });
  await waitFor("persisted plain panes", () =>
    savedPanes("plain").some((pane) => pane.managed_agent_kind),
  );

  const files = {};
  const snapshot = (name, session) => {
    files[name] = compactSnapshot(
      raw([...at(session), "api", "snapshot"]).stdout,
    );
  };
  const failed = (argv) => `${JSON.stringify(raw(argv), null, 2)}\n`;

  // Idle / done, saved panes, process info.
  snapshot("api-snapshot-panes.json", "panes");
  snapshot("api-snapshot-plain.json", "plain");
  files["cfg/herdr/sessions/panes/session.json"] = read(sessionFile("panes"));
  files["cfg/herdr/sessions/plain/session.json"] = read(sessionFile("plain"));
  files["session-list-running.json"] = raw([
    "session",
    "list",
    "--json",
  ]).stdout;
  for (const [label, pane] of [
    ["codex", codexWs.root_pane.pane_id],
    ["duo", duoPane],
  ]) {
    files[`process-info-${label}.json`] = raw([
      ...at("panes"),
      ...["pane", "process-info", "--pane", pane],
    ]).stdout;
  }
  files["process-info-notfound.json"] = failed([
    ...at("panes"),
    ...["pane", "process-info", "--pane", "w9:p9"],
  ]);

  // Mid-turn `working`.
  cli([
    ...at("panes"),
    ...["agent", "prompt", soloName],
    "Write a 400 word essay about harbors, then reply DONE.",
  ]);
  await waitFor(
    "the Pi pane to work",
    () => paneOf("panes", soloPane)?.agent_status === "working",
    20_000,
  );
  snapshot("api-snapshot-working.json", "panes");
  await waitFor(
    "the Pi turn to finish",
    () => ["idle", "done"].includes(paneOf("panes", soloPane)?.agent_status),
    180_000,
  );

  // Close a pane of a two-pane workspace, then a workspace's last pane.
  const duoAgent = savedPanes("panes").find(
    (p) => p.agent_name === `pi-${duoPane.replace(":", "-")}`,
  );
  const duoPids = panePids("panes", duoPane);
  files["pane-close-ok.json"] = raw([
    ...at("panes"),
    ...["pane", "close", duoPane],
  ]).stdout;
  const exited = await waitExit(duoPids);
  await waitFor(
    "the closed pane to leave session.json",
    () =>
      !savedPanes("panes").some((p) => p.agent_name === duoAgent?.agent_name),
    15_000,
  );
  const afterClose = JSON.parse(read(sessionFile("panes")));
  const closeAgain = raw([...at("panes"), "pane", "close", duoPane]);
  raw([...at("panes"), "pane", "close", soloPane]);
  await waitFor(
    "the last pane's workspace to close",
    () =>
      !snapshotOf("panes")?.workspaces?.some(
        (ws) => ws.workspace_id === soloWs.workspace.workspace_id,
      ),
    15_000,
  );
  files["close/result.json"] = `${JSON.stringify(
    {
      note: "herdr pane close: a Pi pane of a two-pane workspace, then the last pane of a workspace",
      closedPane: duoPane,
      savedBefore: duoAgent !== undefined,
      savedAfter: savedPanes("panes").some(
        (p) => p.agent_name === duoAgent?.agent_name,
      ),
      workspaceKept: afterClose.workspaces.some(
        (ws) => ws.custom_name === "Pi duo",
      ),
      processesAfterClose: exited,
      closeAgain: { status: closeAgain.status, stderr: closeAgain.stderr },
      lastPaneClosedWorkspace: !(snapshotOf("panes")?.workspaces ?? []).some(
        (ws) => ws.label === "Pi solo",
      ),
    },
    null,
    2,
  )}\n`;

  // F15: stop the server (agents idle, sessions saved), start it, compare.
  const before = snapshotOf("panes").panes.filter((p) => p.agent);
  await waitFor("persisted state before the restart", () =>
    before.every((p) =>
      savedSessions().some(
        (s) => s.agent_session.value === p.agent_session?.value,
      ),
    ),
  );
  herdr.stopServer("panes");
  await waitFor("the panes server to stop", () => {
    const list = cli(["session", "list", "--json"], { allowFail: true });
    return list?.sessions?.find((s) => s.name === "panes")?.running === false;
  });
  files["restart/session-list-stopped.json"] = raw([
    "session",
    "list",
    "--json",
  ]).stdout;
  const savedWhileStopped = savedSessions().map((p) => p.agent_session.value);
  await herdr.startServer("panes", homes.panes);
  await sleep(20_000);
  const after = (snapshotOf("panes")?.panes ?? []).filter((p) => p.agent);
  files["restart/result.json"] = `${JSON.stringify(
    {
      note: "agent panes before the stop and 20 s after the server started again (herdr resume_agents_on_restore default)",
      before: before.map(agentSummary),
      savedWhileStopped,
      after: after.map(agentSummary),
      resumedSameSession: before.map((p) => ({
        pane_id: p.pane_id,
        resumed: after.some(
          (a) =>
            a.pane_id === p.pane_id &&
            a.agent_session?.value === p.agent_session?.value,
        ),
      })),
    },
    null,
    2,
  )}\n`;
  files["meta.json"] = `${JSON.stringify(
    {
      herdr: version,
      recordedAt: new Date().toISOString(),
      panes: {
        codex: codexWs.root_pane.pane_id,
        claude: claudeWs.root_pane.pane_id,
        piDuo: duoPane,
        piSolo: soloPane,
        subshell: subPane,
      },
      agents: ["pi", "claude", "codex"],
      note: "temp XDG_CONFIG_HOME / PI_CODING_AGENT_DIR / CODEX_HOME; paths rewritten to __ROOT__ / __HOME__; sessions: panes (integration), plain (none); snapshots cut by compactSnapshot",
    },
    null,
    2,
  )}\n`;

  writeFixtures(out, files, [[temp, "__ROOT__"]]);
  console.log(`recorded herdr ${version} pane fixtures in ${out}`);
} catch (error) {
  failure = error;
} finally {
  await herdr.stopAll(["panes", "plain"]);
  // Codex's managed daemons live on after their TUI: stop exactly those of the temp homes.
  for (const home of codexHomes) {
    spawnSync("codex", ["app-server", "daemon", "stop"], {
      env: { ...process.env, CODEX_HOME: home },
      stdio: "ignore",
    });
  }
  await sleep(1000);
  // Anything else still running from the temp root (a daemon's pid-update-loop).
  for (const pid of spawnSync("pgrep", ["-f", `${temp}/`], { encoding: "utf8" })
    .stdout.split("\n")
    .filter(Boolean)
    .map(Number)) {
    if (pid === process.pid) continue;
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }
  failure ??= claude.restore(temp);
  if (!KEEP_TEMP) rmSync(temp, { recursive: true, force: true });
  else console.log(`kept ${temp}`);
}
if (failure) {
  console.error(failure instanceof Error ? failure.message : failure);
  process.exit(1);
}
