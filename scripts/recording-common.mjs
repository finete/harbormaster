// Shared plumbing of the fixture recorders (record-herdr-fixtures.mjs,
// record-herdr-panes.mjs, record-codex-locks.mjs): flags, waiting, a temp
// git repo, the herdr CLI in a temp XDG_CONFIG_HOME, the guard around
// Claude Code's real config dir, and writing scrubbed fixtures. Every
// recorder runs the real CLIs; nothing here imitates one.

import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const FIXTURES = join(
  ROOT,
  "packages",
  "core",
  "tests",
  "fixtures",
  "import",
);

/** `--name value` and `--switch` of this process's arguments. */
export function flags(argv = process.argv.slice(2)) {
  return {
    value: (name) => {
      const at = argv.indexOf(name);
      return at >= 0 ? argv[at + 1] : undefined;
    },
    has: (name) => argv.includes(name),
  };
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitFor(what, check, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
  }
}

export function git(argv, cwd) {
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

/** A temp repository on `main` with one empty commit. */
export function makeRepo(path) {
  mkdirSync(path, { recursive: true });
  git(["init", "-q", "-b", "main"], path);
  git(["commit", "-q", "--allow-empty", "-m", "init"], path);
  return path;
}

/** `--session <name>`, none for herdr's default session. */
export const sessionArgs = (session) =>
  session === "default" ? [] : ["--session", session];

/**
 * The herdr CLI against a temp config dir (`XDG_CONFIG_HOME = cfg`, every
 * `HERDR_*` variable unset so no inherited server is reached), plus the
 * servers it started (stopped by `stopAll`).
 */
export function herdrCli(binary, cfg) {
  const baseEnv = { ...process.env, XDG_CONFIG_HOME: cfg };
  for (const name of Object.keys(baseEnv)) {
    if (name.startsWith("HERDR_")) delete baseEnv[name];
  }
  const raw = (argv, extra = {}) => {
    const result = spawnSync(binary, argv, {
      env: { ...baseEnv, ...extra },
      encoding: "utf8",
    });
    return {
      stdout: result.stdout,
      stderr: result.stderr,
      status: result.status,
    };
  };
  const cli = (argv, { json = true, allowFail = false, extra = {} } = {}) => {
    const result = raw(argv, extra);
    if (result.status !== 0 && !allowFail) {
      throw new Error(
        `herdr ${argv.join(" ")} failed: ${result.stderr || result.stdout}`,
      );
    }
    if (!json) return result.stdout;
    try {
      return JSON.parse(result.stdout);
    } catch {
      if (allowFail) return undefined;
      throw new Error(`herdr ${argv.join(" ")}: not JSON: ${result.stdout}`);
    }
  };
  const servers = [];
  return {
    baseEnv,
    raw,
    cli,
    version() {
      const version = /(\d+\.\d+\.\d+\S*)/.exec(
        spawnSync(binary, ["--version"], { encoding: "utf8" }).stdout,
      )?.[1];
      if (!version) throw new Error("cannot read `herdr --version`");
      return version;
    },
    async startServer(session, extra = {}) {
      const child = spawn(binary, [...sessionArgs(session), "server"], {
        env: { ...baseEnv, ...extra },
        stdio: "ignore",
      });
      servers.push(child);
      await waitFor(`the ${session} server`, () =>
        cli([...sessionArgs(session), "workspace", "list"], {
          allowFail: true,
        }),
      );
    },
    stopServer(session) {
      cli([...sessionArgs(session), "server", "stop"], {
        json: false,
        allowFail: true,
      });
    },
    async stopAll(sessions) {
      for (const session of sessions) this.stopServer(session);
      await sleep(1500);
      for (const child of servers) {
        if (child.exitCode === null) child.kill("SIGKILL");
      }
    },
  };
}

/** Claude's project dir name for a cwd (`/` and `.` become `-`). */
export const claudeSlug = (cwd) => cwd.replace(/[^A-Za-z0-9]/g, "-");

/**
 * Claude Code keeps its login in its real config dir, so herdr's Claude
 * integration goes there: installed only when absent, uninstalled again,
 * `settings.json` restored byte-for-byte (`restore` returns an error when it
 * still differs), and the project dirs of the temp folders swept.
 */
export function claudeGuard(cli) {
  const dir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  const settings = join(dir, "settings.json");
  const before = existsSync(settings) ? readFileSync(settings) : undefined;
  let installed = false;
  return {
    dir,
    install() {
      const status = cli(["integration", "status"], { json: false });
      if (/^claude: not installed/m.test(status)) {
        cli(["integration", "install", "claude"], { json: false });
        installed = true;
      }
    },
    /** Undo the install and sweep `<projects>/<slug of tempRoot>-*`; an Error when settings.json differs. */
    restore(tempRoot) {
      if (installed) {
        cli(["integration", "uninstall", "claude"], {
          json: false,
          allowFail: true,
        });
      }
      let failure;
      if (before !== undefined) {
        const now = existsSync(settings) ? readFileSync(settings) : undefined;
        if (!now?.equals(before)) {
          writeFileSync(settings, before);
          console.log(`restored ${settings} from the pre-install copy`);
        }
        if (!readFileSync(settings).equals(before)) {
          failure = new Error(`${settings} differs from before the run`);
        }
      }
      const projects = join(dir, "projects");
      const prefix = `${claudeSlug(tempRoot)}-`;
      try {
        for (const name of readdirSync(projects)) {
          if (name.startsWith(prefix)) {
            rmSync(join(projects, name), { recursive: true, force: true });
          }
        }
      } catch {}
      return failure;
    },
  };
}

/**
 * Write `files` (name → text) into a fresh `out`, absolute paths rewritten
 * (`replacements`: [path, placeholder] pairs; the home folder → `__HOME__`
 * and `user@host` are always rewritten); refuses to write a file in which
 * the home folder, `/private/tmp` or the user name survived. Formats with
 * biome so re-recording stays lint-clean. `keep`: entries of `out` another
 * recorder owns (left in place).
 */
export function writeFixtures(out, files, replacements, keep = []) {
  const pairs = [
    ...replacements,
    [realpathSync(homedir()), "__HOME__"],
    [`${userInfo().username}@${hostname().split(".")[0]}`, "user@host"],
  ];
  const scrub = (text) =>
    pairs.reduce((acc, [from, to]) => acc.split(from).join(to), text);
  if (existsSync(out)) {
    for (const name of readdirSync(out)) {
      if (!keep.includes(name)) {
        rmSync(join(out, name), { recursive: true, force: true });
      }
    }
  }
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
}

/**
 * `herdr api snapshot` cut to what the import reader and its tests read:
 * each pane's identity, folder, agent, status and session, and each
 * workspace's id and label (herdr's layouts, scroll state and terminal
 * titles are left out). Values are kept exactly as herdr printed them.
 */
export function compactSnapshot(text) {
  const raw = JSON.parse(text);
  const snapshot = raw?.result?.snapshot ?? {};
  const pick = (object, keys) =>
    Object.fromEntries(
      keys.filter((k) => k in object).map((k) => [k, object[k]]),
    );
  return `${JSON.stringify(
    {
      id: raw.id,
      result: {
        snapshot: {
          workspaces: (snapshot.workspaces ?? []).map((ws) =>
            pick(ws, ["workspace_id", "label"]),
          ),
          panes: (snapshot.panes ?? []).map((pane) =>
            pick(pane, [
              "pane_id",
              "workspace_id",
              "tab_id",
              "cwd",
              "foreground_cwd",
              "agent",
              "agent_status",
              "agent_session",
            ]),
          ),
        },
      },
    },
    null,
    2,
  )}\n`;
}
