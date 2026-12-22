// Manager helper: the catch-up card's data (docs/catch-me-up.md). Remembers
// when a task was last looked at and, after a long enough break, gathers
// what the agent itself wrote about it. Never touches the task record.

import type { CatchUp } from "../contracts/catch-up.js";
import type { HarnessAdapter, SessionRecap } from "../contracts/harness.js";
import type { CoreLogger } from "../contracts/logger.js";
import type { Task, WorkspaceBinding } from "../contracts/model.js";
import type {
  CatchUpAccess,
  Clock,
  ConfigAccess,
  PresenceAccess,
  SessionFileAccess,
  TaskStateAccess,
} from "../contracts/services.js";
import {
  awayLongEnough,
  buildCatchUp,
  catchUpEnabled,
  reportedNote,
} from "../engines/catch-up.js";
import { logErrorMessage } from "../utilities/timed.js";
import { boundSessionFile, sessionCwd } from "./usage-runtime.js";

export interface CatchUpRuntimeDeps {
  marks?: CatchUpAccess;
  presence?: PresenceAccess;
  config: ConfigAccess;
  tasks: TaskStateAccess;
  sessions: SessionFileAccess;
  clock: Clock;
  logger: CoreLogger;
  adapterFor(task: Task): Promise<HarnessAdapter | undefined>;
  bindingFor(taskId: string): Promise<WorkspaceBinding | undefined>;
}

export class CatchUpRuntime {
  /** Mark writes run one at a time, so turning the feature off never races a write. */
  private writes: Promise<void> = Promise.resolve();

  constructor(private readonly deps: CatchUpRuntimeDeps) {}

  async get(taskId: string): Promise<CatchUp | undefined> {
    const config = await this.deps.config.load();
    if (!catchUpEnabled(config)) return undefined;
    const viewedAt = await this.deps.marks?.lastViewed(taskId);
    if (!viewedAt || !awayLongEnough(viewedAt, this.deps.clock.now(), config)) {
      return undefined;
    }
    const task = await this.deps.tasks.getTask(taskId);
    if (!task) return undefined;
    const [recap, record] = await Promise.all([
      this.readRecap(task),
      this.deps.presence?.read(taskId).catch(() => undefined),
    ]);
    return buildCatchUp({
      viewedAt,
      recap,
      report: reportedNote(record),
      runningTurn: record?.runningTurn === true && !record.ended,
    });
  }

  markViewed(taskId: string): Promise<void> {
    return this.write(async (marks) => {
      if (!catchUpEnabled(await this.deps.config.load())) return;
      if (!(await this.deps.tasks.getTask(taskId))) return;
      await marks.recordViewed(taskId, this.deps.clock.now().toISOString());
    });
  }

  forget(taskId: string): Promise<void> {
    return this.write((marks) => marks.remove(taskId));
  }

  forgetAll(): Promise<void> {
    return this.write((marks) => marks.removeAll());
  }

  private write(run: (marks: CatchUpAccess) => Promise<void>): Promise<void> {
    const { marks, logger } = this.deps;
    if (!marks) return Promise.resolve();
    this.writes = this.writes
      .then(() => run(marks))
      .catch((error: unknown) => {
        logger.warn("session", "catch-up mark write failed", {
          outcome: "failed",
          error: logErrorMessage(error),
        });
      });
    return this.writes;
  }

  private async readRecap(task: Task): Promise<SessionRecap | undefined> {
    try {
      const adapter = await this.deps.adapterFor(task);
      if (!adapter?.readSessionRecap) return undefined;
      const binding = await this.deps.bindingFor(task.id);
      const cwd = sessionCwd(task, binding);
      if (!binding || !cwd) return undefined;
      const sessionPath =
        binding.sessionPath ??
        (await boundSessionFile(task, binding, adapter, this.deps.sessions));
      return await adapter.readSessionRecap({
        cwd,
        ...(binding.sessionId ? { sessionId: binding.sessionId } : {}),
        ...(sessionPath ? { sessionPath } : {}),
      });
    } catch (error) {
      this.deps.logger.warn(
        "session",
        `session recap read failed for task ${task.id}`,
        {
          taskId: task.id,
          outcome: "failed",
          error: logErrorMessage(error),
        },
      );
      return undefined;
    }
  }
}
