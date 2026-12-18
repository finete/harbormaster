// The command registry table (docs/commands.md; contracts/command-registry.ts):
// one entry per operation agents, automations and inbox buttons can run, each
// a thin mapping onto an existing `CoreCommands` method. What the registry
// itself owns: argument validation against each entry's schema, the caller
// rules (agents never finish or delete their own task, never run a stage's
// on-entry action; `agents: false` entries are the user's; only the user
// ever loses work), and one confirmation step for destructive entries. CoreManager
// runs it (`runCommand`) and records the audit line; frontends reach it only
// through `CoreCommands.runCommand`.

import { Ajv, type ErrorObject, type ValidateFunction } from "ajv";
import type {
  CommandCaller,
  CommandInfo,
  CommandInputSchema,
  RunCommandResult,
} from "../contracts/command-registry.js";
import {
  type CoreCommands,
  isToDoneConfirmation,
  type ReopenTaskInput,
  type ToDoneOptions,
  type ToDoneResult,
} from "../contracts/commands.js";
import type { InboxButton, InboxItem } from "../contracts/inbox.js";
import type { PullRequestRole, Task } from "../contracts/model.js";
import type { StageMoveOptions, TaskOutcome } from "../contracts/stages.js";

/** How `finishWithoutForce` ends the task. */
export interface FinishTaskOptions {
  outcome: TaskOutcome;
  /** Land it archived (or archive it when already Done). */
  archive: boolean;
  protectedPaths: readonly string[];
  touch: boolean;
}

/**
 * What an entry may use beyond the command API. `touch: false` marks an
 * edit the user did not make (an automation's): it never counts as touching
 * an imported task, so Undo import still offers it.
 */
export interface CommandHost {
  commands: CoreCommands;
  /** Files an inbox item (CoreManager's own `addInboxItem`). */
  postInboxItem(
    fields: Omit<InboxItem, "id" | "createdAt">,
  ): Promise<InboxItem>;
  moveTask(
    taskId: string,
    stageId: string,
    options: StageMoveOptions,
    touch: boolean,
  ): Promise<Task>;
  renameTask(taskId: string, title: string, touch: boolean): Promise<Task>;
  setTaskParent(
    taskId: string,
    parentTaskId: string | null,
    touch: boolean,
  ): Promise<Task>;
  reopenTask(
    taskId: string,
    input: ReopenTaskInput | undefined,
    touch: boolean,
  ): Promise<{ task: Task; warning?: string }>;
  /**
   * Done / Drop / Archive that never forces (agents, automations): throws,
   * leaving the task where it is, when its cleanup is refused.
   */
  finishWithoutForce(
    taskId: string,
    options: FinishTaskOptions,
  ): Promise<{ task: Task; warning?: string }>;
}

export interface CommandRunContext {
  host: CommandHost;
  caller: CommandCaller;
  protectedPaths: readonly string[];
  /** The caller said yes to the question (the automation executor always does). */
  confirmed: boolean;
  /**
   * The user pressed a button on an agent's item: an `inbox.post` it runs
   * posts an agent's item (that agent's buttons, asking before they run),
   * never a plain one whose buttons run on press.
   */
  forAgent?: CommandCaller;
}

interface CommandSpec extends CommandInfo {
  /**
   * The argument naming a task an agent may not run this on when it is the
   * agent's own (Done / Drop / Archive / Delete: the user or an automation
   * finishes a task; the agent reports with `report_status`).
   */
  notOwnTask?: string;
  /**
   * Never from an automation action: `board.refresh` runs automations, so
   * an action awaiting it would wait on the refresh it runs inside.
   */
  automations?: false;
  /** Destructive entry that builds its own question (with what it will lose). */
  asksItself?: true;
  run(
    args: Record<string, unknown>,
    context: CommandRunContext,
  ): Promise<RunCommandResult>;
}

const TASK_ID = {
  type: "string",
  minLength: 1,
  description: "Task id",
} as const;

function done(
  summary: string,
  extra: { result?: unknown; taskId?: string } = {},
): RunCommandResult {
  return { status: "done", summary, ...extra };
}

function str(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" ? value : undefined;
}

function requireStr(args: Record<string, unknown>, key: string): string {
  const value = str(args, key);
  if (value === undefined) throw new Error(`${key} is required`);
  return value;
}

/** Only an automation's edit is not somebody touching the task. */
function touches(caller: CommandCaller): boolean {
  return caller.kind !== "automation";
}

/** Commands that change where a task is (stage, Done, archived, gone), by the argument naming it. */
const MOVING_COMMANDS: ReadonlySet<string> = new Set([
  "task.move",
  "task.done",
  "task.drop",
  "task.archive",
  "task.reopen",
  "task.delete",
]);

/** The task a `run` action's command would move, if its command moves one. */
export function movingTaskOf(run: {
  command?: unknown;
  args?: unknown;
}): string | undefined {
  const args = run.args as Record<string, unknown> | undefined;
  return typeof run.command === "string" &&
    MOVING_COMMANDS.has(run.command) &&
    typeof args?.taskId === "string"
    ? args.taskId
    : undefined;
}

