// The command registry (docs/commands.md): every operation an agent, an
// automation or an inbox button may run, defined once by a dotted id
// (`task.move`) with a JSON Schema for its arguments. Each entry is a thin
// mapping onto an existing `CoreCommands` method; the registry adds only
// argument validation, who-may-call rules and a uniform confirmation step.
// Plain types; the table lives in manager/command-registry.ts.

/** How much a command changes: `destructive` ones always ask first (see `RunCommandOptions.confirmed`). */
export type CommandEffect = "read" | "write" | "destructive";

/**
 * Who runs a command. `user`: a person (an inbox button press, the CLI from
 * a plain shell). `agent`: a task session (its `taskId` is set).
 * `automation`: a `run` automation action (the user wrote it, so it never
 * asks first).
 */
export type CommandCallerKind = "user" | "agent" | "automation";

export interface CommandCaller {
  kind: CommandCallerKind;
  /** The calling task (agents); the own-task rules key on it. */
  taskId?: string;
  /** The automation that ran it (`automation` callers), for the audit log. */
  automationId?: string;
  /** That automation's file (ids are unique per file only). */
  automationFile?: string;
}

/** A JSON Schema object describing a command's arguments. */
export interface CommandInputSchema {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
  /** Argument → the arguments it needs alongside it. */
  dependencies?: Record<string, string[]>;
  additionalProperties?: boolean;
}

/** One registry entry as `listCommands` describes it. */
export interface CommandInfo {
  /** Dotted, stable id: `task.move`, `inbox.post`. */
  id: string;
  title: string;
  description: string;
  effect: CommandEffect;
  inputSchema: CommandInputSchema;
  /** Agents may not run it (e.g. approving messages: the gate agents pass through). */
  agents?: false;
}

export interface RunCommandOptions {
  caller: CommandCaller;
  /**
   * Absolute paths a frontend still has live processes in (its open pty
   * panes' cwds), as for `toDone`: a worktree listed here is never removed.
   */
  protectedPaths?: readonly string[];
  /** Answers the command's question (`needs-confirmation`) with yes. */
  confirmed?: boolean;
}

export type RunCommandResult =
  | {
      status: "done";
      /** One line saying what happened. */
      summary: string;
      /** The underlying command's result. */
      result?: unknown;
      /** The task the command made or acted on, for a frontend to offer "Open". */
      taskId?: string;
    }
  | {
      /** Nothing happened yet: run it again with `confirmed: true` to go ahead. */
      status: "needs-confirmation";
      title: string;
      message: string;
      /** What confirming does (lost changes, a closed pane, ...). */
      lines: string[];
    };
