#!/usr/bin/env node
// Records REAL herdr pane state for the import reader and the pane control
// (docs/import.md R2, R3, F14, F15): agent panes of Pi, Claude Code and
// Codex in idle / done / working states, a pane WITHOUT herdr's agent
// integration, `pane process-info`, `pane close` (a pane, an unknown pane,
// a workspace's last pane), and a real server restart (does herdr resume
// the saved agents on the same session?). Companion of
// record-herdr-fixtures.mjs (same fixtures dir, sub-folder `panes/`).
//
//   packages/core/tests/fixtures/import/herdr/<version>/panes/
//
// Everything runs in TEMP homes, never the user's:
// - herdr: temp `XDG_CONFIG_HOME` (named sessions `panes` and `plain`).
// - Pi: temp `PI_CODING_AGENT_DIR` (copy of `auth.json` only;
//   the integration is installed into it for `panes`, not for `plain`).
// - Codex: temp `CODEX_HOME` (copy of `auth.json`; hooks installed for
//   `panes`, not for `plain`). Codex's managed app-server daemon and its
//   pid-update-loop start in those homes and are stopped in `finally`.
// - Claude Code keeps its login in the real config dir (a custom
//   CLAUDE_CONFIG_DIR changes the keychain entry), so the integration is
//   installed there ONLY when absent, uninstalled again, and `settings.json`
//   is restored byte-for-byte (the script fails if it differs). Claude's
//   project dirs of the temp folders are swept.
// Spends a few tokens (needs a logged-in pi, claude and codex). Run:
//
//   node scripts/record-herdr-panes.mjs [--herdr <path>] [--out <dir>] [--keep-temp]

import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
const HERDR = flag("--herdr") ?? "herdr";
const KEEP_TEMP = args.includes("--keep-temp");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const temp = realpathSync(mkdtempSync(join("/tmp", "hm-panes-")));
const cfg = join(temp, "cfg");
mkdirSync(cfg, { recursive: true });
const realCodex = process.env.CODEX_HOME || join(homedir(), ".codex");
const realPi =
  process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");

/** A temp Pi agent dir with the real login, optionally with herdr's integration. */
function makePiDir(name, integration) {
  const dir = join(temp, name);
  mkdirSync(dir, { recursive: true });
  // No settings.json: its `packages` make Pi npm-install on the first start.
  for (const file of ["auth.json"]) {
    if (existsSync(join(realPi, file))) {
      copyFileSync(join(realPi, file), join(dir, file));
    }
  }
  if (integration) {
    cli(["integration", "install", "pi"], {
      json: false,
      extra: { PI_CODING_AGENT_DIR: dir },
    });
  }
  return dir;
}
/** A temp Codex home with the real login, optionally with herdr's hooks. */
function makeCodexDir(name, integration) {
  const dir = join(temp, name);
  mkdirSync(dir, { recursive: true });
  copyFileSync(join(realCodex, "auth.json"), join(dir, "auth.json"));
  if (integration) {
    cli(["integration", "install", "codex"], {
      json: false,
      extra: { CODEX_HOME: dir },
    });
  }
  return dir;
}

const baseEnv = { ...process.env, XDG_CONFIG_HOME: cfg };
for (const name of Object.keys(baseEnv)) {
  if (name.startsWith("HERDR_")) delete baseEnv[name];
}

function cli(argv, { json = true, allowFail = false, extra = {} } = {}) {
  const result = spawnSync(HERDR, argv, {
    env: { ...baseEnv, ...extra },
    encoding: "utf8",
  });
  if (!json) {
    if (result.status !== 0 && !allowFail) {
      throw new Error(
        `herdr ${argv.join(" ")} failed: ${result.stderr || result.stdout}`,
      );
    }
    return result.stdout;
  }
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    if (allowFail) return undefined;
    throw new Error(
      `herdr ${argv.join(" ")}: not JSON (exit ${result.status}): ${result.stdout}${result.stderr}`,
    );
  }
  if (result.status !== 0 && !allowFail) {
    throw new Error(`herdr ${argv.join(" ")} failed: ${result.stdout}`);
  }
  return parsed;
}
/** The raw stdout + exit status of a herdr call (errors are JSON on stdout). */
const raw = (argv) => {
  const result = spawnSync(HERDR, argv, { env: baseEnv, encoding: "utf8" });
  return {
    stdout: result.stdout,
    stderr: result.stderr,
    status: result.status,
  };
};
/** A failing call as recorded: exit status and both streams. */
const failed = (argv) => `${JSON.stringify(raw(argv), null, 2)}\n`;

