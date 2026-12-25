// A cross-process lock: a directory (`mkdir` is the atomic "take it") holding
// one file that says who has it. Started as a port of pi-home's
// src/utilities/file-lock.ts.
//
// A process can quit or crash while holding the lock, so waiters take over a
// lock whose owner is gone (see `isAbandoned`). What keeps two of them from
// both getting in, or from removing a lock somebody just took:
//
// - the owner file's name is unique to one acquisition, so unlinking the owner
//   a waiter judged gone can never hit a newer owner;
// - the directory is only ever removed with `rmdir`, which fails while any
//   owner file is in it;
// - `mkdir` alone does not make a holder: the directory can be taken away
//   while still empty, and made again by somebody else. A holder is whoever
//   finds only its own owner file there after writing it. Of two that wrote,
//   the later one always sees both, so at most one goes ahead.
//
// Winning the `unlink` of a dead owner is not proof of being the only one to
// take its lock over: on APFS two concurrent unlinks of one file can both
// succeed, and the second `rmdir` then hits the next holder's empty directory.

import { randomUUID } from "node:crypto";
import {
  mkdir,
  readdir,
  readFile,
  rmdir,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";

/** How long a waiter tries before giving up. */
const WAIT_MS = 10_000;

/**
 * Age at which a lock that names no owner counts as abandoned: recording the
 * owner directly follows `mkdir`, so its process died in between (or while
 * releasing). Below `WAIT_MS`, so a waiter outlasts it.
 */
const UNOWNED_STALE_MS = 5_000;

interface LockOwner {
  pid: number;
  at: number;
  /** Absent in locks written by older versions (0.13.0 and earlier). */
  host?: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;

export async function withFileLock<T>(
  lockPath: string,
  action: () => Promise<T>,
  staleMs = 30_000,
): Promise<T> {
  await mkdir(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + WAIT_MS;
  let ownerFile = await tryAcquire(lockPath);
  while (!ownerFile) {
    // Checked on every pass: under contention a takeover can keep "freeing"
    // the lock for somebody else, so the waiter never reaches the sleep.
    if (Date.now() >= deadline)
      throw new Error(`Timed out waiting for state lock: ${lockPath}`);
    if (!(await removeIfAbandoned(lockPath, staleMs)))
      await sleep(20 + Math.floor(Math.random() * 30));
    ownerFile = await tryAcquire(lockPath);
  }
  try {
    return await action();
  } finally {
    await removeLock(lockPath, ownerFile);
  }
}

/** Takes the lock if it is free; resolves to this acquisition's owner file. */
async function tryAcquire(lockPath: string): Promise<string | undefined> {
  try {
    await mkdir(lockPath);
  } catch (error) {
    if (errorCode(error) === "EEXIST") return undefined;
    throw error;
  }
  const ownerName = `owner-${randomUUID()}`;
  const ownerFile = join(lockPath, ownerName);
  const owner: LockOwner = {
    pid: process.pid,
    at: Date.now(),
    host: hostname(),
  };
  try {
    await writeFile(ownerFile, JSON.stringify(owner));
    const owners = (await readdir(lockPath)).filter((name) =>
      name.startsWith("owner"),
    );
    if (owners.length === 1 && owners[0] === ownerName) return ownerFile;
  } catch (error) {
    // The directory was taken away before our file was in it: ENOENT, or
    // EINVAL when macOS removes it during the open.
    const code = errorCode(error);
    if (code !== "ENOENT" && code !== "EINVAL") {
      await removeLock(lockPath, ownerFile);
      throw error;
    }
  }
  await removeLock(lockPath, ownerFile);
  return undefined;
}

/** Removes the lock if its owner is gone; true when a retry is worth it right away. */
async function removeIfAbandoned(
  lockPath: string,
  staleMs: number,
): Promise<boolean> {
  try {
    // An owner file first: anything else (a stray .DS_Store) says nothing.
    const names = await readdir(lockPath);
    const name = names.find((entry) => entry.startsWith("owner")) ?? names[0];
    const ownerFile = name === undefined ? undefined : join(lockPath, name);
    const owner = ownerFile ? await readOwner(ownerFile) : undefined;
    const ageMs = Date.now() - (await stat(lockPath)).mtimeMs;
    if (!isAbandoned(owner, ageMs, staleMs)) return false;
    return await removeLock(lockPath, ownerFile);
  } catch (error) {
    // Released while we looked.
    if (errorCode(error) === "ENOENT") return true;
    throw error;
  }
}

function isAbandoned(
  owner: LockOwner | undefined,
  ageMs: number,
  staleMs: number,
): boolean {
  if (!owner) return ageMs > UNOWNED_STALE_MS;
  // A pid only means something on the machine it ran on.
  const local = owner.host === undefined || owner.host === hostname();
  if (local && !isProcessAlive(owner.pid)) return true;
  // The pid may have been reused, or belong to another machine.
  return ageMs > staleMs;
}

/** The recorded owner; undefined when the file does not (yet) hold one. */
async function readOwner(ownerFile: string): Promise<LockOwner | undefined> {
  const text = await readFile(ownerFile, "utf8");
  try {
    const owner = JSON.parse(text) as LockOwner | null;
    return Number.isInteger(owner?.pid) ? (owner as LockOwner) : undefined;
  } catch {
    return undefined;
  }
}

/** Signal 0 only probes: ESRCH = gone, EPERM = alive (another user's). */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) !== "ESRCH";
  }
}

/**
 * Removes one acquisition's owner file, then the directory unless another
 * acquisition is in it by now. When that file is already gone, so is this
 * acquisition: the directory is somebody else's and stays. True when the lock
 * may be free.
 */
async function removeLock(
  lockPath: string,
  ownerFile: string | undefined,
): Promise<boolean> {
  try {
    if (ownerFile) await unlink(ownerFile);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return true;
    throw error;
  }
  try {
    await rmdir(lockPath);
    return true;
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return true;
    if (code === "ENOTEMPTY" || code === "EEXIST") return false;
    throw error;
  }
}