async function taskTitle(
  commands: CoreCommands,
  taskId: string,
): Promise<string> {
  const task = await commands.getTask(taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  return task.title;
}

/**
 * Done / Drop / Archive through the registry. Unconfirmed calls never act
 * (`completeTask` returns both questions before anything happens), so the
 * first call only collects the question: the active tasks below it (left on
 * the board, nested, agents still running: the registry stops no process)
 * and what Done will remove. Confirmed answers both at once.
 *
 * Refused for every caller while a live pane or a warm session (one kept
 * running after its tab closed) holds the worktree: the registry ends
 * neither, and a forced cleanup deferred until the pane
 * closes would discard whatever was written there in the meantime (the
 * board's Done ends both first). Agents and automations never lose work:
 * a Done that would discard changes is left to the user, and theirs never
 * forces (`finishWithoutForce`, the path of an automation's `move: done`,
 * which also keeps an unmerged branch): the user's Done retries a failed
 * cleanup with force, which would discard changes made since the question.
 */
async function finishTask(
  verb: "Done" | "Drop" | "Archive",
  args: Record<string, unknown>,
  context: CommandRunContext,
): Promise<RunCommandResult> {
  const { commands } = context.host;
  const taskId = requireStr(args, "taskId");
  const task = await commands.getTask(taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  const { title } = task;
  if (verb !== "Archive" && task.phase === "done") {
    // Done again would only flip its outcome (completed ↔ dropped).
    throw new Error(
      `${verb} of "${title}": it is already Done; reopen it with task.reopen first`,
    );
  }
  const call = (force: ToDoneOptions["force"]): Promise<ToDoneResult> => {
    const options: ToDoneOptions = {
      protectedPaths: [...context.protectedPaths],
      ...(force ? { force } : {}),
    };
    return verb === "Archive"
      ? commands.archiveTask(taskId, options)
      : commands.toDone(taskId, {
          ...options,
          outcome: verb === "Drop" ? "dropped" : "completed",
        });
  };
  const lines: string[] = [];
  let question = await call(
    context.confirmed ? { leaveChildren: true } : undefined,
  );
  if (
    isToDoneConfirmation(question) &&
    question.requiresConfirmation === "activeChildren"
  ) {
    const active = question.activeTasks ?? [];
    lines.push(
      `${active.length} active task${active.length === 1 ? "" : "s"} below it stay on the board, nested under it, agents still running: ${active.map((task) => task.title).join(", ")}`,
    );
    question = await call({ leaveChildren: true });
  }
  if (!isToDoneConfirmation(question)) {
    // Nothing to ask (an archived task archived again): already the case.
    return done(`${verb}: ${title} (nothing to do)`, { taskId });
  }
  if (question.closesPane) {
    throw new Error(
      `${verb} of "${title}": its worktree is in use by an open pane or by a session still running after its tab was closed. Use ${verb} on the board, which ends them first.`,
    );
  }
  // An unmerged branch is no reason to refuse: only the user's Done
  // deletes it, the never-forcing path below keeps it.
  if (context.caller.kind !== "user" && question.discardsChanges) {
    throw new Error(
      `${verb} of "${title}" would discard uncommitted changes: only the user can do that (from the app, or an inbox button they press)`,
    );
  }
  if (context.confirmed && context.caller.kind !== "user") {
    const result = await context.host
      .finishWithoutForce(taskId, {
        outcome: verb === "Drop" ? "dropped" : "completed",
        archive: verb === "Archive",
        protectedPaths: context.protectedPaths,
        touch: touches(context.caller),
      })
      .catch((error: unknown) => {
        throw new Error(
          `${verb} of "${title}": ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    const warning = result.warning ? ` (${result.warning})` : "";
    return done(`${verb}: ${title}${warning}`, { result: result.task, taskId });
  }
  if (context.confirmed) {
    const result = await call({ confirmed: true, leaveChildren: true });
    if (isToDoneConfirmation(result)) {
      throw new Error(`${verb} of "${title}" still needs an answer`);
    }
    const warning = result.warning ? ` (${result.warning})` : "";
    return done(`${verb}: ${title}${warning}`, {
      result: result.task,
      taskId,
    });
  }
  lines.push(...(question.lines ?? []));
  return {
    status: "needs-confirmation",
    title: `${verb} "${title}"?`,
    message: question.detail,
    lines,
  };
}

/** Built-in button actions an `inbox.post` item may carry (besides `run`). */
const POSTABLE_ACTIONS = ["openTask", "createTask", "dismiss", "snooze"];

const SPECS: readonly CommandSpec[] = [
  {
    id: "task.get",
    title: "Get a task",
    description: "One task by id: title, type, phase, stage, branch, PR.",
    effect: "read",
    inputSchema: {
      type: "object",
      properties: { taskId: TASK_ID },
      required: ["taskId"],
      additionalProperties: false,
    },
    async run(args, { host }) {
      const taskId = requireStr(args, "taskId");
      const task = await host.commands.getTask(taskId);
      if (!task) throw new Error(`Task not found: ${taskId}`);
      return done(`${task.title} (${task.phase}, stage ${task.stage})`, {
        result: task,
        taskId,
      });
    },
  },
  {
    id: "task.stages",
    title: "List a task's stages",
    description:
      "The stages of the task's type `task.move` can target, with whether each is available now and what entering it does.",
    effect: "read",
    inputSchema: {
      type: "object",
      properties: { taskId: TASK_ID },
      required: ["taskId"],
      additionalProperties: false,
    },
    async run(args, { host }) {
      const taskId = requireStr(args, "taskId");
      const options = await host.commands.listStageOptions(taskId);
      const summary = options
        .map(
          (option) =>
            `${option.stageId} (${option.label}, ${option.phase})${option.available ? "" : ` unavailable: ${option.unavailableReason ?? "not now"}`}`,
        )
        .join("; ");
      return done(summary || "No stages", { result: options, taskId });
    },
  },
  {
    id: "task.create",
    title: "Create a task",
    description:
      "A new task on the board. `start` puts it In progress with its worktree set up; no agent runs until the user opens it (`task.launch` starts one). `pr` (number or URL) binds it to a pull request; `role: reviewer` makes a review task (`role` needs `pr`).",
    effect: "write",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", minLength: 1 },
        prompt: { type: "string", description: "The agent's first prompt" },
        type: { type: "string", minLength: 1, description: "Task type id" },
        repository: { type: "string", description: "Repository id" },
        pr: { type: ["integer", "string"], minLength: 1 },
        role: { enum: ["author", "reviewer"] },
        start: {
          type: "boolean",
          description:
            "In progress with its worktree, not Backlog (starts no agent)",
        },
      },
      required: ["title"],
      dependencies: { role: ["pr"] },
      additionalProperties: false,
    },
    async run(args, { host }) {
      const prompt = str(args, "prompt");
      const type = str(args, "type");
      const repository = str(args, "repository");
      const task = await host.commands.createTaskFromAction({
        title: requireStr(args, "title"),
        ...(prompt !== undefined ? { prompt } : {}),
        ...(type ? { type } : {}),
        ...(repository ? { repository } : {}),
        ...(args.pr !== undefined ? { pr: args.pr as number | string } : {}),
        ...(args.role ? { role: args.role as "author" | "reviewer" } : {}),
        ...(args.start === true ? { start: true } : {}),
      });
      return done(`Created: ${task.title}`, { result: task, taskId: task.id });
    },
  },
  {
    id: "task.launch",
    title: "Launch an agent on a new task",
    description:
      "Create a task and queue its agent to start in the background (the app picks it up), with `prompt` as its objective; the kickoff contract is appended. `repository` is a repository id from the board, or `none` for a scratch task. `parentTaskId` nests it under that task (an agent may only nest under its own task). `pr` binds an existing pull request (`role: reviewer` reviews it; `role` needs `pr`). For agents, launch_task does the same with more checks.",
    effect: "write",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", minLength: 1 },
        prompt: {
          type: "string",
          pattern: "\\S",
          description: "Self-sufficient instructions for the agent",
        },
        repository: {
          type: "string",
          minLength: 1,
          description: 'Repository id, or "none"',
        },
        type: { type: "string", minLength: 1, description: "Task type id" },
        parentTaskId: {
          type: "string",
          minLength: 1,
          description: "Nest under this task (a child launch)",
        },
        pr: { type: "integer", minimum: 1, description: "PR number" },
        role: { enum: ["author", "reviewer"] },
        harness: { type: "string", minLength: 1, description: "Agent id" },
        model: { type: "string", minLength: 1 },
      },
      required: ["title", "prompt", "repository"],
      dependencies: { role: ["pr"] },
      additionalProperties: false,
    },
    async run(args, { host, caller }) {
      const parentTaskId = str(args, "parentTaskId");
      if (
        caller.kind === "agent" &&
        parentTaskId &&
        parentTaskId !== caller.taskId
      ) {
        throw new Error(
          "task.launch: an agent may only nest a launch under its own task",
        );
      }
      const repository = requireStr(args, "repository");
      const type = str(args, "type");
      const harness = str(args, "harness");
      const model = str(args, "model");
      const role = str(args, "role") as PullRequestRole | undefined;
      // Provenance only (no nesting) when an agent launches standalone.
      const fromTaskId = parentTaskId ?? caller.taskId;
      const task = await host.commands.launchTask({
        relation: parentTaskId ? "child" : "standalone",
        ...(fromTaskId ? { fromTaskId } : {}),
        title: requireStr(args, "title"),
        prompt: requireStr(args, "prompt"),
        repository:
          repository === "none" ? { none: true } : { repositoryId: repository },
        ...(type ? { type } : {}),
        ...(typeof args.pr === "number" ? { pullRequest: args.pr } : {}),
        ...(role ? { role } : {}),
        ...(harness ? { harness } : {}),
        ...(model ? { model } : {}),
      });
      return done(`Launched (queued): ${task.title}`, {
        result: task,
        taskId: task.id,
      });
    },
  },
  {
    id: "task.move",
    title: "Move a task to a stage",
    description:
      "Move a task to another stage of its type (a stage id from `task.stages`, or a phase id: backlog, in-progress, waiting). Never into or out of Done: use task.done / task.drop / task.reopen. `inputs` and `environmentId` must be ones the stage takes (`task.stages` lists them). Agents may move their own task. `enter` runs the stage's on-entry action (push + open PR, merge); default true for a person, false for automations; agents cannot pass `enter: true`.",
    effect: "write",
    inputSchema: {
      type: "object",
      properties: {
        taskId: TASK_ID,
        stage: { type: "string", minLength: 1 },
        enter: { type: "boolean" },
        inputs: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Values for the stage's input fields",
        },
        environmentId: {
          type: "string",
          description: "Deploy stages: the environment to enter",
        },
      },
      required: ["taskId", "stage"],
      additionalProperties: false,
    },
    async run(args, { host, caller }) {
      const taskId = requireStr(args, "taskId");
      if (caller.kind === "agent" && args.enter === true) {
        // On-entry actions push, open PRs and merge: landing is the user's
        // (or their automation's). An agent asks with an inbox button.
        throw new Error(
          "task.move: agents cannot run a stage's on-entry action (enter: true). Move without it, or post an inbox button the user presses.",
        );
      }
      const enter =
        typeof args.enter === "boolean" ? args.enter : caller.kind === "user";
      const stageId = requireStr(args, "stage");
      const environmentId = str(args, "environmentId");
      const inputs = args.inputs as Record<string, string> | undefined;
      const current = await host.commands.getTask(taskId);
      if (!current) throw new Error(`Task not found: ${taskId}`);
      if (current.phase === "done") {
        // Leaving Done is a reopen: its worktree and session come back.
        throw new Error(
          `task.move: "${current.title}" is Done; reopen it with task.reopen`,
        );
      }
      if (inputs || environmentId) {
        // Fields a stage does not take would be dropped without a word.
        const options = await host.commands.listStageOptions(taskId);
        const target =
          options.find((option) => option.stageId === stageId) ??
          options.find((option) => option.phase === stageId);
        const fields = new Set(target?.fields.map((field) => field.id));
        const unknown = Object.keys(inputs ?? {}).filter(
          (key) => !fields.has(key),
        );
        if (unknown.length) {
          throw new Error(
            `task.move: stage "${stageId}" takes no input ${unknown.map((key) => `"${key}"`).join(", ")}${fields.size ? ` (inputs: ${[...fields].join(", ")})` : ""}`,
          );
        }
        if (environmentId && !target?.environments?.includes(environmentId)) {
          throw new Error(
            target?.environments
              ? `task.move: unknown environment "${environmentId}" (environments: ${target.environments.join(", ")})`
              : `task.move: stage "${stageId}" takes no environment`,
          );
        }
      }
      // An automation's move never marks an imported task as touched by
      // the user (Undo import keeps touched tasks), like its `move` action.
      const task = await host.moveTask(
        taskId,
        stageId,
        {
          enter,
          ...(inputs ? { inputs } : {}),
          ...(environmentId ? { environmentId } : {}),
        },
        touches(caller),
      );
      return done(`Moved ${task.title} to ${task.stage}`, {
        result: task,
        taskId,
      });
    },
  },
  {
    id: "task.rename",
    title: "Rename a task",
    description:
      "Set a task's title. From an agent it never replaces a title the user wrote (docs/task-titles.md).",
    effect: "write",
    inputSchema: {
      type: "object",
      properties: { taskId: TASK_ID, title: { type: "string", minLength: 1 } },
      required: ["taskId", "title"],
      additionalProperties: false,
    },
    async run(args, { host, caller }) {
      const taskId = requireStr(args, "taskId");
      const title = requireStr(args, "title");
      if (caller.kind === "agent") {
        const result = await host.commands.setTaskTitleFromAgent(taskId, title);
        return done(
          result.applied
            ? `Renamed to ${result.title}`
            : `Kept the user's title: ${result.title}`,
          { result, taskId },
        );
      }
      const task = await host.renameTask(taskId, title, touches(caller));
      return done(`Renamed to ${task.title}`, { result: task, taskId });
    },
  },
  {
    id: "task.setParent",
    title: "Nest a task under another",
    description:
      "Make a task (with its subtree) a child of `parentTaskId`, or standalone again with `null`. Lineage only: branch, worktree and session stay.",
    effect: "write",
    inputSchema: {
      type: "object",
      properties: {
        taskId: TASK_ID,
        parentTaskId: { type: ["string", "null"] },
      },
      required: ["taskId", "parentTaskId"],
      additionalProperties: false,
    },
    async run(args, { host, caller }) {
      const taskId = requireStr(args, "taskId");
      const parent = str(args, "parentTaskId") ?? null;
      const task = await host.setTaskParent(taskId, parent, touches(caller));
      return done(
        parent
          ? `Nested ${task.title} under ${parent}`
          : `${task.title} is standalone`,
        { result: task, taskId },
      );
    },
  },
  {
    id: "task.reopen",
    title: "Reopen a Done task",
    description:
      "Bring a Done task back; `objective` becomes its session's first message.",
    effect: "write",
    inputSchema: {
      type: "object",
      properties: { taskId: TASK_ID, objective: { type: "string" } },
      required: ["taskId"],
      additionalProperties: false,
    },
    async run(args, { host, caller }) {
      const taskId = requireStr(args, "taskId");
      const objective = str(args, "objective");
      const result = await host.reopenTask(
        taskId,
        objective ? { objective } : undefined,
        touches(caller),
      );
      const warning = result.warning ? ` (${result.warning})` : "";
      return done(`Reopened ${result.task.title}${warning}`, {
        result: result.task,
        taskId,
      });
    },
  },
  {
    id: "task.done",
    title: "Mark a task Done",
    description:
      "Finish a task as completed: its worktree is removed and its local branch deleted. Asks first. Agents cannot finish their own task (report with report_status).",
    effect: "destructive",
    notOwnTask: "taskId",
    asksItself: true,
    inputSchema: {
      type: "object",
      properties: { taskId: TASK_ID },
      required: ["taskId"],
      additionalProperties: false,
    },
    run: (args, context) => finishTask("Done", args, context),
  },
  {
    id: "task.drop",
    title: "Drop a task",
    description:
      "Finish a task as dropped (abandoned), with Done's cleanup. Asks first. Agents cannot drop their own task.",
    effect: "destructive",
    notOwnTask: "taskId",
    asksItself: true,
    inputSchema: {
      type: "object",
      properties: { taskId: TASK_ID },
      required: ["taskId"],
      additionalProperties: false,
    },
    run: (args, context) => finishTask("Drop", args, context),
  },
  {
    id: "task.archive",
    title: "Archive a task",
    description:
      "Take a task off the board (completing it first when not Done). Asks first. Agents cannot archive their own task.",
    effect: "destructive",
    notOwnTask: "taskId",
    asksItself: true,
    inputSchema: {
      type: "object",
      properties: { taskId: TASK_ID },
      required: ["taskId"],
      additionalProperties: false,
    },
    run: (args, context) => finishTask("Archive", args, context),
  },
  {
    id: "task.delete",
    title: "Delete a task",
    description:
      "Remove a task from the board for good (no reopen), with its worktree unless `keepWorkspace`. Refuses while a session runs in the worktree, and when it has uncommitted changes unless `discardChanges` (the user's alone). An unmerged branch is kept. Never an agent's own task.",
    effect: "destructive",
    notOwnTask: "taskId",
    asksItself: true,
    inputSchema: {
      type: "object",
      properties: {
        taskId: TASK_ID,
        keepWorkspace: {
          type: "boolean",
          description: "Leave the worktree and branch on disk",
        },
        discardChanges: {
          type: "boolean",
          description: "Remove the worktree even with uncommitted changes",
        },
      },
      required: ["taskId"],
      additionalProperties: false,
    },
    async run(args, { host, caller, confirmed, protectedPaths }) {
      const taskId = requireStr(args, "taskId");
      const title = await taskTitle(host.commands, taskId);
      const keepWorkspace = args.keepWorkspace === true;
      const discardChanges = args.discardChanges === true;
      if (discardChanges && caller.kind !== "user") {
        throw new Error(
          "task.delete: only the user can discard uncommitted changes",
        );
      }
      if (!confirmed) {
        return {
          status: "needs-confirmation",
          title: `Delete "${title}"?`,
          message: "The task leaves the board for good; it can't be reopened.",
          lines: [
            keepWorkspace
              ? "Its worktree and branch stay on disk."
              : "Its worktree is removed (a merged branch too; an unmerged one is kept).",
            ...(discardChanges && !keepWorkspace
              ? ["Uncommitted changes in it are discarded."]
              : []),
          ],
        };
      }
      await host.commands.deleteTask(taskId, {
        protectedPaths,
        ...(keepWorkspace ? { keepWorkspace: true } : {}),
        ...(discardChanges ? { removeDirty: true } : {}),
      });
      // No `taskId`: the task is gone, so nothing may offer to open it.
      return done(`Deleted: ${title}`);
    },
  },
  {
    id: "inbox.list",
    title: "List inbox items",
    description: "Open inbox items with their buttons.",
    effect: "read",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    async run(_args, { host }) {
      const items = await host.commands.listInbox();
      return done(`${items.length} open item${items.length === 1 ? "" : "s"}`, {
        result: items,
      });
    },
  },
  {
    id: "inbox.post",
    title: "Post an inbox item",
    description:
      "Put an item in the user's inbox. Each button is a built-in `action` (openTask, createTask, dismiss, snooze) or `run`s a registry command with `with` as its arguments when the user presses it (destructive commands ask the user first; every `run` button an agent posts asks first, naming the command). An agent's button cannot run a command agents may not run. `taskId` defaults to the calling task.",
    effect: "write",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", minLength: 1 },
        body: { type: "string", description: "Markdown" },
        priority: {
          type: "boolean",
          description: "false files it under Other (default Priority)",
        },
        taskId: TASK_ID,
        buttons: {
          type: "array",
          maxItems: 6,
          items: {
            type: "object",
            properties: {
              label: { type: "string", minLength: 1 },
              action: { enum: POSTABLE_ACTIONS },
              run: { type: "string", description: "Registry command id" },
              with: { type: "object" },
            },
            required: ["label"],
            additionalProperties: false,
          },
        },
      },
      required: ["title"],
      additionalProperties: false,
    },
    async run(args, { host, caller: runner, forAgent }) {
      const caller = forAgent ?? runner;
      const raw = Array.isArray(args.buttons)
        ? (args.buttons as Array<Record<string, unknown>>)
        : [];
      const buttons = raw.map((button, index) =>
        inboxButtonFrom(button, index, caller),
      );
      const taskId = str(args, "taskId") ?? caller.taskId;
      const body = str(args, "body");
      const item = await host.postInboxItem({
        kind:
          caller.kind === "agent"
            ? "agent"
            : caller.kind === "automation"
              ? "rule"
              : "command",
        source: caller.kind === "agent" ? "agent" : "harbormaster",
        title: requireStr(args, "title"),
        ...(body !== undefined ? { body } : {}),
        ...(args.priority === false ? { priority: false } : {}),
        buttons,
        ...(taskId ? { taskId } : {}),
        ...(caller.automationId ? { ruleId: caller.automationId } : {}),
      });
      return done(`Posted inbox item ${item.id}`, {
        result: item,
        ...(taskId ? { taskId } : {}),
      });
    },
  },
  {
    id: "inbox.dismiss",
    title: "Dismiss an inbox item",
    description:
      "Resolve an inbox item without running anything; `buttonId` records which of its dismiss buttons was pressed. The user's inbox: agents cannot run it.",
    effect: "write",
    agents: false,
    inputSchema: {
      type: "object",
      properties: {
        itemId: { type: "string", minLength: 1 },
        buttonId: {
          type: "string",
          minLength: 1,
          description: "The dismiss button pressed, if any",
        },
      },
      required: ["itemId"],
      additionalProperties: false,
    },
    async run(args, { host }) {
      const itemId = requireStr(args, "itemId");
      const buttonId = str(args, "buttonId");
      if (buttonId) {
        // Any other button does something: pressing it is not a dismiss.
        const pressed = (
          await host.commands.listInbox({
            includeSnoozed: true,
            includeResolved: true,
          })
        )
          .find((item) => item.id === itemId)
          ?.buttons.find((button) => button.id === buttonId);
        if (pressed?.action !== "dismiss") {
          throw new Error(
            `inbox.dismiss: "${buttonId}" is not a dismiss button of ${itemId}`,
          );
        }
      }
      const { item } = await host.commands.resolveInboxItem(
        itemId,
        buttonId ? { buttonId } : undefined,
      );
      return done(`Dismissed: ${item.title}`, {
        ...(item.taskId ? { taskId: item.taskId } : {}),
      });
    },
  },
  {
    id: "message.approve",
    title: "Approve a task message",
    description:
      "Deliver a message waiting for approval. The user's gate: agents cannot run it.",
    effect: "write",
    agents: false,
    inputSchema: {
      type: "object",
      properties: {
        messageId: { type: "string", minLength: 1 },
        allowBothWays: {
          type: "boolean",
          description:
            "Also let the two tasks message each other directly from now on",
        },
      },
      required: ["messageId"],
      additionalProperties: false,
    },
    async run(args, { host }) {
      const message = await host.commands.approveMessage(
        requireStr(args, "messageId"),
        args.allowBothWays === true ? { allowBothWays: true } : undefined,
      );
      if (message.status === "failed") {
        throw new Error(
          `Not delivered: ${message.failureReason ?? "the target can no longer receive it"}${args.allowBothWays === true ? ". No direct messages were allowed." : ""}`,
        );
      }
      return done(`Approved (${message.status})`, { result: message });
    },
  },
  {
    id: "message.reject",
    title: "Reject a task message",
    description:
      "Reject a message waiting for approval. The user's gate: agents cannot run it.",
    effect: "write",
    agents: false,
    inputSchema: {
      type: "object",
      properties: { messageId: { type: "string", minLength: 1 } },
      required: ["messageId"],
      additionalProperties: false,
    },
    async run(args, { host }) {
      const message = await host.commands.rejectMessage(
        requireStr(args, "messageId"),
      );
      return done("Rejected", { result: message });
    },
  },
  {
    id: "automations.enable",
    title: "Turn automations on or off",
    description:
      "Pause or resume every automation. A setting: agents cannot run it.",
    effect: "write",
    agents: false,
    inputSchema: {
      type: "object",
      properties: { enabled: { type: "boolean" } },
      required: ["enabled"],
      additionalProperties: false,
    },
    async run(args, { host }) {
      const enabled = args.enabled === true;
      await host.commands.setAutomationsEnabled(enabled);
      return done(enabled ? "Automations on" : "Automations paused");
    },
  },
  {
    id: "source.enable",
    title: "Turn an event source on or off",
    description:
      "Enable or disable one event source (`github`, an addon id). A setting: agents cannot run it.",
    effect: "write",
    agents: false,
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", minLength: 1 },
        enabled: { type: "boolean" },
      },
      required: ["source", "enabled"],
      additionalProperties: false,
    },
    async run(args, { host }) {
      const source = requireStr(args, "source");
      const enabled = args.enabled === true;
      await host.commands.setSourceEnabled(source, enabled);
      return done(`${source} ${enabled ? "on" : "off"}`);
    },
  },
  {
    id: "board.refresh",
    title: "Refresh the board",
    description:
      "Re-read PRs and worktrees and run the automations once, now. Not from an automation (it runs inside one).",
    effect: "write",
    automations: false,
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    async run(_args, { host, protectedPaths }) {
      const result = await host.commands.refresh({
        protectedPaths: [...protectedPaths],
      });
      return done(
        result.warnings.length
          ? `Refreshed with ${result.warnings.length} warning${result.warnings.length === 1 ? "" : "s"}: ${result.warnings.join("; ")}`
          : "Refreshed",
        { result },
      );
    },
  },
  {
    id: "settings.get",
    title: "Read settings",
    description:
      "The Settings page's settings: each key with its value, default, type and help. `query` filters by key or title.",
    effect: "read",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Substring of a key or title" },
      },
      additionalProperties: false,
    },
    async run(args, { host }) {
      const query = str(args, "query")?.toLowerCase();
      const snapshot = await host.commands.getSettings();
      const settings = snapshot.description
        .filter(
          (setting) =>
            !query ||
            setting.key.toLowerCase().includes(query) ||
            setting.title.toLowerCase().includes(query),
        )
        .map((setting) => ({
          key: setting.key,
          title: setting.title,
          type: setting.type,
          value: snapshot.values[setting.key] ?? null,
          default: setting.default,
          help: setting.help,
          ...(setting.values ? { values: setting.values } : {}),
          ...(setting.min !== undefined ? { min: setting.min } : {}),
          ...(setting.max !== undefined ? { max: setting.max } : {}),
        }));
      return done(
        settings
          .map((setting) => `${setting.key} = ${JSON.stringify(setting.value)}`)
          .join("; ") || "No matching settings",
        { result: settings },
      );
    },
  },
  {
    id: "settings.set",
    title: "Change settings",
    description:
      'Set settings by key (`settings.get` lists them): `{ changes: { "launch.maxConcurrent": 4 } }`; `null` resets a key to its default. Checked like the Settings page. The user\'s: agents cannot run it.',
    effect: "write",
    agents: false,
    inputSchema: {
      type: "object",
      properties: {
        changes: {
          type: "object",
          minProperties: 1,
          additionalProperties: {
            type: ["boolean", "number", "string", "null"],
          },
        },
      },
      required: ["changes"],
      additionalProperties: false,
    },
    async run(args, { host }) {
      const changes = args.changes as Record<
        string,
        boolean | number | string | null
      >;
      await host.commands.updateSettings(changes);
      return done(
        `Settings: ${Object.entries(changes)
          .map(([key, value]) =>
            value === null
              ? `${key} reset`
              : `${key} = ${JSON.stringify(value)}`,
          )
          .join(", ")}`,
      );
    },
  },
];

