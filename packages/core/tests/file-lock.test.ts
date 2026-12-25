// utilities/file-lock.ts: a lock left behind by a process that quit or died
// while holding it must not block the next one (it made a relaunched app fail
// its first write with "Timed out waiting for state lock"), and taking one
// over must never let two holders in at once.

import { execFile, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withFileLock } from "../src/utilities/file-lock.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let dir: string;
let lock: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "harbormaster-file-lock-"));
  lock = join(dir, "tasks.lock");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** The pid of a process that has already exited. */
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;

/** A lock directory as some other process left it, `ageMs` old. */
async function leaveLock(owner?: object | string, ageMs = 0): Promise<void> {
  await mkdir(lock);
  if (owner !== undefined) {
    await writeFile(
      join(lock, "owner"),
      typeof owner === "string" ? owner : JSON.stringify(owner),
    );
  }
  const at = new Date(Date.now() - ageMs);
  await utimes(lock, at, at);
}

/** Whether a waiter is still waiting after a moment; then frees the lock and lets it finish. */
async function waits(): Promise<boolean> {
  let entered = false;
  const waiter = withFileLock(lock, async () => {
    entered = true;
  });
  // A sleep: "nothing happens" is the behavior under test.
  await sleep(300);
  const waited = !entered;
  await rm(lock, { recursive: true, force: true });
  await waiter;
  return waited;
}

/** Takes the lock; fails if that took anywhere near the 10 s waiter deadline. */
async function takesOverPromptly(): Promise<void> {
  const startedAt = Date.now();
  expect(await withFileLock(lock, async () => "ran")).toBe("ran");
  expect(Date.now() - startedAt).toBeLessThan(2_000);
  expect(existsSync(lock)).toBe(false);
}

describe("withFileLock: a lock left behind", () => {
  it("takes over the lock of a process that exited while holding it", async () => {
    const module = fileURLToPath(
      new URL("../src/utilities/file-lock.ts", import.meta.url),
    );
    const script = `
      import(${JSON.stringify(module)}).then(({ withFileLock }) =>
        withFileLock(${JSON.stringify(lock)}, async () => process.exit(0)));
    `;
    await promisify(execFile)(process.execPath, [
      "--import",
      "tsx",
      "-e",
      script,
    ]);
    expect(existsSync(lock)).toBe(true);
    await takesOverPromptly();
  });

  it("takes over a fresh lock whose recorded owner is dead (an older version's `owner` file)", async () => {
    await leaveLock({ pid: deadPid(), at: Date.now() });
    await takesOverPromptly();
  });

  it("takes over a lock whose process died before recording an owner, once it is old enough", async () => {
    await leaveLock(undefined, 6_000);
    await takesOverPromptly();
    await leaveLock("", 6_000); // created, never written
    await takesOverPromptly();
  });

  it("waits for a live owner, another machine's owner, and one still being recorded", async () => {
    // pid 1 is alive but not ours: probing it fails with EPERM.
    await leaveLock({ pid: 1, at: Date.now(), host: hostname() });
    expect(await waits()).toBe(true);
    // A pid says nothing about a process on another machine.
    await leaveLock({ pid: deadPid(), at: Date.now(), host: "another-mac" });
    expect(await waits()).toBe(true);
    await leaveLock();
    expect(await waits()).toBe(true);
  });

  it("lets one holder in at a time when many waiters find the same dead lock", async () => {
    for (let round = 0; round < 10; round += 1) {
      await leaveLock({ pid: deadPid(), at: Date.now() });
      let holders = 0;
      let most = 0;
      let runs = 0;
      await Promise.all(
        Array.from({ length: 12 }, () =>
          withFileLock(lock, async () => {
            holders += 1;
            most = Math.max(most, holders);
            await sleep(1);
            holders -= 1;
            runs += 1;
          }),
        ),
      );
      expect({ most, runs }).toEqual({ most: 1, runs: 12 });
      expect(await readdir(dir)).toEqual([]);
    }
  });

  it("a holder that lost its lock to age does not remove the next holder's", async () => {
    let finishSlow = () => {};
    const slow = withFileLock(
      lock,
      () =>
        new Promise<void>((resolve) => {
          finishSlow = resolve;
        }),
    );
    await expect.poll(() => existsSync(lock)).toBe(true);
    await withFileLock(
      lock,
      async () => {
        finishSlow();
        await slow;
        expect(existsSync(lock)).toBe(true);
      },
      50,
    );
    expect(existsSync(lock)).toBe(false);
  });
});