const prefixOf = (session) => ["--session", session];
const servers = [];
function startServer(session, extra) {
  const child = spawn(HERDR, [...prefixOf(session), "server"], {
    env: { ...baseEnv, ...extra },
    stdio: "ignore",
  });
  servers.push({ session, child });
}
function stopServer(session) {
  cli([...prefixOf(session), "server", "stop"], {
    json: false,
    allowFail: true,
  });
}
async function waitFor(what, check, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
  }
}
const snapshotOf = (session) =>
  cli([...prefixOf(session), "api", "snapshot"], { allowFail: true })?.result
    ?.snapshot;
const paneOf = (session, paneId) =>
  snapshotOf(session)?.panes?.find((pane) => pane.pane_id === paneId);
const sessionFile = (session) =>
  join(cfg, "herdr", "sessions", session, "session.json");
const savedPanes = (session) => {
  try {
    return JSON.parse(readFileSync(sessionFile(session), "utf8")).workspaces;
  } catch {
    return [];
  }
};

function git(argv, cwd) {
  const result = spawnSync("git", argv, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  });
  if (result.status !== 0)
    throw new Error(`git ${argv.join(" ")}: ${result.stderr}`);
}

/** Answers the first-run prompts of Codex (folder trust, hook review) and Claude Code (folder trust). */
async function settle(session, name, pane, kind) {
  let calm = 0;
  for (let attempt = 0; attempt < 12; attempt++) {
    const screen =
      cli([...prefixOf(session), "agent", "read", name], {
        json: false,
        allowFail: true,
      }) ?? "";
    const keys = (...names) => {
      for (const key of names) {
        cli([...prefixOf(session), "agent", "send-keys", name, key], {
          json: false,
          allowFail: true,
        });
      }
    };
    if (
      kind === "codex" &&
      /Hooks need review|Trust this folder/i.test(screen)
    ) {
      calm = 0;
    }
    if (kind === "codex" && /Skip until next version/i.test(screen)) {
      // `1. Update now` would run `npm install -g` on this machine: only ever pick "Skip".
      calm = 0;
      keys("down");
      await sleep(1500);
      const moved =
        cli([...prefixOf(session), "agent", "read", name], {
          json: false,
          allowFail: true,
        }) ?? "";
      if (
        /Skip until next version/i.test(moved) &&
        !/›\s*2\. Skip\b/.test(moved)
      ) {
        throw new Error(
          `could not select Skip on Codex's update dialog:\n${moved}`,
        );
      }
      if (/Skip until next version/i.test(moved)) keys("enter");
    } else if (kind === "codex" && /Hooks need review/i.test(screen)) {
      keys("down");
      await sleep(500);
      keys("enter");
    } else if (kind === "codex" && /Trust this folder\?/i.test(screen)) {
      keys("enter");
    } else if (kind === "claude" && /trust this folder/i.test(screen)) {
      keys("down");
      await sleep(500);
      keys("enter");
    } else if (
      // Codex reports `idle` before its first-run prompts show: wait for the composer.
      kind === "codex"
        ? /Ask Codex to do anything/.test(screen) && ++calm >= 3
        : paneOf(session, pane)?.agent_status === "idle"
    ) {
      return;
    }
    await sleep(1500);
  }
}

