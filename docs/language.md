# Product language

Decision record for Harbormaster's product vocabulary (grilling session,
2026-11-30). Three phases: settle the **concepts** first (independent of
words), research how other tools name them
(`docs/research/language-and-automations.md`), then pick our **names**.

This file changes no code, no UI string and no persisted value. The
renames listed under "Rename impact" are a separate task, and every
persisted one ships with a load-time migration (see "Migration rules").
Where this file and older docs disagree about product words or the
workflow model, this file wins; it revises `docs/design-decisions.md`
decisions #16 (three verbs) and #19 (column names) and
`docs/rules-page.md` "Domain language".

Out of scope here: the automations engine and model beyond what naming
needs (file layout, editor UI, schedule triggers: a separate design
task), and the daemon question.

## Glossary

| Term | Definition | Replaces | Notes |
|---|---|---|---|
| **Task** | One piece of work on the board: title, prompt, type, stage, ending, folder, sessions, parent/children, linked PR. | Task (kept) | Not "the agent": a task can hold several sessions (C1). Chats and reviews are tasks too. |
| **Type** | A recipe for a kind of work: its stages, its automations, its defaults (agent, model, prompt template), its default folder setup and what a task of it needs. | Composer mode Task / Review / Chat; launch `mode` | "a Development task". Built-in: **Development**, **Review**, **Chat**; users add more. Code: `type`. |
| **Stage** | One step in a type's flow, a column on that type's board view. Belongs to exactly one phase. May carry a prompt, an agent and "start the agent on entry", plus on-entry actions (push + PR, merge). | Column + awaiting kind (review, slack, deploy, author-response) | Code: `stage` (id, e.g. `in-review`). |
| **Phase** | The fixed backbone every stage sits in: **Backlog**, **In progress**, **Waiting**, **Done**. Built-in behavior hangs on it. | `TaskState` columns Backlog / Working / Awaiting / Done | Code: `phase` = `backlog \| in-progress \| waiting \| done`. Shown as the All tasks columns and as a grey label in the type editor. |
| **Ending** | How a Done task ended: **completed** or **dropped**. | (none) | Only Dropped shows a chip. Code: `outcome`. |
| **Done** | Finish a task as completed (button, `x`, drop on Done). | Done (kept) | Same question and cleanup as today. |
| **Drop** | Finish a task as dropped. | (new) | Same question and cleanup as Done. |
| **Archive** | Take a Done task off the board. | Archive (kept) | |
| **Automation** | One when / if / then rule, living in a type or in General. Moves tasks, creates tasks, files inbox items, sends messages; later also schedule-triggered. | Rule (UI), Rules page | Page "Automations", switch "Automations on/off" (`config.automation`). |
| **General** | The automations not tied to a type. | Global `rules.yaml` | File name `general.yaml` (layout: automations design task). |
| **Repository settings** | Per-repository data automations read. | `repositories.<id>` config | Holds the deploy pipeline. |
| **Environment** | One step of a repository's deploy pipeline (staging, production); the steps inside the Deploying stage. | Deploy "stage" | Config `deployment.environments`. |
| **Board** | The page with the task columns. | Board (kept) | ⌘⇧B unchanged. |
| **View** | A saved filter plus layout over all tasks. Built-in: **All tasks** (columns = phases, stage groups inside) and one per type (columns = its stages). | (new) | Saved custom views later ("Save view…"). |
| **Session** | One agent conversation attached to a task; a tab in its workspace. | Session (kept) | |
| **Agent** | The CLI that runs a session (Pi, Claude Code, Codex, Cursor, custom). | Agent (kept) | "Harness" stays a code/adapter word only. |
| **Workspace** | The tabs and panes a task opens into. | Workspace (kept) | Rename if a top-level scope ever needs the word. |
| **Pane / tab** | A terminal (agent or shell) inside a workspace. | kept | |
| **Child task** | A task launched under another; trees nest up to the max depth. | Child task (kept) | The `subtask_status` tool keeps its name. |
| **Agent state** | running / your move / idle / queued / waiting on parent / interrupted. | kept | Never a column word ("Working" is gone). |
| **Inbox** | Everything that needs the human (Priority / Other). | kept | |
| **External** | A task folder Harbormaster did not create; never deleted by Done, Archive or automations. | kept | Orca uses the same word. |
| **Fork instead** | Import (or continue) a copy of a session's conversation. | kept | The agents' own word (`--fork-session`, `--fork`, `codex fork`). |
| **Continue as <type>** | Create a new task of another type with the conversation forked in. | (new) | When the task lacks what the new type needs (C8). |

