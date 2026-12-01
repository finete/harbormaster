#!/usr/bin/env node
// Records REAL herdr state for the import reader's tests (docs/import.md
// "Fixtures and tests", F7): runs herdr's own headless servers against a
// TEMP `XDG_CONFIG_HOME` (never the user's `~/.config/herdr`), drives them
// through herdr's own CLI, and copies what herdr wrote into
//
//   packages/core/tests/fixtures/import/herdr/<version>/
//     cfg/herdr/session.json                  the default session's file
//     cfg/herdr/sessions/scratch/session.json a named session's file
//     session-list.json                       `herdr session list --json`, both running
//     session-list-scratch-stopped.json       the same after the named session stopped
//     api-snapshot-default.json               `herdr api snapshot` of the running default session
//     api-snapshot-scratch.json               ... of the named one (taken while it ran)
//     meta.json                               { version, recordedAt, agents }
//
// Absolute paths are rewritten to placeholders: `__ROOT__` (the temp root;
// `cfg/` lives under it) and `__HOME__`. Tests expand `__ROOT__` to a temp
// copy of `cfg/`, so the reader reads the files exactly as herdr wrote them.
//
// What it builds: a temp git repo with a linked worktree; in the default
// session a workspace "Billing rework" (custom name) on the worktree with a
// REAL Pi agent (three short prompts, so herdr records `agent_session`) and a
// second tab "tests" on the main checkout, plus an unnamed workspace on a
// plain folder, plus a workspace "Claude review" on a third worktree with a
// REAL Claude Code agent (three short prompts); in the named session
// `scratch` a workspace "Scratch notes" on a second worktree with a Pi agent.
//
// herdr records `agent_session` only through its agent integration, which
// writes into the user's real agent config. For Pi that is
// `~/.pi/agent/extensions/herdr-agent-state.ts`: the script installs it only
// when `herdr integration status` says it is absent and uninstalls it again,
// and deletes the Pi session files it created (`finally` also sweeps every
// Pi and Claude store dir of a folder under the temp root, so a failed run
// leaks nothing). For Claude Code it is
// `~/.claude/hooks/herdr-agent-state.sh` plus hook entries in
// `~/.claude/settings.json`: installed only when absent, uninstalled again,
// and `settings.json` is restored byte-for-byte from a copy taken before the
// install (the script refuses to finish if it differs).
// Spends a few tokens (needs a logged-in `pi` and `claude`). Stops every
// server it started; run from anywhere:
//
//   node scripts/record-herdr-fixtures.mjs [--herdr <path>] [--out <dir>] [--keep-temp]

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  claudeGuard,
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

// Under /tmp, not os.tmpdir(): herdr's unix socket path (sessions/<name>/herdr.sock)
// must stay under the ~104 byte sun_path limit.
const temp = realpathSync(mkdtempSync(join("/tmp", "hm-herdr-")));
const cfg = join(temp, "cfg");
mkdirSync(cfg, { recursive: true });
const herdrRun = herdrCli(flag.value("--herdr") ?? "herdr", cfg);
const herdr = herdrRun.cli;
const claude = claudeGuard(herdr);

function listPaneSessions(file) {
  try {
    const snapshot = JSON.parse(readFileSync(file, "utf8"));
    return snapshot.workspaces.flatMap((workspace) =>
      workspace.tabs.flatMap((tab) =>
        Object.values(tab.panes).flatMap((pane) =>
          pane.agent_session ? [pane.agent_session] : [],
        ),
      ),
    );
  } catch {
    return [];
  }
}

/** Starts a `kind` agent (`pi`, `claude`) in `pane` of `session` and prompts it. */
async function startAgent(kind, session, pane, prompts) {
  const prefix = session === "default" ? [] : ["--session", session];
  const name = `${kind}-${session}`;
  const start = [
    ...prefix,
    "agent",
    "start",
    name,
    "--kind",
    kind,
    "--pane",
    pane,
    "--timeout",
    "90000",
  ];
  try {
    herdr(start);
  } catch (error) {
    // Claude Code asks whether to trust a new folder before it takes input
    // (herdr: "blocked during startup"). Inside herdr the cursor starts on
    // "No, exit": answer like a user, Down to "Yes, I trust this folder",
    // then Enter.
    const screen = herdr([...prefix, "agent", "read", name], {
      json: false,
      allowFail: true,
    });
    if (kind !== "claude" || !/trust this folder/i.test(screen ?? "")) {
      throw error;
    }
    herdr([...prefix, "agent", "send-keys", name, "down"], { json: false });
    await sleep(500);
    herdr([...prefix, "agent", "send-keys", name, "enter"], { json: false });
    herdr(
      [
        ...prefix,
        "agent",
        "wait",
        name,
        "--until",
        "idle",
        "--timeout",
        "60000",
      ],
      { json: false },
    );
  }
  for (const prompt of prompts) {
    herdr([
      ...prefix,
      "agent",
      "prompt",
      name,
      prompt,
      "--wait",
      "--timeout",
      "180000",
    ]);
  }
}

const piSessionFiles = new Set();
let installedPiIntegration = false;
/** Pi's store dirs for every folder under the temp root (swept in `finally`, success or not; Claude's by `claude.restore`). */
function sweepPiStore() {
  const root = join(
    process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"),
    "sessions",
  );
  const prefix = `--${temp.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}-`;
  let names = [];
  try {
    names = readdirSync(root);
  } catch {}
  for (const name of names) {
    if (name.startsWith(prefix)) {
      rmSync(join(root, name), { recursive: true, force: true });
    }
  }
}
let failure;