/** A posted button: exactly one of `action` / `run`; a `run` names a known command whose arguments fit. */
function inboxButtonFrom(
  button: Record<string, unknown>,
  index: number,
  caller: CommandCaller,
): InboxButton {
  const label = String(button.label);
  const withArgs =
    button.with && typeof button.with === "object"
      ? (button.with as Record<string, unknown>)
      : undefined;
  const run = typeof button.run === "string" ? button.run : undefined;
  const action = typeof button.action === "string" ? button.action : undefined;
  if (run && action) {
    throw new Error(`Button "${label}": give either action or run, not both`);
  }
  if (run) return runButton(index, label, run, withArgs, caller);
  if (!action || !POSTABLE_ACTIONS.includes(action)) {
    throw new Error(
      `Button "${label}": action must be one of ${POSTABLE_ACTIONS.join(", ")}, or give run`,
    );
  }
  return {
    id: `b${index}`,
    label,
    action: action as InboxButton["action"],
    ...(withArgs ? { with: withArgs } : {}),
  };
}

/**
 * A `run` button, checked when it is posted (an unknown command or bad
 * arguments fail at the author, never at the user's press): an agent's
 * button never runs a command agents may not run (the press runs as the
 * user). An automation's templated arguments are coerced and stored as
 * such, so the press validates strictly.
 */
