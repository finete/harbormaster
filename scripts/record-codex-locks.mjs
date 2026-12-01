#!/usr/bin/env node
// Records REAL Codex thread-writer locks for the process access's tests
// (docs/import.md R5, F16): starts `codex app-server --listen ws://…` in a
// TEMP `CODEX_HOME` (a copy of `auth.json` only, never the user's
// `~/.codex`), starts one thread over its WebSocket (`thread/start`, JSON-RPC)
// so the server holds `<home>/thread-writer-locks/<threadId>.lock`, and
// captures the raw output of the scans Harbormaster runs:
//
//   packages/core/tests/fixtures/import/codex-locks/<codex version>/
//     lsof-before.txt   `lsof +d <locks dir> -Fpn` + exit status, before a thread exists
//     lsof-held.txt     the same with the thread loaded (one `<threadId>.lock`)
//     ps-held.txt       `ps -axo pid=,lstart=,comm=,args=` rows of the holder
//     lsof-cwd.txt      `lsof -a -d cwd -p <holder> -Fpn`
//     ps-alive.txt      `ps -o pid= -p <holder>,<dead pid>` + exit status (alivePids)
//     ps-alive-none.txt `ps -o pid= -p <dead pid>` + exit status
//     meta.json         { codex, threadId, holderPid, recordedAt }
//
// The temp home path is `__CODEX_HOME__`, the temp cwd `__CWD__`. It stops
// exactly the server it started (SIGTERM) and removes the temp dir; no token
// is spent (`thread/start` makes no model call). Run from anywhere:
//
//   node scripts/record-codex-locks.mjs [--codex <path>] [--out <dir>] [--keep-temp]

import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
const CODEX = flag("--codex") ?? "codex";
const KEEP_TEMP = args.includes("--keep-temp");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const temp = realpathSync(mkdtempSync(join("/tmp", "hm-cxlock-")));
const home = join(temp, "home");
const cwd = join(temp, "cwd");
mkdirSync(home, { recursive: true });
mkdirSync(cwd, { recursive: true });
const realHome = process.env.CODEX_HOME || join(homedir(), ".codex");
copyFileSync(join(realHome, "auth.json"), join(home, "auth.json"));
const env = { ...process.env, CODEX_HOME: home };
const locksDir = join(home, "thread-writer-locks");

let server;
let failure;
try {
  const version = /(\d+\.\d+\.\d+\S*)/.exec(
    spawnSync(CODEX, ["--version"], { encoding: "utf8" }).stdout,
  )?.[1];
  if (!version) throw new Error("cannot read `codex --version`");
  const out =
    flag("--out") ??
    join(
      ROOT,
      "packages",
      "core",
      "tests",
      "fixtures",
      "import",
      "codex-locks",
      version,
    );

  const port = 20_000 + Math.floor(Math.random() * 20_000);
  server = spawn(CODEX, ["app-server", "--listen", `ws://127.0.0.1:${port}`], {
    env,
    cwd,
    stdio: "ignore",
  });
  const socket = await (async () => {
    const deadline = Date.now() + 30_000;
    for (;;) {
      try {
        const ws = new WebSocket(`ws://127.0.0.1:${port}`);
        await new Promise((resolve, reject) => {
          ws.onopen = resolve;
          ws.onerror = reject;
        });
        return ws;
      } catch {
        if (Date.now() > deadline) throw new Error("app-server did not listen");
        await sleep(300);
      }
    }
  })();
  const pending = new Map();
  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data));
    if (message.id !== undefined && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  };
  let nextId = 1;
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(
        () => reject(new Error(`${method}: timeout`)),
        30_000,
      );
      pending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });

  const scan = () => {
    const result = spawnSync("lsof", ["+d", locksDir, "-Fpn"], {
      encoding: "utf8",
    });
    return `${result.stdout}# exit ${result.status}\n`;
  };
  const initialized = await request("initialize", {
    clientInfo: { name: "harbormaster-recorder", version: "0" },
  });
  if (initialized.error) throw new Error(JSON.stringify(initialized.error));
  socket.send(JSON.stringify({ jsonrpc: "2.0", method: "initialized" }));
  const before = scan();

  const started = await request("thread/start", { cwd });
  if (started.error) throw new Error(JSON.stringify(started.error));
  const threadId = started.result?.thread?.id;
  if (!threadId) throw new Error(`no thread id in ${JSON.stringify(started)}`);
  await sleep(1500);
  if (!existsSync(join(locksDir, `${threadId}.lock`))) {
    throw new Error("the thread's lock file does not exist");
  }
  const held = scan();
  const holderPid = server.pid;
  if (!held.includes(`p${holderPid}`)) {
    throw new Error(`the holder is not the server we started:\n${held}`);
  }
  const ps = spawnSync("ps", ["-axo", "pid=,lstart=,comm=,args="], {
    encoding: "utf8",
  })
    .stdout.split("\n")
    .filter((line) => new RegExp(`^\\s*${holderPid}\\s`).test(line))
    .join("\n");
  const cwdScan = spawnSync(
    "lsof",
    ["-a", "-d", "cwd", "-p", String(holderPid), "-Fpn"],
    { encoding: "utf8" },
  ).stdout;
  // A pid that has certainly exited: a child that has finished.
  const deadPid = spawnSync("true").pid;
  const alive = spawnSync(
    "ps",
    ["-o", "pid=", "-p", `${holderPid},${deadPid}`],
    {
      encoding: "utf8",
    },
  );
  const none = spawnSync("ps", ["-o", "pid=", "-p", String(deadPid)], {
    encoding: "utf8",
  });
  socket.close();

  const scrub = (text) =>
    text.split(home).join("__CODEX_HOME__").split(cwd).join("__CWD__");
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const put = (name, text) => {
    const scrubbed = scrub(text);
    if (
      scrubbed.includes("/tmp/hm-cxlock") ||
      scrubbed.includes("/private/tmp")
    ) {
      throw new Error(`${name}: an absolute path survived scrubbing`);
    }
    writeFileSync(
      join(out, name),
      scrubbed.endsWith("\n") ? scrubbed : `${scrubbed}\n`,
    );
  };
  put("lsof-before.txt", before);
  put("lsof-held.txt", held);
  put("ps-held.txt", ps);
  put("lsof-cwd.txt", cwdScan);
  put("ps-alive.txt", `${alive.stdout}# exit ${alive.status}\n`);
  put("ps-alive-none.txt", `${none.stdout}# exit ${none.status}\n`);
  put(
    "meta.json",
    `${JSON.stringify(
      {
        codex: version,
        threadId,
        holderPid,
        deadPid,
        recordedAt: new Date().toISOString(),
        note: "codex app-server --listen ws:// in a temp CODEX_HOME; thread/start over its WebSocket; paths rewritten to __CODEX_HOME__ / __CWD__",
      },
      null,
      2,
    )}\n`,
  );
  console.log(`recorded codex ${version} lock fixtures in ${out}`);
} catch (error) {
  failure = error;
} finally {
  if (server && server.exitCode === null) {
    server.kill("SIGTERM");
    await sleep(1000);
    if (server.exitCode === null) server.kill("SIGKILL");
  }
  if (!KEEP_TEMP) rmSync(temp, { recursive: true, force: true });
  else console.log(`kept ${temp}`);
}
if (failure) {
  console.error(failure instanceof Error ? failure.message : failure);
  process.exit(1);
}