try {
  const version = herdrRun.version();
  const out = flag.value("--out") ?? join(FIXTURES, "herdr", version);

  // The temp project: a repo, a linked worktree for the default session, one
  // for the named session, and a plain folder.
  const repo = makeRepo(join(temp, "billing-service"));
  const worktree = join(temp, "worktrees", "billing-rework");
  const scratchTree = join(temp, "worktrees", "scratch-notes");
  const claudeTree = join(temp, "worktrees", "claude-review");
  git(["worktree", "add", "-q", "-b", "billing-rework", worktree], repo);
  git(["worktree", "add", "-q", "-b", "scratch-notes", scratchTree], repo);
  git(["worktree", "add", "-q", "-b", "claude-review", claudeTree], repo);

  const plain = join(temp, "plain-folder");
  mkdirSync(plain);

  if (
    /^pi: not installed/m.test(
      herdr(["integration", "status"], { json: false }),
    )
  ) {
    herdr(["integration", "install", "pi"], { json: false });
    installedPiIntegration = true;
  }
  claude.install();

  await herdrRun.startServer("default");
  await herdrRun.startServer("scratch");

  const three = [
    "Reply with exactly the word OK.",
    "Reply with exactly the word TWO.",
    "Reply with exactly the word THREE.",
  ];
  const workspace = (prefix, cwd, label) =>
    herdr([
      ...prefix,
      ...["workspace", "create", "--cwd", cwd],
      ...(label ? ["--label", label] : []),
      "--no-focus",
    ]).result;

  // Default session.
  const billing = workspace([], worktree, "Billing rework");
  await startAgent("pi", "default", billing.root_pane.pane_id, three);
  herdr([
    ...["tab", "create", "--workspace", billing.workspace.workspace_id],
    ...["--cwd", repo, "--label", "tests", "--no-focus"],
  ]);
  workspace([], plain);
  const review = workspace([], claudeTree, "Claude review");
  await startAgent("claude", "default", review.root_pane.pane_id, three);

  // Named session.
  const notes = workspace(
    ["--session", "scratch"],
    scratchTree,
    "Scratch notes",
  );
  await startAgent("pi", "scratch", notes.root_pane.pane_id, three.slice(0, 1));

  // Wait until herdr has persisted the agent sessions.
  const defaultFile = join(cfg, "herdr", "session.json");
  const scratchFile = join(cfg, "herdr", "sessions", "scratch", "session.json");
  await waitFor(
    "persisted default session",
    () =>
      listPaneSessions(defaultFile).some((s) => s.agent === "pi") &&
      listPaneSessions(defaultFile).some((s) => s.agent === "claude") &&
      JSON.parse(readFileSync(defaultFile, "utf8")).workspaces.length === 3,
  );
  await waitFor(
    "persisted scratch session",
    () => listPaneSessions(scratchFile).length > 0,
  );
  for (const file of [defaultFile, scratchFile]) {
    for (const session of listPaneSessions(file)) {
      if (session.kind === "path" && session.agent === "pi") {
        piSessionFiles.add(session.value);
      }
    }
  }

  const files = {
    "api-snapshot-default.json": herdr(["api", "snapshot"], { json: false }),
    "api-snapshot-scratch.json": herdr(
      ["--session", "scratch", "api", "snapshot"],
      { json: false },
    ),
    "session-list.json": herdr(["session", "list", "--json"], { json: false }),
  };
  herdrRun.stopServer("scratch");
  await waitFor("the scratch server to stop", () => {
    const list = herdr(["session", "list", "--json"]);
    return list.sessions.find((s) => s.name === "scratch")?.running === false;
  });
  files["session-list-scratch-stopped.json"] = herdr(
    ["session", "list", "--json"],
    { json: false },
  );
  files["cfg/herdr/session.json"] = readFileSync(defaultFile, "utf8");
  files["cfg/herdr/sessions/scratch/session.json"] = readFileSync(
    scratchFile,
    "utf8",
  );
  files["meta.json"] = `${JSON.stringify(
    {
      herdr: version,
      recordedAt: new Date().toISOString(),
      agents: ["pi", "claude"],
      note: "temp XDG_CONFIG_HOME; absolute paths rewritten to __ROOT__ / __HOME__",
    },
    null,
    2,
  )}\n`;
  // `panes/` belongs to record-herdr-panes.mjs.
  writeFixtures(out, files, [[temp, "__ROOT__"]], ["panes"]);
  console.log(`recorded herdr ${version} fixtures in ${out}`);
} catch (error) {
  failure = error;
} finally {
  await herdrRun.stopAll(["scratch", "default"]);
  if (installedPiIntegration) {
    herdr(["integration", "uninstall", "pi"], { json: false, allowFail: true });
  }
  // The user's Claude settings come back exactly as they were.
  failure ??= claude.restore(temp);
  sweepPiStore();
  for (const file of piSessionFiles) {
    rmSync(file, { force: true });
    const dir = dirname(file);
    try {
      if (existsSync(dir) && readdirSync(dir).length === 0) rmdirSync(dir);
    } catch {}
  }
  if (!KEEP_TEMP) rmSync(temp, { recursive: true, force: true });
  else console.log(`kept ${temp}`);
}
if (failure) {
  console.error(failure instanceof Error ? failure.message : failure);
  process.exit(1);
}
