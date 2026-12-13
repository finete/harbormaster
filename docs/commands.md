# Command registry

One list of operations that agents, automations and inbox buttons can run,
each defined once. Same idea as PhotoCraft's "every action is a command"
registry and Kandev's task-scoped agent tools: anything you can do from the
board, an agent or an automation can ask for by name.

- **Contract:** `packages/core/src/contracts/command-registry.ts`
- **Table:** `packages/core/src/manager/command-registry.ts`
- **Commands:** `CoreCommands.listCommands()` / `CoreCommands.runCommand(id, args, options)`

Each entry has a dotted id (`task.move`), a JSON Schema for its arguments, a
description, and an effect (`read`, `write` or `destructive`). Its handler is
a thin mapping onto an existing core command. The registry adds four things
and nothing else:

1. **Argument checks** against the schema, with readable errors (`task.move:
   args: missing "stage"`). Templated strings are coerced (`"false"` → `false`).
2. **Caller rules** (below).
3. **Ask first** for destructive commands: an unconfirmed run does nothing
   and answers `needs-confirmation` with what it would do (the same lines the
   Done dialog shows). Running it again with `confirmed: true` goes ahead.
   Automations never ask: the user wrote them.
4. **An audit line** (`kind: "command"` in the events log) for every
   non-read run, applied or failed, naming who ran it: `agent` (with its
   task), `automation` (with its id) or `user`. It shows in the task's
   history, the Automations Activity tab and `harbormaster events`.

## Callers

| Caller | Who | Asks first? |
|---|---|---|
| `user` | An inbox button pressed in the app; the CLI from a plain shell (no `HARBORMASTER_TASK_ID`) | yes, for destructive |
| `agent` | A task session (`run_command`, or pressing a button through `harbormaster inbox resolve`) | yes, for destructive |
| `automation` | A `run` action | never |

**Agents may move their own card, but never finish it.** Revised from "agents
never move their own card" (design decision, 2026-12-13): an agent can
`task.move` its own task between stages (Kandev's model), but `task.done`,
`task.drop` and `task.archive` on its own task are refused. Done removes the
worktree the agent is running in, and finishing is the user's (or an
automation's) call; the agent reports with `report_status`. `moveTask`
already refuses a Done stage, so a move can never finish a task either.
`task.move` defaults `enter` (the stage's on-entry action: push + open PR,
merge) to `false` for agents and automations and `true` for a person; an
agent passes `enter: true` explicitly to push or merge.

**`agents: false` commands are the user's.** `message.approve` and
`message.reject` are the gate agent messages pass through, so agents cannot
run them, and `commands_list` does not offer them to agents.

**A button never widens what its presser may run.** An inbox `run` button
runs as whoever presses it: the user in the app, but an agent that presses a
button through `harbormaster inbox resolve` stays an agent, so it cannot
post itself a "Done" button and press it.

**Live panes are protected.** The host passes its live pane cwds
(`protectedPaths`) with every run (the app's socket and inbox IPC do), so a
Done or Archive from the registry never removes a worktree a pane still runs
in: the forced cleanup waits, as for any Done. The registry stops no
process: Done with active tasks below leaves them on the board, nested,
agents still running (the confirmation says so).

## The commands

| Id | Effect | Maps onto |
|---|---|---|
| `task.get` | read | `getTask` |
| `task.stages` | read | `listStageOptions` |
| `task.create` | write | `createTaskFromAction` (the `createTask` action's input) |
| `task.move` | write | `moveTask` |
| `task.rename` | write | `updateTaskState` (user), `setTaskTitleFromAgent` (agent: never replaces the user's title) |
| `task.setParent` | write | `setTaskParent` |
| `task.reopen` | write | `reopenTask` |
| `task.done` / `task.drop` | destructive | `toDone` (completed / dropped) |
| `task.archive` | destructive | `archiveTask` |
| `inbox.list` | read | `listInbox` |
| `inbox.post` | write | a new inbox item with buttons (below) |
| `message.approve` / `message.reject` | write, `agents: false` | `approveMessage` / `rejectMessage` |
| `automations.enable` | write | `setAutomationsEnabled` |
| `source.enable` | write | `setSourceEnabled` |
| `board.refresh` | write | `refresh` |

Not yet in the registry: deleting a task, settings, launching (agents keep
`launch_task`, which carries the kickoff contract). Adding one is one entry
in the table; nothing else changes.

## Surfaces

**Agents (MCP and CLI).** Two catalog tools, so every harness gets them
without new glue:

```
harbormaster commands_list [--query move]
harbormaster run_command --command task.move --args '{"taskId":"…","stage":"waiting-on-reply"}'
harbormaster run_command --command task.archive --args '{"taskId":"…"}' --confirmed
```

The task session is the caller (its identity comes from its launch
environment, never from the arguments).

**Automations.** A `run` action runs any command; `with` is templated:

```yaml
do:
  - action: run
    with:
      command: task.move
      args: { taskId: "${task.id}", stage: waiting-on-reply }
```

**Inbox buttons.** An `inbox` action's button (or an `inbox.post` button)
either names a built-in `action` or `run`s a command, with `with` as its
arguments:

```yaml
- action: inbox
  with:
    title: "Approved: ${task.title}"
    buttons:
      - { label: Merge, run: task.move, with: { taskId: "${task.id}", stage: deploying, enter: true } }
      - { label: Archive, run: task.archive, with: { taskId: "${task.id}" } }
      - { label: Later, action: snooze }
```

Pressing it runs the command as the user. A destructive one opens the usual
confirmation dialog first (the item stays open until confirmed); the result's
summary shows as a toast with **Open** when it names a task. `inbox.post`
checks every `run` button's command and arguments when the item is posted, so
a broken button fails at the author, not at the user's click.

## Transport

Nothing new: `run_command` is a catalog tool over the existing local socket
(newline-delimited JSON over a unix socket; a round trip measured 0.02 ms
median on 2026-12-13, the CLI process ~100 ms of Node startup), and inbox
buttons go through `resolveInboxItem`. The API stays daemon-ready: plain
data in and out, no Electron or filesystem assumptions.
