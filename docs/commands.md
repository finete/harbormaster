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
   args: missing "stage"`). Only an automation's templated strings are
   coerced (`"false"` → `false`); from an agent or person, `null` or `"false"`
   is not a boolean.
2. **Caller rules** (below).
3. **Ask first** for destructive commands: an unconfirmed run does nothing
   and answers `needs-confirmation` with what it would do (the same lines the
   Done dialog shows). Running it again with `confirmed: true` goes ahead.
   The automation executor confirms (the user wrote the automation);
   `runCommand` itself never assumes it from the caller kind.
4. **An audit line** (`kind: "command"` in the events log) for every
   non-read run, applied or failed, naming who ran it: `agent` (with its
   task), `automation` (with its id) or `user`. It shows in the task's
   history, the Automations Activity tab and `harbormaster events`.

## Callers

| Caller | Who | Asks first? |
|---|---|---|
| `user` | An inbox button pressed in the app; the CLI from a plain shell (no `HARBORMASTER_TASK_ID`) | yes, for destructive; every button an agent posted |
| `agent` | A task session (`run_command`, or pressing a button through `harbormaster inbox resolve`) | yes, for destructive |
| `automation` | A `run` action | no (the executor confirms) |

**Agents may move their own card, but never finish it.** Revised from "agents
never move their own card" (design decision, 2026-12-13): an agent can
`task.move` its own task between stages (Kandev's model), but `task.done`,
`task.drop`, `task.archive` and `task.delete` on its own task are refused.
Done removes the worktree the agent is running in, and finishing is the
user's (or an automation's) call; the agent reports with `report_status`.
`moveTask` already refuses a Done stage, so a move can never finish a task
either. `task.move`'s `enter` (the stage's on-entry action: push + open PR,
merge) defaults to `true` for a person and `false` for automations; agents
cannot pass `enter: true`, since that would let an agent merge its own PR. An
agent that wants a merge posts an inbox button the user presses.

**Only the user loses work.** For an agent or an automation, Done, Drop and
Archive ask core's question first and refuse when confirming would discard
uncommitted changes (the same line an automation's `move: done` holds: it
stays, ready to land). An unmerged branch is kept: only the user's Done
deletes one. Theirs also never forces: when the cleanup fails, the command fails and the task stays where it
is, while the user's Done retries with force. A refused `run` of `task.done`
is only logged as a failed command: unlike `move: done`, it is not retried
and the task does not show as ready to land. `task.delete`
keeps an unmerged branch, refuses a dirty worktree, and only the user may
pass `discardChanges`.

**`agents: false` commands are the user's.** `message.approve` and
`message.reject` are the gate agent messages pass through, and `settings.set`
could open that gate (`messaging.directRoutes`). `automations.enable` and
`source.enable` are settings too (an agent could pause the automations that
check its own work), and `inbox.dismiss` is the user's inbox. Agents cannot
run any of them, `commands_list` does not offer them to agents, and the CLI's
`automations on|off` and `inbox resolve <id>` (dismiss) go through them as
their real caller. `harbormaster inbox resolve
approval:<id> approve` goes through `message.approve` as its real caller, so
an agent is refused there too. (Kandev draws the same line: its task agents
can delete and archive tasks, but only a separate configuration agent touches
settings.)

**A button never widens what its presser may run.** An inbox `run` button
runs as whoever presses it: the user in the app, but an agent that presses a
button through `harbormaster inbox resolve` stays an agent, so it cannot
post itself a "Done" button and press it. Nor can an agent post a button that
runs an `agents: false` command, and every `run` button an agent posts asks
the user first, naming the command and its arguments: the label is the
agent's words, the command is what runs. A button that runs `inbox.post` has
the buttons it would post checked the same way, so it cannot carry one, and
the item it posts stays the agent's: its buttons ask before they run too.

**A templated `null` is refused.** An automation's arguments are coerced
(templates render to strings), but a `null` is refused first, so
`enabled: ${…}` rendering to nothing never pauses the automations.

**`board.refresh` is not for automations.** Automation actions run inside a
refresh, so an action awaiting one would wait on itself.

**Live panes are protected.** The host passes its live pane cwds
(`protectedPaths`) with every run (the app's socket and inbox IPC do). The
registry ends no session, so Done, Drop or Archive of a task whose worktree
an open pane, or a session kept running after its tab closed, still holds is
refused for every caller ("use Done on the board", which ends both): a
cleanup deferred until then would discard whatever was written there in the meantime. Delete
refuses the same way. The registry stops no process: Done with active tasks
below leaves them on the board, nested, agents still running (the
confirmation says so).

**`task.move` stays a move.** It never enters or leaves Done (`task.done`,
`task.drop`, `task.reopen` do), and refuses an `inputs` key or an
`environmentId` the target stage does not take (`task.stages` lists a
stage's inputs and a deploy stage's environments), so nothing is silently
dropped and an unknown environment fails before a merge. A `run` whose command
actually moved a task (its stage, Done, archived or deleted) uses up that
task's one move per refresh: later moves of it that refresh are superseded,
and a `move` tries again next refresh. One that failed or changed nothing
leaves the turn to the next. Done and Drop refuse a task that is already
Done (they would only flip its outcome); reopen it first.

**An automation's edits are not the user's.** Whatever it runs on an imported
task (move, rename, set parent, Done, Drop, Archive, Reopen) leaves it
untouched, as its `move` action does, so Undo import still offers it.

**A retry repeats only the move.** A `move` that did not apply is tried again
on later refreshes; the automation's other actions (`run`, `createTask`,
`message`, `inbox`) ran with the event and are not repeated.

## The commands

| Id | Effect | Maps onto |
|---|---|---|
| `task.get` | read | `getTask` |
| `task.stages` | read | `listStageOptions` |
| `task.create` | write | `createTaskFromAction` (the `createTask` action's input) |
| `task.launch` | write | `launchTask` (queued; the app starts it) |
| `task.move` | write | `moveTask` |
| `task.rename` | write | `updateTaskState` (user), `setTaskTitleFromAgent` (agent: never replaces the user's title) |
| `task.setParent` | write | `setTaskParent` |
| `task.reopen` | write | `reopenTask` |
| `task.done` / `task.drop` | destructive | `toDone` (completed / dropped) |
| `task.archive` | destructive | `archiveTask` |
| `task.delete` | destructive | `deleteTask` |
| `inbox.list` | read | `listInbox` |
| `inbox.post` | write | a new inbox item with buttons (below) |
| `message.approve` / `message.reject` | write, `agents: false` | `approveMessage` / `rejectMessage` |
| `inbox.dismiss` | write, `agents: false` | `resolveInboxItem` (`buttonId`: which dismiss button) |
| `automations.enable` | write, `agents: false` | `setAutomationsEnabled` |
| `source.enable` | write, `agents: false` | `setSourceEnabled` |
| `board.refresh` | write, not from automations | `refresh` |
| `settings.get` | read | `getSettings` (the Settings page's keys) |
| `settings.set` | write, `agents: false` | `updateSettings` (validated like the Settings page) |

Launching: `task.launch` creates a task and queues its agent (`launchTask`,
with the kickoff contract), so a button or automation can start work
("Start a follow-up?"). `repository` is a repository id or `none`;
`parentTaskId` nests it, and an agent may only nest under its own task (a
standalone launch from an agent records it as provenance). `role` needs `pr`
in both. `task.create`
with `start: true` only puts the card In progress with its worktree set up;
no agent runs until the user opens it. Agents also keep `launch_task`, which
adds the pull-request and repository-name checks. Adding a command is one
entry in the table; nothing else changes.

## Surfaces

**Agents (MCP and CLI).** Two catalog tools, so every harness gets them
without new glue:

```
harbormaster commands_list [--query move] [--details]
harbormaster run_command --command task.move --args '{"taskId":"…","stage":"waiting-on-reply"}'
harbormaster run_command --command task.archive --args '{"taskId":"…"}' --confirmed
```

The task session is the caller (its identity comes from its launch
environment, never from the arguments). `run_command`'s text carries the
summary, the task id and the result as JSON, since MCP clients see only the
text.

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
      - { label: Merge, run: task.move, with: { taskId: "${task.id}", stage: deploying } }
      - { label: Archive, run: task.archive, with: { taskId: "${task.id}" } }
      - { label: Later, action: snooze }
```

Pressing it runs the command as the user. A destructive one opens the usual
confirmation dialog first (the item stays open until confirmed); the result's
summary shows as a toast with **Open** when it names a task. Both `inbox.post`
and the `inbox` action check every `run` button's command and arguments when
the item is posted, so a broken button fails at the author, not at the user's
click; `harbormaster automations check` also flags a `run` that names no
command.

## Transport

Nothing new: `run_command` is a catalog tool over the existing local socket
(newline-delimited JSON over a unix socket; a round trip measured 0.02 ms
median on 2026-12-13, the CLI process ~100 ms of Node startup), and inbox
buttons go through `resolveInboxItem`. The API stays daemon-ready: plain
data in and out, no Electron or filesystem assumptions.
