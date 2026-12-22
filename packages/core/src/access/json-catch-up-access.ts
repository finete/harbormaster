// Resource Access: when each task was last looked at, one small file per
// task (docs/catch-me-up.md). Not a field on the task: a write every
// minute would take `tasks.lock`, move `updatedAt` and push the board.

import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { CatchUpAccess } from "../contracts/services.js";
import { readJson, writeJsonAtomic } from "../utilities/atomic-json.js";

export class JsonCatchUpAccess implements CatchUpAccess {
  constructor(private readonly root: string) {}

  async lastViewed(taskId: string): Promise<string | undefined> {
    const mark = await readJson<{ viewedAt?: unknown } | undefined>(
      this.pathFor(taskId),
      () => undefined,
    ).catch(() => undefined);
    const viewedAt = mark?.viewedAt;
    return typeof viewedAt === "string" && !Number.isNaN(Date.parse(viewedAt))
      ? viewedAt
      : undefined;
  }

  async recordViewed(taskId: string, at: string): Promise<void> {
    await writeJsonAtomic(this.pathFor(taskId), { viewedAt: at });
  }

  async remove(taskId: string): Promise<void> {
    await rm(this.pathFor(taskId), { force: true });
  }

  async removeAll(): Promise<void> {
    await rm(this.root, { recursive: true, force: true });
  }

  private pathFor(taskId: string): string {
    return join(this.root, `${taskId.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);
  }
}