/** Starts a `kind` agent in `pane` of `session`, answers its first-run prompts, prompts it `prompts` times. */
async function startAgent(kind, session, pane, prompts) {
  const name = `${kind}-${pane.replace(":", "-")}`;
  try {
    cli([
      ...prefixOf(session),
      "agent",
      "start",
      name,
      "--kind",
      kind,
      "--pane",
      pane,
      "--timeout",
      "90000",
    ]);
  } catch (error) {
    // Codex and Claude Code may be blocked by a first-run prompt: settle answers it below.
    if (kind === "pi") throw error;
  }
  await settle(session, name, pane, kind);
  for (const prompt of prompts) {
    cli([
      ...prefixOf(session),
      "agent",
      "prompt",
      name,
      prompt,
      "--wait",
      "--timeout",
      "180000",
    ]);
  }
  // The integration reported the session (Pi, Claude Code and the hooked Codex do).
  if (session === "panes") {
    await waitFor(
      `${name}'s agent_session`,
      () => paneOf(session, pane)?.agent_session,
      30_000,
    );
  }
  return name;
}

const claudeSlug = (cwd) => cwd.replace(/[^A-Za-z0-9]/g, "-");
const claudeSettings = join(
  process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
  "settings.json",
);
const claudeSettingsBefore = existsSync(claudeSettings)
  ? readFileSync(claudeSettings)
  : undefined;
let installedClaudeIntegration = false;