export function runButton(
  index: number,
  label: string,
  command: string,
  withArgs: Record<string, unknown> | undefined,
  caller: CommandCaller,
): InboxButton {
  if (!command.trim()) {
    // A template that rendered to nothing: say so, never a stand-in button.
    throw new Error(`Button "${label}": run must name a command`);
  }
  const spec = findSpec(command);
  if (caller.kind === "agent" && spec.agents === false) {
    throw new Error(
      `Button "${label}": ${command} is the user's; an agent's button cannot run it`,
    );
  }
  const args = validateCommandArgs(command, withArgs ?? {}, {
    coerce: caller.kind === "automation",
  });
  if (command === "inbox.post" && Array.isArray(args.buttons)) {
    // The buttons it will post are checked as this caller's too, at post
    // time (the press posts them as an agent's item: `forAgent`).
    (args.buttons as Array<Record<string, unknown>>).forEach((nested, at) => {
      inboxButtonFrom(nested, at, caller);
    });
  }
  return {
    id: `b${index}`,
    label,
    action: "run",
    command,
    ...(withArgs ? { with: args } : {}),
  };
}

// Coercion only for automations (templated values arrive as strings); an
// agent's or person's `null` must not quietly pass as `false`.
const strictAjv = new Ajv({ allErrors: true, strict: false });
const coercingAjv = new Ajv({
  allErrors: true,
  strict: false,
  coerceTypes: true,
});
const validators = new Map<string, ValidateFunction>();

