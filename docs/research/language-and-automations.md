# Research: product language and automations in other tools

Input to `docs/language.md` (Phase 2 of the language grill, 2026-11-30).
Maps other products onto the concept list settled in `docs/language.md`
"Concepts" (C1-C12): what each calls the concept, how its automations are
structured and grouped, whether columns/boards are configurable, what it
ships by default, how a power user drills into an automation, and the
default for agent-to-agent messaging. Facts are from each product's
public docs on the date above (URLs inline); "not documented" means the
docs did not say, not that the feature is absent.

## Sources

| Product | What it is | Pages read |
|---|---|---|
| **Kandev** | Open-source agent kanban (web/desktop) | [tasks-and-workflows](https://kandev.ai/docs/tasks-and-workflows), [workflow-tips](https://kandev.ai/docs/workflow-tips), [automation-and-mcp](https://kandev.ai/docs/automation-and-mcp) |
| **Orca** | Desktop agent IDE, worktree per task | [model/worktrees](https://www.orca.dev/docs/model/worktrees), [model/agents-sessions](https://www.orca.dev/docs/model/agents-sessions), [cli/automations](https://www.orca.dev/docs/cli/automations), [cli/orchestration](https://www.orca.dev/docs/cli/orchestration), [bots](https://www.orca.dev/docs/bots) |
| **herdr** | Terminal workspace manager (TUI) for agents | [concepts](https://herdr.dev/tui/docs/concepts/), [plugins](https://herdr.dev/tui/docs/plugins/), [cli-reference](https://herdr.dev/tui/docs/cli-reference/) |
| **Pane** (runpane) | Terminal-first agent manager | [panes-and-worktrees](https://runpane.com/docs/panes-and-worktrees), [sessions](https://runpane.com/docs/sessions), [loops](https://runpane.com/docs/loops), [agent-loops](https://runpane.com/docs/agent-loops) |
| **Paseo** | Agent dev environment (daemon + clients) | [workspaces](https://paseo.sh/docs/workspaces), [orchestration](https://paseo.sh/docs/orchestration), [orchestration-workflows](https://paseo.sh/docs/orchestration-workflows) |
| **Conductor** | Mac app, parallel agents in workspaces | [docs](https://docs.conductor.build), [concepts/workflow](https://www.conductor.build/docs/concepts/workflow), [concepts/parallel-agents](https://www.conductor.build/docs/concepts/parallel-agents) |
| **Agentastic** | Native Mac agent IDE | [features](https://agentastic.dev/docs/features), [features/kanban](https://agentastic.dev/docs/features/kanban), [features/actions](https://agentastic.dev/docs/features/actions), [features/manager-agents](https://agentastic.dev/docs/features/manager-agents) |
| **Vibe Kanban** | Agent kanban (local + self-hosted cloud) | [issue-management](https://vibekanban.com/docs/issue-management.md), [cloud/customisation](https://vibekanban.com/docs/cloud/customisation.md), [workspaces/sessions](https://vibekanban.com/docs/workspaces/sessions.md), [vibe-kanban-mcp-server](https://vibekanban.com/docs/integrations/vibe-kanban-mcp-server.md) |
| **Linear** | Issue tracker | [conceptual-model](https://linear.app/docs/conceptual-model.md), [issue-property](https://linear.app/docs/issue-property.md), [creating-issues](https://linear.app/docs/creating-issues.md), [teams](https://linear.app/docs/teams.md), [custom-views](https://linear.app/docs/custom-views.md), [triage](https://linear.app/docs/triage.md), [loops](https://linear.app/docs/loops.md) |
| **GitHub Projects** | Planning tables/boards over issues and PRs | [built-in automations](https://docs.github.com/en/issues/planning-and-tracking-with-projects/automating-your-project/using-the-built-in-automations), [changing the layout of a view](https://docs.github.com/en/issues/planning-and-tracking-with-projects/customizing-views-in-your-project/changing-the-layout-of-a-view) |
| **Jira** | Issue tracker | [statuses](https://support.atlassian.com/jira-cloud-administration/docs/what-are-issue-statuses-priorities-and-resolutions/), [configure columns](https://support.atlassian.com/jira-software-cloud/docs/configure-columns/), [workflow schemes](https://support.atlassian.com/jira-cloud-administration/docs/configure-workflow-schemes/), [move / change type](https://confluence.atlassian.com/jirasoftwarecloud/change-an-issue-s-project-or-issue-type-using-the-move-feature-1283493350.html), [automation steps](https://support.atlassian.com/cloud-automation/docs/components-in-jira-automation/) |
| Claude Code, Codex, Gemini CLI | Agent CLIs with sub-agents | Already researched in `docs/task-messaging.md` and `docs/task-trees.md` |

## Comparison grid: words per concept

`—` = the product has no such concept.

| Concept (ours, placeholder) | Kandev | Orca | herdr | Pane | Paseo | Conductor | Agentastic | Vibe Kanban | Linear | GitHub Projects | Jira |
|---|---|---|---|---|---|---|---|---|---|---|---|
| **Card** (unit of work) | **Task** | Workspace / worktree (orchestration: Task) | Workspace | **Pane** | **Workspace** | **Workspace** | Worktree card; "New Task" | **Issue** (plan) + **Workspace** (execution) | **Issue** | Item | **Work item** (was issue) |
| **Session** (one agent conversation) | **Session** | Agent session | Pane running an agent | Tab | **Session** (a tab) | Session | Conversation / chat | **Session** | — | — | — |
| **Type** (recipe) | **Workflow** | — | — | — | Agent profile (partly) | — | — | — | Team's workflow | — | **Work type** → workflow (scheme) |
| **Stage** | **Step** | — | — | — | — | — | **Label** (= column) | **Status** | **Status** | Status (single-select field) | **Status** (columns map statuses) |
| **Phase** | — | — | — | — | — | — | — | — | **Status category** | — | **Status category** |
| **Outcome** (completed/dropped) | Completed / Failed / Cancelled | `worker_done --outcome succeeded\|failed` | — | report state ready/blocked/failed/done | — | — | objective status met/failed/cancelled | Done vs Cancelled status | Completed vs Canceled category | Closed vs merged | Resolution |
| **Archive** | Archive | Archive / delete | Close | Archive | Archive | Archive | — | Archive | Archive | Archive | — |
| **Automation** (moves cards) | Step **events** (`on_enter`, `on_turn_complete`, `on_pr_merged`…) | — | Plugin event hooks | — | — | — | — | — | Workflow (git) **automations** | **Workflows** | **Automation rules** |
| Scheduled / triggered runs (create work) | **Automations** (schedule, webhook, GitHub poller) | **Automations** | — | **Loops** | **Schedules**, heartbeats | — | **Scheduled tasks**; manager heartbeats | — | **Loops** (Linear Agent) | — | (Automation rules) |
| **Everywhere** (global automations) | Workspace-level Automations | (all are global) | — | (all are global) | — | — | — | — | — | Project-level | Global vs space rules |
| **Board / view** | Kanban per workflow (filter) | Agent Dashboard (experimental) | — | — | — | — | Kanban per repo; "space" | Kanban / List view | **Custom view** (board or list) | **View** (table / board / roadmap) | **Board** (saved filter + column mapping) |
| **Inbox** | — | "Needs You" | — | Autopilot | — | — | Feed "needs your answer" | — | **Inbox**, **Triage** | — | — |
| **Child card / tree** | Subtask (`parent_id`) | Child worktree (Parent workspace); nested worker depth | — | Session owns panes | Subagent | — | Relationships (Spawned By…) | Sub-issue | Sub-issue | Sub-issue | Child work item |
| **Agent state** | Session state (RUNNING, WAITING_FOR_INPUT…) | working / waiting on you / done / blocked / idle | **blocked / working / done / idle** / unknown | working (pulses), finished unseen | — | — | asks / failed / ready for review / works | — | — | — | — |
| **Workspace** (a card's panes) | Task panels | Tabs, panes & splits | Tabs, panes | Tabs | Tabs | — | Splits, tabs | Four-panel layout | — | — | — |
| **Folder** | Executor (worktree / local / container) | Worktree | Workspace cwd | Worktree | **Isolation**: project dir / new worktree / existing worktree | Workspace (branch + working tree) | Worktree / container / remote | Workspace repos | — | — | — |
| **External** (not ours to delete) | — | "Non-Orca worktrees" | — | **Adopted** worktrees | "Existing worktree… Paseo does not remove a worktree that it did not create" | — | — | — | — | — | — |

## Per product

### Kandev
- **Model.** Workspace (repos, workflows, tasks, defaults) → Workflow ("an ordered set of steps plus the rules that run when a task or agent turn reaches an event") → Step → Task ("title, prompt, workflow position, repository attachments, sessions, and one shared plan") → Sessions ("one agent conversation attached to a task. Several sessions can share the same task environment"). A step can use a different agent profile, which starts or reuses a separate session on the same task.
- **Position vs status.** "Workflow position and runtime state differ. Moving a task changes its step. It does not prove that an agent ran, code was committed, review passed, or a pull request merged." Tasks end Completed / Failed / Cancelled; only Completed resolves a dependency.
- **Automations, two kinds.** (1) **Step events** inside a workflow: `on_enter`, `on_turn_start`, `on_turn_complete`, `on_exit`, `on_children_completed`, `on_pr_merged`, `on_pr_closed` → move next / previous / to step, auto-start agent, plan mode, reset context. (2) **Automations** (Settings → Workspaces → Automations): schedules, webhooks, a GitHub poller that create tasks/runs; exportable as `.kandev/automations/<slug>.yml`.
- **Configurable.** Steps fully free (name, color, prompt, agent profile, WIP limit, "Start step", "Auto-start agent", "Complete task on entry" on the final step only, auto-archive). No status categories. Workflows are portable YAML (import/export, sync from a repo).
- **Defaults.** New workspace gets **Kanban** (Backlog → In Progress → Review → Done); templates Plan & Build, Architecture, Feature Dev (Todo → Spec → Work → Review → QA → PR → CI Fixup → Done), PR Review (Waiting → Review → Done).
- **Drill down.** Settings → Workspaces → Workflows: compact rows (steps, count, profile) → row opens the editor → each step expands to its settings and events.
- **Change type.** "Move to › Different workflow…" any time; the task keeps identity, repositories and conversations; agent profiles can be remapped. A *workspace* move is only allowed when the destination step's settings match.
- **Messaging default: direct.** `message_task_kandev` reaches any task's session (cross-workspace with a full task id), queued by default; only a parent may interrupt its direct child. Children ask with `ask_parent_question_kandev`. No user approval.

### Orca
- **Model.** Every task gets its own worktree; the sidebar groups worktrees by project; a parent workspace nests children. "An agent session is one CLI agent running in one terminal in one worktree." Lifecycle: create → work → review → ship → "archive or delete".
- **Automations = scheduled prompt runs** (`orca automations create --trigger weekdays --time 09:00 --prompt …`), per repo or workspace, a desktop **Automations** page (table: host, last run; detail: Overview / Runs). Bots add Slack / GitHub / Linear triggers.
- **Board.** Experimental **Agent Dashboard**: a kanban of *agents* with fixed columns Needs You / Working / Done / Idle. Not configurable.
- **Orchestration words.** Run, **Task** (`pending`, `ready`, `dispatched`, `completed`, `failed`, `blocked`), Dispatch, Message, Decision gate; nested worker depth default 4.
- **Messaging default: direct.** `orca orchestration send` wakes the recipient; group addresses `@all`, `@idle`, `@claude`…; no user approval.

### herdr
- **Model.** Workspace ("top-level project container") → Tab → Pane ("a real terminal"); an agent is a process detected in a pane. **Session** = a separate server namespace (not a conversation).
- **Agent states:** `blocked`, `working`, **`done` ("the agent finished and you have not looked at it yet")**, `idle`, `unknown`.
- **Automations.** None built in; **plugins** (manifest with actions, event hooks such as `worktree.created`, panes, link handlers) call the full herdr CLI.
- **No board, no lifecycle** beyond close.
- **Messaging default: direct.** `herdr agent prompt <target> <text>`, `pane send-text`, `pane run`; any pane or agent by id; no approval.

### Pane (runpane)
- **Model.** One **Pane** per feature = one worktree + branch; "reviews, fixes and QA for that feature run as tabs in that pane" (several agents per unit of work, as our C1). A **Session** is an orchestrating chat that owns panes and watches them (PRs, stuck, needs input).
- **Lifecycle.** Archive stops agents, runs the archive script and removes the worktree (restorable from the branch); adopted worktrees are never removed.
- **Automations = Loops**: scheduled runs into a project (each run a new pane) or into a Session.
- **Messaging default: direct.** `runpane panels submit --panel <id> --text …`; agents pass `--yes`; no user approval.

### Paseo
- **Model.** Project → **Workspace** ("the place where a task happens", a working directory with several sessions as tabs) → Sessions. **Isolation** chosen per workspace: project directory / new worktree / existing worktree. "The workspace is the product concept; a git worktree is one way to isolate its files." Removes only worktrees it created, after the last workspace using it is archived.
- **Automations.** Schedules and heartbeats; agent profiles ("when to use" notes).
- **Messaging default: direct.** "Agents can prompt each other by agent ID… across workspaces on the same host, including with agents they did not launch."

### Conductor
- **Model.** "The workspace is the unit of delegation. The branch and pull request are the unit of integration." Workspace per shippable unit; several agents may share a workspace. Ends in "archive the workspace".
- **No board, no automations, no agent-to-agent messaging** documented.

### Agentastic
- **Board.** "Columns are labels": per repository, an Unlabeled column plus one column per worktree label; drag between labels. No phases.
- **Words.** "Create New Task (⌘N)"; reusable agent prompts are **Actions**, configured under **Settings → Tasks** (a second meaning of "task"). Manager agents track **issues/objectives** (not started, in progress, blocked, met, failed, paused, cancelled). **Scheduled tasks** for timed runs.
- **Messaging default: direct.** Manager ↔ worker **Mail**, delivered by typing into the terminal or steering the turn; no approval for messages.

### Vibe Kanban
- **Model.** **Issue** (planning, on the board) → linked **Workspaces** (execution, several per issue) → **Sessions** (conversation threads; "sessions share files but not conversation context").
- **Board.** Default columns To do / In progress / In review / Done; Backlog and Cancelled hidden by default. Columns are statuses users add, rename, recolor, reorder, hide (no categories).
- **Messaging.** MCP `run_session_prompt(session_id, prompt)`: direct; approval not documented.

### Linear
- **Model.** "An issue belongs to a team and moves through that team's workflow"; workflow = "a group of ordered issue statuses defined per-team… column headers on boards".
- **Phases.** Fixed **status categories**, in fixed order: Backlog, Unstarted, Started, Completed, Canceled (+ Triage, + system Duplicate). Teams add/rename/reorder statuses *within* a category. Default workflow: Backlog > Todo > In Progress > Done > Canceled.
- **Automations.** Team settings → Automations: "customize workflows, add and edit statuses, set up git automations, enable auto-close and auto-archive". **Loops** (new): Linear Agent runs on a schedule or on events.
- **Views.** **Custom views**: saved filters over issues, as list or board.
- **Change type.** Move an issue to another team (Cmd-Shift-M): "Linear maps its status to the closest corresponding status in the destination team's workflow."
- **Inbox / Triage.** Triage is a status category acting as the team's inbox.

### GitHub Projects
- **Views.** A project has views; each view picks a layout (table / board / roadmap); a board's **column field** is the Status field or any single-select field.
- **Automations = "Workflows".** Built-in workflows set Status on events; two on by default: closed issues/PRs → Done, merged PRs → Done. Also auto-archive and auto-add. Drill down: project menu → Workflows → Default workflows → Edit.

### Jira
- **Types.** **Work types** (Task, Bug…) map to workflows through a **workflow scheme**: "associations between a workflow and a work type".
- **Phases.** Statuses belong to a **category**; the board colors the left-most column grey (new), middle blue (in progress), right-most green (done). "Jira only considers work items in the right-most column of your board as complete"; Cancelled is "considered done" (a resolution, not a column).
- **Board = saved filter + column mapping** (several statuses per column).
- **Change type.** "Move" changes a work item's project or type and maps its status to the new workflow.
- **Automation rules**: trigger → conditions → actions, global or per space.

## Default for agent-to-agent messaging

| Product | Who can message whom | User approval by default |
|---|---|---|
| Kandev | Any task's session by id (parent-only interrupt) | No |
| Orca | Coordinator ↔ workers; groups `@all`, `@idle` | No |
| herdr | Any pane / agent by id | No |
| Pane | Any tab by id (agents pass `--yes`) | No |
| Paseo | Any agent by id, across workspaces | No |
| Agentastic | Manager ↔ workers (Mail) | No |
| Vibe Kanban | Any session via MCP | Not documented (direct) |
| Claude Code agent teams | Any teammate ↔ any teammate | No |
| Conductor | Not documented | — |
| **Harbormaster** | Same task tree by default (`messaging.directRoutes`); else approval | **Yes, outside the allowed routes** |

Harbormaster is the only one that gates sends with user approval
(decided in `docs/task-messaging.md` / `docs/task-trees.md`; not reopened here).

## Findings that matter for naming

1. **"Task" is the most common word for our card**, and Kandev uses it in exactly our sense (a task holds sessions and a workflow position). "Workspace" is the other big camp (Conductor, Paseo, Vibe Kanban's execution side) but means *folder + sessions*, which is our card's workspace, and Kandev/Linear use it for the top-level scope.
2. **"Session" = one agent conversation** in Kandev, Vibe Kanban, Paseo, Orca: same as ours. Collisions: Pane's Session is an orchestrator chat; herdr's session is a server namespace.
3. **Our "type" has two precedents:** Kandev's **workflow** (closest: steps + events + default agent) and Jira's **work type → workflow**. "Workflow" also means *automation* in GitHub Projects.
4. **Stage words:** step (Kandev), status (Linear, Jira, Vibe Kanban, GitHub), label (Agentastic). **Phase words:** "status category" (Linear, Jira), never shown as a name on the board.
5. **"Automation" splits in two across the market.** In agent tools (Orca, Kandev's Automations page) it means *a scheduled or triggered agent run that creates work*; Pane and Linear call that a **Loop**, Paseo a **schedule**. *Rules that move cards between columns* are "workflows" (GitHub Projects), "automation rules" (Jira), "workflow automations" (Linear), "step events" (Kandev). Our current Rules do the second job (and some of the first: `createTask`, `inbox`).
6. **Ending:** boards keep *how it ended* (Linear Canceled category, Jira resolution, Kandev Cancelled status, Vibe Kanban Cancelled column); agent tools only archive.
7. **"Done" collides with herdr**, where it means "agent finished a turn, unseen" (our "your move"); Orca's Agent Dashboard uses Done the same way.
8. **Boards are views** in Linear (custom views), GitHub Projects (views) and Jira (board = saved filter): matches C5.
9. **Changing type** is allowed any time with status mapping everywhere (Kandev, Linear, Jira), because none of them ties the folder to the type; matches C8's "allowed when the card already has what the new type needs".
10. **Pane/tab collisions:** "Pane" is a product (and its unit of work); herdr/Orca panes are terminals, like ours.