## Concept decisions

| # | Decision |
|---|---|
| C1 | **A task is the piece of work, not the agent.** It owns one folder and holds one or more agent sessions over its life, shown as tabs in its workspace (the one that matters now is focused; the card shows the status of whichever agent needs you). A stage can start its own agent on the same task. Child tasks stay for real sub-work. Ships with one session per task first; the model must not rule out several. |
| C2 | **A type of work is first-class.** A type owns its stages (the columns its tasks move through), its automations, its defaults (agent, model, prompt template), and a default folder setup with requirements (C8). "+ New task" picks a type; the composer's Task / Review / Chat modes become the three built-in types. Users can add types. |
| C3 | **Stages are free; each sits in one fixed phase.** Users add, rename and reorder a type's stages; each belongs to one of four phases the app understands. Built-in behavior hangs on the phase (Start when leaving Backlog, the Done question and worktree cleanup when entering Done, "your move" vs someone else's court, the shared columns of a mixed board). A stage may also carry its own options (Kandev-style): a prompt, an agent, "start the agent when a task enters", and the on-entry actions today's awaiting kinds have (push + open PR, merge). Today's awaiting kinds become stages in the Waiting phase. |
| C4 | **A view mixing types shows phases; a single-type view shows stages.** All tasks = the four phase columns, each task under a small stage heading with its type (as Awaiting groups by kind today); one view per type = its stages as columns. Every user-added type gets its view automatically. |
| C5 | **A board view is a filter, not a container.** One pool of tasks; a view is a saved filter plus layout, and a task shows in every view it matches. Only the built-in views ship first; saved custom views later, no new concept. |
| C6 | **Automations live in a type or in General.** In a type, they move that type's tasks between its stages; in General, they are not about one type (e.g. "review request → inbox item"). Per-repository rule files (`repos/<repo>.yaml`) go away. Per-repository differences are **repository settings** the automations read (the deploy pipeline: its environments fill the Deploying stage), or a separate type when the process really differs. |
| C7 | **One Done phase, with an ending.** A Done task ended **completed** or **dropped**: set by automations (PR merged → completed, PR closed unmerged → dropped) or by the user (Done / Drop); same column, a chip on dropped tasks only, same cleanup. Archive stays. |
| C8 | **The type sets the default folder setup and states what a task needs; the task owns its actual folder.** Development defaults to its own worktree and needs a git branch; Review defaults to the PR checkout and needs a PR; Chat defaults to running in place and needs nothing. **Change type** is allowed whenever the task already has what the new type needs (Development → Chat keeps its worktree); otherwise **Continue as <type>** creates a new task with the conversation forked in (Chat in a checkout → Development). A task that has not started can always change type. Stages map by phase on a type change; the user may pick another. |

Owner decisions made while writing this (not grilled; recorded so they
can be challenged):

