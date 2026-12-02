// Manager helper: adopts an agent session's own title as its task's title
// (docs/task-titles.md). Triggered by CoreManager when a turn ends and when
// the session ends; reads the title through the task's harness adapter and
// renames a task still titled from its prompt (or from an earlier session
// title). A title the user wrote, or the agent set with `set_task_title`,
// is never touched. Never throws into those commands.

import type { HarnessAdapter } from "../contracts/harness.js";
import type { CoreLogger } from "../contracts/logger.js";
import type { Task, WorkspaceBinding } from "../contracts/model.js";
import type {
  Clock,
  SessionFileAccess,
  TaskStateAccess,
} from "../contracts/services.js";
import {
  cleanAgentTitle,
  sessionTitleMayReplace,
} from "../engines/task-title.js";
import { logErrorMessage } from "../utilities/timed.js";
import { boundSessionFile, sessionCwd } from "./usage-runtime.js";

export interface TitleRuntimeDeps {
  tasks: TaskStateAccess;
  sessions: SessionFileAccess;
  clock: Clock;
  logger: CoreLogger;
  adapterFor(task: Task): Promise<HarnessAdapter | undefined>;
  bindingFor(taskId: string): Promise<WorkspaceBinding | undefined>;
  /** Emit `task-changed` (+ board) for a renamed task. */
  publish(task: Task): Promise<void>;
}

export class TitleRuntime {
  /** One read per task at a time; a trigger mid-read runs it once more after. */
  private readonly inFlight = new Map<
    string,
    { run: Promise<void>; again: boolean }
  >();

  constructor(private readonly deps: TitleRuntimeDeps) {}

  /** Adopt the task's session title when the task may take it. Never rejects. */
  sync(taskId: string): Promise<void> {
    const running = this.inFlight.get(taskId);
    if (running) {
      running.again = true;
      return running.run;
    }
    const entry = { run: Promise.resolve(), again: false };
    entry.run = (async () => {
      do {
        entry.again = false;
        await this.syncOnce(taskId).catch((error: unknown) => {
          this.deps.logger.warn(
            "session",
            `session title read failed for task ${taskId}`,
            { taskId, outcome: "failed", error: logErrorMessage(error) },
          );
        });
      } while (entry.again);
    })().finally(() => {
      if (this.inFlight.get(taskId) === entry) this.inFlight.delete(taskId);
    });
    this.inFlight.set(taskId, entry);
    return entry.run;
  }

  private async syncOnce(taskId: string): Promise<void> {
    const task = await this.deps.tasks.getTask(taskId);
    if (!task || !sessionTitleMayReplace(task.titleSource)) return;
    const adapter = await this.deps.adapterFor(task);
    if (!adapter?.readSessionTitle) return;
    const binding = await this.deps.bindingFor(taskId);
    const cwd = sessionCwd(task, binding);
    if (!binding || !cwd) return;
    const sessionPath =
      binding.sessionPath ??
      (await boundSessionFile(task, binding, adapter, this.deps.sessions));
    if (!binding.sessionId && !sessionPath) return;
    const title = cleanAgentTitle(
      await adapter.readSessionTitle({
        cwd,
        ...(binding.sessionId ? { sessionId: binding.sessionId } : {}),
        ...(sessionPath ? { sessionPath } : {}),
      }),
    );
    if (!title) return;
    const now = this.deps.clock.now().toISOString();
    let changed = false;
    const renamed = await this.deps.tasks.patchTask(taskId, (current) => {
      if (
        current.title === title ||
        !sessionTitleMayReplace(current.titleSource)
      ) {
        return undefined;
      }
      changed = true;
      return { ...current, title, titleSource: "session", updatedAt: now };
    });
    if (!renamed || !changed) return;
    this.deps.logger.info("session", `task ${taskId} named by its session`, {
      taskId,
      outcome: "recorded",
    });
    await this.deps.publish(renamed);
  }
}