let failure;
const codexHomes = [];
try {
  const version = /(\d+\.\d+\.\d+\S*)/.exec(
    spawnSync(HERDR, ["--version"], { encoding: "utf8" }).stdout,
  )?.[1];
  if (!version) throw new Error("cannot read `herdr --version`");
  const out =
    flag("--out") ??
    join(
      ROOT,
      "packages",
      "core",
      "tests",
      "fixtures",
      "import",
      "herdr",
      version,
      "panes",
    );

  const repo = join(temp, "orders-api");
  mkdirSync(repo);
  git(["init", "-q", "-b", "main"], repo);
  git(["commit", "-q", "--allow-empty", "-m", "init"], repo);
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

  // Integrations: Pi and Codex into temp dirs; Claude into the real dir (restored below).
  const piHooks = makePiDir("pi-hooks", true);
  const piPlain = makePiDir("pi-plain", false);
  const codexHooks = makeCodexDir("codex-hooks", true);
  const codexPlain = makeCodexDir("codex-plain", false);
  codexHomes.push(codexHooks, codexPlain);
  if (
    /^claude: not installed/m.test(
      cli(["integration", "status"], { json: false }),
    )
  ) {
    cli(["integration", "install", "claude"], { json: false });
    installedClaudeIntegration = true;
  }

  startServer("panes", {
    PI_CODING_AGENT_DIR: piHooks,
    CODEX_HOME: codexHooks,
  });
  startServer("plain", {
    PI_CODING_AGENT_DIR: piPlain,
    CODEX_HOME: codexPlain,
  });
  for (const session of ["panes", "plain"]) {
    await waitFor(`the ${session} server`, () =>
      cli([...prefixOf(session), "workspace", "list"], { allowFail: true }),
    );
  }

  const workspace = (session, label, cwd) =>
    cli([
      ...prefixOf(session),
      "workspace",
      "create",
      "--cwd",
      cwd,
      "--label",
      label,
      "--no-focus",
    ]).result;
  const ok = ["Reply with exactly the word OK."];

  // --- session `panes`: integration installed ---------------------------
  const codexWs = workspace("panes", "Codex work", folders["codex-work"]);
  await startAgent("codex", "panes", codexWs.root_pane.pane_id, ok);
  const claudeWs = workspace("panes", "Claude work", folders["claude-work"]);
  await startAgent("claude", "panes", claudeWs.root_pane.pane_id, ok);
  const duoWs = workspace("panes", "Pi duo", folders["pi-duo"]);
  const duoPane = duoWs.root_pane.pane_id;
  await startAgent("pi", "panes", duoPane, ok);
  // A second, shell-only pane in the same workspace: closing the Pi pane is not the last pane.
  cli([
    ...prefixOf("panes"),
    "pane",
    "split",
    duoPane,
    "--direction",
    "right",
    "--no-focus",
  ]);
  const soloWs = workspace("panes", "Pi solo", folders["pi-solo"]);
  const soloPane = soloWs.root_pane.pane_id;
  await startAgent("pi", "panes", soloPane, ok);
  // A shell pane whose foreground process runs elsewhere than the shell: `cwd` vs `foreground_cwd`.
  const subWs = workspace("panes", "Subshell", folders.subshell);
  const subPane = subWs.root_pane.pane_id;
  cli(
    [
      ...prefixOf("panes"),
      "pane",
      "run",
      subPane,
      `(cd '${elsewhere}' && sleep 3000)`,
    ],
    { json: false },
  );

  // --- session `plain`: no integration -----------------------------------
  const plainPiWs = workspace("plain", "Plain Pi", folders["plain-pi"]);
  await startAgent("pi", "plain", plainPiWs.root_pane.pane_id, ok);
  const plainCodexWs = workspace(
    "plain",
    "Plain Codex",
    folders["plain-codex"],
  );
  await startAgent("codex", "plain", plainCodexWs.root_pane.pane_id, ok);

  const agentsSaved = () =>
    savedPanes("panes").flatMap((ws) =>
      ws.tabs.flatMap((tab) =>
        Object.values(tab.panes).filter((pane) => pane.agent_session),
      ),
    );
  await waitFor("persisted agent sessions", () => agentsSaved().length >= 4);
  await waitFor("the shell pane to move", () => {
    const pane = paneOf("panes", subPane);
    return pane && pane.foreground_cwd !== pane.cwd;
  });
  await waitFor("persisted plain panes", () =>
    savedPanes("plain").some((ws) =>
      ws.tabs.some((tab) =>
        Object.values(tab.panes).some((pane) => pane.managed_agent_kind),
      ),
    ),
  );

  const files = {};
  const put = (name, text) => {
    files[name] = text;
  };
  const read = (file) => readFileSync(file, "utf8");
  const cap = (name, argv) => put(name, raw(argv).stdout);

  // Idle / done snapshot, saved panes, process info of every agent pane.
  cap("api-snapshot-panes.json", [...prefixOf("panes"), "api", "snapshot"]);
  put("cfg/herdr/sessions/panes/session.json", read(sessionFile("panes")));
  cap("session-list-running.json", ["session", "list", "--json"]);
  cap("api-snapshot-plain.json", [...prefixOf("plain"), "api", "snapshot"]);
  put("cfg/herdr/sessions/plain/session.json", read(sessionFile("plain")));
  const paneIds = {
    codex: codexWs.root_pane.pane_id,
    claude: claudeWs.root_pane.pane_id,
    duo: duoPane,
    solo: soloPane,
  };
  for (const [label, id] of Object.entries(paneIds)) {
    cap(`process-info-${label}.json`, [
      ...prefixOf("panes"),
      "pane",
      "process-info",
      "--pane",
      id,
    ]);
  }
  const duoInfo = cli([
    ...prefixOf("panes"),
    "pane",
    "process-info",
    "--pane",
    duoPane,
  ]).result.process_info;
  const duoPids = [
    duoInfo.shell_pid,
    ...duoInfo.foreground_processes.map((p) => p.pid),
  ];

  // Mid-turn `working`.
  cli([
    ...prefixOf("panes"),
    "agent",
    "prompt",
    `pi-${soloPane.replace(":", "-")}`,
    "Write a 400 word essay about harbors, then reply DONE.",
  ]);
  await waitFor(
    "the Pi pane to work",
    () => paneOf("panes", soloPane)?.agent_status === "working",
    20_000,
  );
  cap("api-snapshot-working.json", [...prefixOf("panes"), "api", "snapshot"]);
  cap("process-info-solo-working.json", [
    ...prefixOf("panes"),
    "pane",
    "process-info",
    "--pane",
    soloPane,
  ]);
  await waitFor(
    "the Pi turn to finish",
    () => {
      const status = paneOf("panes", soloPane)?.agent_status;
      return status === "idle" || status === "done";
    },
    180_000,
  );

  // Close one pane of a two-pane workspace (the Pi pane, not the last one).
  const closed = raw([...prefixOf("panes"), "pane", "close", duoPane]);
  put("pane-close-ok.json", closed.stdout);
  const aliveAfter = await (async () => {
    const started = Date.now();
    for (;;) {
      const alive = duoPids.filter(
        (pid) => spawnSync("ps", ["-p", String(pid)]).status === 0,
      );
      if (alive.length === 0 || Date.now() - started > 10_000) {
        return { alive, afterMs: Date.now() - started };
      }
      await sleep(100);
    }
  })();
  await waitFor(
    "the closed pane to leave session.json",
    () => !read(sessionFile("panes")).includes('"agent_name": "pi-w3-p1"'),
    15_000,
  );
  cap("api-snapshot-after-close.json", [
    ...prefixOf("panes"),
    "api",
    "snapshot",
  ]);
  put(
    "cfg-after-close/herdr/sessions/panes/session.json",
    read(sessionFile("panes")),
  );
  put(
    "pane-close-notfound.json",
    failed([...prefixOf("panes"), "pane", "close", "w9:p9"]),
  );
  put(
    "process-info-notfound.json",
    failed([...prefixOf("panes"), "pane", "process-info", "--pane", "w9:p9"]),
  );
  // The closed pane's own id again.
  put(
    "pane-close-again.json",
    failed([...prefixOf("panes"), "pane", "close", duoPane]),
  );

  // Close a workspace's last pane.
  const lastClose = raw([...prefixOf("panes"), "pane", "close", soloPane]);
  put("pane-close-last.json", lastClose.stdout);
  await waitFor(
    "the last pane's workspace to close",
    () =>
      !snapshotOf("panes")?.workspaces?.some(
        (ws) => ws.workspace_id === soloWs.workspace.workspace_id,
      ),
    15_000,
  );
  cap("workspace-list-after-last-close.json", [
    ...prefixOf("panes"),
    "workspace",
    "list",
  ]);
  cap("api-snapshot-after-last-close.json", [
    ...prefixOf("panes"),
    "api",
    "snapshot",
  ]);

  // F15: stop the server (agents idle, sessions saved), start it again, see what came back.
  const idleBefore = snapshotOf("panes").panes.filter((p) => p.agent);
  await waitFor(
    "persisted state before the restart",
    () => agentsSaved().length >= 2,
  );
  put("restart/session-before-stop.json", read(sessionFile("panes")));
  stopServer("panes");
  await waitFor("the panes server to stop", () => {
    const list = cli(["session", "list", "--json"], { allowFail: true });
    return list?.sessions?.find((s) => s.name === "panes")?.running === false;
  });
  put(
    "restart/session-list-stopped.json",
    raw(["session", "list", "--json"]).stdout,
  );
  put("restart/session-stopped.json", read(sessionFile("panes")));
  startServer("panes", {
    PI_CODING_AGENT_DIR: piHooks,
    CODEX_HOME: codexHooks,
  });
  await waitFor("the panes server again", () =>
    cli([...prefixOf("panes"), "workspace", "list"], { allowFail: true }),
  );
  await sleep(20_000);
  const after = snapshotOf("panes");
  put(
    "restart/api-snapshot-restored.json",
    raw([...prefixOf("panes"), "api", "snapshot"]).stdout,
  );
  const afterAgents = (after?.panes ?? []).filter((p) => p.agent);
  put(
    "restart/result.json",
    `${JSON.stringify(
      {
        note: "agent panes before the stop and 20 s after the server started again (herdr resume_agents_on_restore default)",
        before: idleBefore.map((p) => ({
          pane_id: p.pane_id,
          agent: p.agent,
          agent_status: p.agent_status,
          session: p.agent_session?.value,
        })),
        after: afterAgents.map((p) => ({
          pane_id: p.pane_id,
          agent: p.agent,
          agent_status: p.agent_status,
          session: p.agent_session?.value,
        })),
        resumedSameSession: idleBefore.map((p) => ({
          pane_id: p.pane_id,
          resumed: afterAgents.some(
            (a) =>
              a.pane_id === p.pane_id &&
              a.agent_session?.value === p.agent_session?.value,
          ),
        })),
      },
      null,
      2,
    )}\n`,
  );
  put(
    "meta.json",
    `${JSON.stringify(
      {
        herdr: version,
        recordedAt: new Date().toISOString(),
        panes: {
          codex: paneIds.codex,
          claude: paneIds.claude,
          piDuo: paneIds.duo,
          piSolo: paneIds.solo,
          subshell: subPane,
        },
        duoPidsAfterClose: aliveAfter,
        agents: ["pi", "claude", "codex"],
        note: "temp XDG_CONFIG_HOME / PI_CODING_AGENT_DIR / CODEX_HOME; paths rewritten to __ROOT__ / __HOME__; sessions: panes (integration), plain (none)",
      },
      null,
      2,
    )}\n`,
  );

  const scrub = (text) =>
    text
      .split(temp)
      .join("__ROOT__")
      .split(realpathSync(homedir()))
      .join("__HOME__")
      .split(`${userInfo().username}@${hostname().split(".")[0]}`)
      .join("user@host");
  rmSync(out, { recursive: true, force: true });
  for (const [name, text] of Object.entries(files)) {
    const scrubbed = scrub(text);
    if (
      scrubbed.includes(homedir()) ||
      scrubbed.includes("/private/tmp") ||
      scrubbed.includes(userInfo().username)
    ) {
      throw new Error(`${name}: an absolute path survived scrubbing`);
    }
    const path = join(out, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, scrubbed.endsWith("\n") ? scrubbed : `${scrubbed}\n`);
  }
  spawnSync("npx", ["biome", "format", "--write", out], {
    cwd: ROOT,
    stdio: "ignore",
  });
  console.log(`recorded herdr ${version} pane fixtures in ${out}`);
} catch (error) {
  failure = error;
} finally {
  stopServer("panes");
  stopServer("plain");
  await sleep(1500);
  for (const { child } of servers) {
    if (child.exitCode === null) child.kill("SIGKILL");
  }
  // Codex's managed daemons live on after their TUI: stop exactly those of the temp homes.
  for (const home of codexHomes) {
    spawnSync("codex", ["app-server", "daemon", "stop"], {
      env: { ...process.env, CODEX_HOME: home },
      stdio: "ignore",
    });
  }
  await sleep(1000);
  const leftovers = spawnSync("pgrep", ["-f", `${temp}/`], {
    encoding: "utf8",
  })
    .stdout.split("\n")
    .filter(Boolean)
    .map(Number)
    .filter((pid) => pid !== process.pid);
  for (const pid of leftovers) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }
  if (installedClaudeIntegration) {
    cli(["integration", "uninstall", "claude"], {
      json: false,
      allowFail: true,
    });
  }
  if (claudeSettingsBefore !== undefined) {
    const now = existsSync(claudeSettings)
      ? readFileSync(claudeSettings)
      : undefined;
    if (!now?.equals(claudeSettingsBefore)) {
      writeFileSync(claudeSettings, claudeSettingsBefore);
      console.log(`restored ${claudeSettings} from the pre-install copy`);
    }
    if (!readFileSync(claudeSettings).equals(claudeSettingsBefore)) {
      failure ??= new Error(`${claudeSettings} differs from before the run`);
    }
  }
  const claudeProjects = join(dirname(claudeSettings), "projects");
  const claudePrefix = `${claudeSlug(temp)}-`;
  try {
    for (const name of readdirSync(claudeProjects)) {
      if (name.startsWith(claudePrefix)) {
        rmSync(join(claudeProjects, name), { recursive: true, force: true });
      }
    }
  } catch {}
  if (!KEEP_TEMP) rmSync(temp, { recursive: true, force: true });
  else console.log(`kept ${temp}`);
}
if (failure) {
  console.error(failure instanceof Error ? failure.message : failure);
  process.exit(1);
}