| # | Decision |
|---|---|
| C9 | **A child task has its own type**, defaulting to its parent's. |
| C10 | **Imports get a type from what they bind:** a linked worktree becomes Development (External); a main checkout or plain folder becomes Chat. |
| C11 | **Built-in types are editable defaults** (like today's shipped rules: restore defaults brings them back). |
| C12 | **The agent's state is not the task's phase.** An In progress task can have no running agent; agent states keep their own words. |

## Name decisions

| # | Decision |
|---|---|
| N1 | **The main noun stays "task".** Most common word in the space; Kandev means exactly our concept by it; no tool or data rename for the noun. |
| N2 | **"Type"** ("a Development task", `type: "review"`). Not "workflow": it collides with GitHub Actions workflows and GitHub Projects' automations. |
| N3 | **"Stage"** for a step in a type's flow. The deploy pipeline's steps are renamed **environments** (staging, production). Not "status" (our agent status), not "step", not "column". |
| N4 | **Phases: Backlog / In progress / Waiting / Done.** "Working" goes: agent tools (Orca, herdr) use it for "agent running". "In progress" is the Linear/Jira/Kandev/Vibe Kanban standard. "Waiting" is plainer than "Awaiting". Ids `backlog`, `in-progress`, `waiting`, `done`. |
| N5 | **Default stages** of the built-in types: see "Built-in types". "Slack response" becomes **Waiting on reply**; "Author response" becomes **Waiting on author**; new **Approved** stage; no Validating by default. |
| N6 | **"Automations"** everywhere: page, item ("an automation"), switch ("Automations on/off"), CLI. One word for the when / if / then concept whatever its trigger; schedules later are automations with a schedule trigger, not a separate "Loops" concept. |
| N7 | **"General"** for the automations not tied to a type. |
| N8 | **Board** (page, ⌘⇧B) with a view switch **All tasks \| Development \| Review \| Chat \| …**; saved filters later are **views**. |
| N9 | **"+ New task ▾"** split button: click opens the composer on the default type (Development unless changed); the menu lists every type, then Import…. The composer's mode switch shows type names (a dropdown past three). |
| N10 | **Endings completed / dropped**; only **Dropped** gets a chip; the button is **Drop**. Not "Cancel" (dialog buttons, stopping an agent). |
| N11 | **"External"** and **"Fork instead"** stay. |
| N12 | **Verbs: Start · Move to… · Done · Drop · Reopen · Archive.** "Await…" becomes **Move to…** (a stage picker preselecting the next stage, so `r` + Enter still reaches In review). One `moveTask(taskId, stageId)`; `toDone` takes an ending; automations write `move: { to: <stage id> }`; conditions read `task.stage` and `task.phase`; launch takes `type`. Revises decision #16. |
| N13 | **Smaller words:** phase (`task.phase`); agent in UI and tool text, harness only in code; session; workspace; pane / tab; child task (tool `subtask_status` unchanged); agent states unchanged; Inbox; repository settings. |

## Built-in types

| Type | Default folder | Needs | Stages (phase) |
|---|---|---|---|
| **Development** | own worktree + branch | a git branch | Backlog (backlog) → In progress (in progress) → In review (waiting) → Waiting on reply (waiting) → Approved (waiting) → Deploying (waiting; the repository's environments inside) → Done (done) |
| **Review** | the PR's head checkout, reviewer role | a PR | Backlog → Reviewing (in progress) → Waiting on author (waiting) → Done |
| **Chat** | in place (checkout or folder), or a scratch directory | nothing | Backlog → In progress → Waiting on reply (waiting) → Done |

Stage on-entry behavior carried over from today's awaiting kinds: In
review pushes the branch and opens or reuses the PR (today's review kind);
Waiting on reply takes an optional Slack permalink; Deploying
squash-merges a still-open PR and enters the repository's first
environment (or the environment-less wait). New default automation:
**PR approved → Approved** (`facts.github.reviewDecision == "approved"`);
the existing "Needs changes" sends a task back to In progress from In
review or Approved.

## Relationships

```
Board ──view switch──▶ View: All tasks (columns = phases) | one per Type (columns = its stages)
Type ──owns──▶ Stages (ordered) ──each in──▶ one Phase (backlog | in progress | waiting | done)
Type ──owns──▶ Automations               General ──owns──▶ Automations
Type ──sets──▶ default folder setup + needs, default agent / model / prompt
Task ──is of──▶ one Type, sits in one Stage, ends completed | dropped
Task ──owns──▶ one Folder ──hosts──▶ 1..n Sessions (each run by an Agent)
Task ──parent of──▶ Child tasks (tree)
Automation ──reads──▶ Repository settings (deploy environments)
Inbox ◀── automations, approvals, imports, cleanup failures
```

## Rename impact

Everything the rename task must change. **Migration** says what happens
to data already on disk; "none" means no persisted data carries the
value (code and docs only, all shipped together).

### Persisted state (`<stateDir>`)

| What | Today | New | Migration |
|---|---|---|---|
| Task phase (`tasks.json`) | `state: backlog \| working \| awaiting \| done` | `phase: backlog \| in-progress \| waiting \| done` | Load-time: `working` → `in-progress`, `awaiting` → `waiting`. Dual-write the legacy `state` (and `awaiting`) for a transition period (see rules below). |
| Task type | (derived from fields) | `type: development \| review \| chat \| <custom>` | Load-time: `pullRequest.role == "reviewer"` → `review`; any task without a repository (a folder task: chat mode, imported checkout/folder, non-git Task-mode folder; or a scratch task) → `chat`; everything else → `development`. |
| Task stage | `state` + `awaiting` (`{kind: review}`, `{kind: slack, permalink}`, `{kind: deploy, stageId, stageLabel}`, `{kind: author-response}`, addon kinds) | `stage: <id>` (+ `environment` for Deploying, `permalink` kept as a stage input) | Load-time: backlog → `backlog`; working → `in-progress` (Review type: `reviewing`); awaiting review → `in-review`; slack → `waiting-on-reply`; author-response → `waiting-on-author`; deploy → `deploying` + `environment: {id: stageId, label: stageLabel}` (the environment-less wait keeps `__production` / "Production deploy"); an addon kind → a waiting stage of the same id; done → `done`. |
| Task ending | (none) | `outcome: completed \| dropped` | Load-time: every Done task → `completed` (history unknown). |
| Phase timestamp | `stateChangedAt` | keep the field (internal); optionally `stageChangedAt` | None. |
| Audit log | entries with `working` / `awaiting` / older `dev` / `await` | unchanged | **Never rewritten**; readers label old values ("Working", "Awaiting", "Dev", "Await"), as with the dev → working rename. |
| Task state validation | rejects anything but the four old ids | accepts new ids; reads old ids through the migration | Old ids must never make `listBoard` fail (the v0.2.3 empty-board failure). |

### User files (`~/.harbormaster/rules/`)

| What | Today | New | Migration |
|---|---|---|---|
| Folder | `~/.harbormaster/rules/` | `~/.harbormaster/automations/` | One-time on start: copy, keep the old folder as a dated backup (`rules.bak-<date>`), never delete it. |
| Global file | `rules.yaml` | `general.yaml` + one file per type (exact layout: automations design task) | One-time: the shipped defaults move to their types (Development, Review) and General; user-written rules are translated mechanically (below) and land in General unless they test a type-specific field. |
| Per-repo overrides | `repos/<repo>.yaml` (replace the global list) | removed (C6) | If any exist: move to `automations/legacy-repos/`, unloaded, and file one Other inbox item listing them. (None on the developer's Mac.) |
| Move action | `move: { to: working \| awaiting \| done, kind }` | `move: { to: <stage id> }` | Translate: `working` → the type's in-progress stage, `awaiting` + kind → the stage from the table above, `done` → `done`. |
| CEL fields | `task.state`, `task.awaiting.kind`, deploy `stageId` | `task.phase`, `task.stage`, `task.environment`; new `task.type`, `task.outcome` | Translate comparisons (`task.state == "working"` → `task.phase == "in-progress"`, `task.awaiting.kind == "review"` → `task.stage == "in-review"`). After migration the loader rejects `.state` / `.awaiting` references with a pointer to the new name (as with `"dev"`), never failing silently. |
| Events | `harbormaster.task.stateChanged`, `…awaitingChanged` (snapshot-diff field names) | `harbormaster.task.phaseChanged`, `…stageChanged`, `…outcomeChanged`, `…typeChanged` | Translate `on:` globs naming the old events; `harbormaster.task.*` globs need nothing. |
| Schema | `rules.schema.json` | `automations.schema.json` | Rewritten by core. |
| Managed guides | `rules/AGENTS.md`, `rules/CLAUDE.md` | same files in `automations/` | Rewritten by core on start (already managed). |
| Addon manifests | `provides.awaitingKinds` | `provides.stages` (waiting stages) | Accept the old key with a deprecation warning for one release. |

### `config.json`

| What | Today | New | Migration |
|---|---|---|---|
| Automations switch | `automation` | `automation` (unchanged) | None. |
| Deploy pipeline | `repositories.<id>.deployment.stages[]` | `repositories.<id>.deployment.environments[]` | Load-time: read either key, write `environments`; keep reading `stages` for a transition period (the other Mac may run an older build). |
| Inbox priority filter | `inbox.priorityFilter` (CEL, may test `task.state`) | same key | Translate CEL as for automations. |
| Default type | (none) | e.g. `launch.defaultType` | New, default `development`. |

### Renderer `localStorage`

| Key | Change | Migration |
|---|---|---|
| `harbormaster.board.collapsedColumns` | holds `working` / `awaiting` | Map to `in-progress` / `waiting` on read. |
| `harbormaster.board.collapsedGroups` | group keys include awaiting kinds | Map kinds to stage ids on read, or drop unknown keys (cosmetic). |
| `harbormaster.newTaskPrefs`, `harbormaster.newTaskDraft` | `mode: task \| review \| chat` | Read `mode`, write `type` (`task` → `development`). |
| `harbormaster.rules.editWith` | name | Copy to `harbormaster.automations.editWith`. |
| (new) | the selected board view | New key, default All tasks. |

### Core API (`CoreCommands`, contracts, `core:*` IPC)

No persisted data; all clients ship together. Update together with the
types and tests.

| Today | New |
|---|---|
| `TaskState`, `Task.state`, `Task.awaiting`, `AwaitingKind` | `TaskPhase`, `Task.phase`, `Task.type`, `Task.stage`, `Task.environment`, `Task.outcome` |
| `startTask`, `moveTask(taskId, state)`, `toAwait(taskId, kindId, options)` | `moveTask(taskId, stageId, options)` (Start = move out of Backlog) |
| `listAwaitingKinds(taskId)` (`engines/awaiting-kinds.ts` registry) | stage listing per task (stage options: inputs, availability, side-effect notices) |
| `toDone(taskId, options)` | `toDone(taskId, { outcome: "completed" \| "dropped", … })` |
| `listRules`, `setRulesEnabled`, `rulesCheck`, `RulesListing`, `Rule`, `RuleFile`, `contracts/rules.ts` | `listAutomations`, `setAutomationsEnabled`, `automationsCheck`, `Automation*`, `contracts/automations.ts` |
| `ListEventsFilter.ruleId` | `automationId` |
| `listBoard()` columns by state, awaiting groups by kind | view-aware listing: phases with stage groups, or a type's stages |
| `LaunchTaskInput.mode: task \| review \| chat` | `type` |
| `access/local-rules-file-access.ts`, `engines/rules/*` | `automations` naming |

### CLI / MCP (agents and scripts read these)

| Today | New | Migration |
|---|---|---|
| `harbormaster rules list \| on \| off \| check` (ops `rules_list`, `rules_enable`, `rules_check`) | `harbormaster automations …` (`automations_list`, `automations_enable`, `automations_check`) | Keep `rules` as a deprecated alias for one release (prints the new name). |
| `harbormaster events --rule <id>` | `--automation <id>` | Accept `--rule` as an alias for one release. |
| `harbormaster_launch_task` `mode: task \| review \| chat` | `type: development \| review \| chat \| <custom>` | Accept `mode` (task → development) for one release: user skills and prompts may still send it. |
| `subtask_status` text "board column (plus the awaiting reason)" | "stage (phase)" | None (tool name unchanged). |
| `find_tasks` / `subtask_status` result fields naming `state` / awaiting | `phase`, `stage`, `type` | None. |
| `report_status` `status: done \| blocked` | unchanged | None. Note: "done" there is the agent's run outcome, not the Done phase. |
| Kickoff contract (`engines/launch-kickoff.ts`) | mentions of columns, if any | phase / stage words | None. |

### UI strings and keys

| Where | Today | New |
|---|---|---|
| Board columns | Backlog / Working / Awaiting / Done | Backlog / In progress / Waiting / Done (All tasks), or the type's stages |
| Board header | (none) | view switch All tasks \| Development \| Review \| Chat \| … |
| Awaiting group headings | Review / Slack response / Deployment · <stage> / Author response | stage names (In review, Waiting on reply, Approved, Deploying · <environment>, Waiting on author) with a type tag |
| Workspace header / board key | "Await…" (`r`, review preselected) | "Move to…" (`r`, next stage preselected); Done; new **Drop** |
| Done card | (none) | "Dropped" chip |
| Sidebar entry | Rules (⌘⇧R, `ListChecks`) | Automations (shortcut decided in the rename task) |
| Rules page | "Rules on/off", banner "Rules are turned off — …", file headers ("applies to every repository without an override") | "Automations on/off", "Automations are turned off …", type tiles + General; per-repo header strings removed |
| Rules page Edit | "Edit in chat" title "Edit rules" | "Edit automations" |
| Settings → General | "Automation is on · Manage rules →" | "Automations are on · Manage automations →" |
| Board banner | "Automation paused" | "Automations paused" |
| "+ New task" | button | "+ New task ▾": types, then Import… |
| Composer | Task \| Review \| Chat switch | type switch (Development \| Review \| Chat, dropdown past three) |
| Onboarding concepts step | Rules concept, column names | Automations, types, phases |
| Audit / activity lines | "moved to Working / Awaiting" | stage names; old entries keep their words |

### Docs to update with the rename

`docs/design-decisions.md` (#16 three verbs, #19 column names, "Three
verbs, awaiting kinds are data", "Column names: Working, and running
agents"), `docs/rules-page.md` (Domain language, header strings),
`docs/settings.md` (S13, Automation row), `docs/new-task-composer.md`
(Task / Review / Chat), `docs/import.md` (I6 "Working"), `docs/release-plan.md`
(Rules engine), the managed rules guide (`engines/rules/rules-guide.ts`).

## Migration rules

From the v0.2.3 incident (the dev → working rename shipped without a
migration and left the other Mac's board empty: `listBoard` threw on an
unknown state id):

1. **Every persisted rename gets a load-time migration** in core's access
   layer: read old and new, write new. Idempotent: running it twice
   changes nothing.
2. **Older builds must keep working during the transition.** The other
   Mac may run the previous release against a synced or copied state dir;
   an older build rejects unknown state ids. So for at least one release,
   core dual-writes the legacy fields (`state`, `awaiting`, and
   `deployment.stages`) next to the new ones, or the release notes say
   "upgrade every Mac before opening the new version" and the release
   summary gives that instruction first.
3. **User files are never deleted:** the rules folder is copied, the old
   one kept as a dated backup.
4. **History is not rewritten:** audit log entries keep their raw words.
5. **Never fail silently:** an old field in a CEL condition is translated
   by the migration and rejected with a pointer afterwards; an unknown
   state id never makes the board empty.
6. **Agent-facing renames get a one-release alias** (`mode`, `rules`,
   `--rule`), because skills and prompts outside the repo still use them.