function findSpec(id: string): CommandSpec {
  const spec = SPECS.find((candidate) => candidate.id === id);
  if (!spec) {
    throw new Error(
      `Unknown command "${id}". Available: ${SPECS.map((s) => s.id).join(", ")}`,
    );
  }
  return spec;
}

function describeError(error: ErrorObject): string {
  const where = error.instancePath
    ? error.instancePath.slice(1).replace(/\//g, ".")
    : "args";
  if (error.keyword === "additionalProperties") {
    return `${where}: unknown argument "${String(error.params.additionalProperty)}"`;
  }
  if (error.keyword === "pattern" && error.params.pattern === "\\S") {
    return `${where} must not be blank`;
  }
  if (error.keyword === "dependencies") {
    return `${where}: "${String(error.params.property)}" needs "${String(error.params.missingProperty)}"`;
  }
  if (error.keyword === "required") {
    return `${where}: missing "${String(error.params.missingProperty)}"`;
  }
  return `${where} ${error.message ?? "is invalid"}`;
}

/**
 * Checks `args` against the command's schema and returns a copy; `coerce`
 * (automations' templated values arrive as strings) converts "true" → true,
 * "12" → 12.
 */
export function validateCommandArgs(
  id: string,
  args: Record<string, unknown>,
  { coerce = false }: { coerce?: boolean } = {},
): Record<string, unknown> {
  const spec = findSpec(id);
  const key = `${coerce ? "c" : "s"}\0${id}`;
  let validate = validators.get(key);
  if (!validate) {
    validate = (coerce ? coercingAjv : strictAjv).compile(
      spec.inputSchema as object,
    );
    validators.set(key, validate);
  }
  if (coerce) {
    // Coercion would turn a template that rendered to null into false / "".
    for (const [key, value] of Object.entries(args)) {
      if (value !== null) continue;
      const type = (
        spec.inputSchema.properties[key] as { type?: unknown } | undefined
      )?.type;
      if (!(Array.isArray(type) ? type.includes("null") : type === "null")) {
        throw new Error(`${id}: ${key} is null`);
      }
    }
  }
  const copy = structuredClone(args);
  if (!validate(copy)) {
    throw new Error(
      `${id}: ${(validate.errors ?? []).map(describeError).join("; ")}`,
    );
  }
  return copy;
}

/** The registry as `listCommands` shows it. */
export function listRegistryCommands(): CommandInfo[] {
  return SPECS.map(
    (spec): CommandInfo => ({
      id: spec.id,
      title: spec.title,
      description: spec.description,
      effect: spec.effect,
      inputSchema: spec.inputSchema as CommandInputSchema,
      ...(spec.agents === false ? { agents: false as const } : {}),
    }),
  );
}

/** The registry entry's effect (throws for an unknown id). */
export function commandEffect(id: string): CommandInfo["effect"] {
  return findSpec(id).effect;
}

/**
 * Runs one entry: validate, apply the caller rules, ask first when
 * destructive and not confirmed (the automation executor confirms), then run.
 */
export async function runRegistryCommand(
  id: string,
  rawArgs: Record<string, unknown>,
  context: CommandRunContext,
): Promise<RunCommandResult> {
  const spec = findSpec(id);
  const { caller } = context;
  const args = validateCommandArgs(id, rawArgs, {
    coerce: caller.kind === "automation",
  });
  if (caller.kind === "automation" && spec.automations === false) {
    throw new Error(`${id} cannot run from an automation`);
  }
  if (caller.kind === "agent") {
    if (spec.agents === false) {
      throw new Error(`${id} is the user's: agents cannot run it`);
    }
    if (
      spec.notOwnTask &&
      caller.taskId &&
      args[spec.notOwnTask] === caller.taskId
    ) {
      throw new Error(
        `${id}: an agent cannot finish its own task (done, drop, archive or delete). Report with report_status; the user or an automation finishes it.`,
      );
    }
  }
  const { confirmed } = context;
  if (spec.effect === "destructive" && !confirmed && !spec.asksItself) {
    return {
      status: "needs-confirmation",
      title: `${spec.title}?`,
      message: spec.description,
      lines: [],
    };
  }
  return spec.run(args, context);
}

/** Whether `id` names a registry command (`automationsCheck` flags typos). */
export function isRegistryCommand(id: string): boolean {
  return SPECS.some((spec) => spec.id === id);
}
