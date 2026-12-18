# Automations rework and the language rename

Implementation design for `docs/language.md` (concepts C1-C12, names
N1-N13): task types with stages in fixed phases, Rules → Automations, and
every rename in its "Rename impact" section, each with its migration.
Contracts: `packages/core/src/contracts/stages.ts` and
`contracts/automations.ts` (plus optional fields on `Task`, `BoardColumn`,
`BoardGroup`, `ToDoneOptions`, `CreateTaskInput`, `LaunchTaskInput`).

The concepts and names were grilled (docs/language.md). The decisions below
(A1-A16) are the feature owner's, made so the work can be split; challenge
any of them in review.

## Decisions

| # | Decision |
|---|---|
| A1 | **Folder.** `<stateDir>/automations/` holds `general.yaml` (automations tied to no type), `types/<typeId>.yaml` (one per type: definition + its automations), the managed `AGENTS.md` / `CLAUDE.md`, and JS escape-hatch modules as today. `legacy-repos/` holds moved-aside per-repository overrides (listed, never loaded). |
| A2 | **Built-in types are shipped files**, written when missing (never overwritten) from `engines/task-types.ts` defaults: `types/development.yaml`, `types/review.yaml`, `types/chat.yaml`. They are editable (C11); "Restore defaults" rewrites missing ones. A built-in type file that fails to load falls back to its shipped definition (its automations do not load) and the file shows its problems: a broken file never takes the type away. A user type file that fails to load contributes nothing; its tasks keep their stored `type`/`stage` and show under All tasks with the stage id as label. |
| A3 | **Type file format** (YAML, schema `automations.schema.json`): `id`, `label`, `description?`, `icon?`, `folder` (`worktree` \| `pr-checkout` \| `in-place`), `needs` (`branch` \| `pull-request` \| `nothing`), `defaults?` (`agent`, `model`, `thinking`, `prompt`), `stages[]` (`id`, `label`, `phase`, `description?`, `behavior?`, `prompt?`, `agent?`, `model?`, `startAgent?`), `automations[]` (today's rule shape: `id`, `label`, `on`, `if?`, `do`). `general.yaml`: `automations[]` only. Validation: stage ids unique, ≥1 stage in `backlog`, `in-progress`, `done`, exactly one `done` stage (id `done` in the built-ins), `behavior` a registered id. The file name must equal `<id>.yaml`. |
| A4 | **Stage behaviors are today's awaiting kinds**, re-homed: `review` (push + open/reuse PR), `slack` (optional permalink input, "Waiting on reply"), `deploy` (squash-merge a still-open PR, then the first environment; unavailable while GitHub's `mergeStateStatus` is `DIRTY`, `BEHIND`, `BLOCKED` or `DRAFT`, with the reason shown; the workspace's **Merge** button and the board's `m` key enter it for an approved PR, or any open PR when the base branch requires no review), `author-response`. Same registry (`engines/awaiting-kinds.ts` → `engines/stage-behaviors.ts`), same `assess` / `onEnter` code; a behavior's awaiting record becomes `stageInputs` + `environment`. Addon `provides.awaitingKinds` is read as `provides.stages` (behavior ids) with a deprecation warning. |
| A5 | **Phase behavior is fixed in core**, never configurable: Start = leaving `backlog` (worktree/session setup as `startTask` today); entering `done` = the Done question and forced cleanup as `toDone` today (with `outcome`); the board's "your move" / waiting semantics follow `waiting`. A move *into* the done stage goes through `toDone` (UI and automations alike); `moveTask` refuses a done stage. Allowed phase transitions are today's state transitions renamed (`engines/task-transitions.ts`). |
| A6 | **Which automations run for an event:** General automations for every event (as today's global list); a type's automations only for events whose subject is a task of that type. Order: the task's type file first, then General. Per tick a task still makes at most one move (first matching wins); inbox / createTask / message actions all run. |
| A7 | **`move` target** (`StageMoveActionInput`), and likewise `moveTask(taskId, stageId)`: `to` / `stageId` is a stage id of the task's own type, or a phase id meaning "the type's first stage in that phase" (stage id wins). Unknown target → action outcome `failed` with "no stage <to> in type <type>". `environment` picks a deploy environment; `enter` (default false) runs the behavior's on-entry action; `outcome` for done. |
| A8 | **CEL `task` view:** `phase`, `type`, `stage`, `stageInputs` (map, `{}` when none), `environment` (`{id, label}` or null), `outcome` (or null); `repo.deployment.environments` (was `.stages`). The old `task.state` / `task.awaiting` and `repo.deployment.stages` are gone: after migration, the loader rejects a file referencing them with a pointer to the new names (as the dev → working rename did), never silently. Snapshot-diff events follow the view's field names: `harbormaster.task.phaseChanged`, `.stageChanged`, `.typeChanged`, `.outcomeChanged`, `.environmentChanged`. |
| A9 | **Default automations** (translated 1:1 from today's defaults, parity test kept): Development: PR merged → `deploying`; Needs changes (from `in-review` or `approved`) → `in-progress`; Review requested → `in-review`; **PR approved → `approved`** (new: `facts.github.reviewDecision == "approved"`, from `in-progress`/`in-review`, author tasks); Pipeline added; Stage deployed (`environment: next`); Fully deployed → `done`; **No pipeline → `done`** (new: a merged task waiting at the environment-less `__production` in a repository with no pipeline lands; delete it to keep the manual wait). Review: Author activity (`waiting-on-author` → `reviewing`); PR closed → `done`. General: Review request (inbox, Create review task with `type: review`). |
| A10 | **Folder migration, once, on start** (`migrateRulesFolder`, access layer, idempotent): if `automations/` is missing and `rules/` exists: copy `rules/` to `rules.bak-<YYYYMMDD>` (kept forever), then write the new folder. A `rules.yaml` byte-equal to a shipped default (any released `DEFAULT_RULES_YAML`, or the `movers` variants) is replaced by the new defaults. Otherwise each rule is translated mechanically (A11) into `general.yaml`; a rule it cannot translate goes to `untranslated.yaml` (listed under Not loaded, never loaded) so the rest of General still runs, and one Priority inbox item names the rules that are off with an Open Automations button (a `rules.yaml` that is not a rules list at all goes there whole and General gets the shipped default) (the built-in type files are written fresh from defaults, minus any default rule id the user's file deleted or edited: an edited default stays in `general.yaml` translated; a deleted one is not re-added). `repos/**` move to `legacy-repos/` and one Other inbox item lists them. JS modules are copied as-is. The old folder is never deleted. |
| A11 | **Mechanical translation** (`engines/automations/translate.ts`, pure, unit-tested on every shipped default and on edited samples): `move {to: working}` → `{to: in-progress}`; `{to: awaiting, kind: k}` → the built-in stage for `k` (`review` → `in-review`, `slack` → `waiting-on-reply`, `deploy` → `deploying`, `author-response` → `waiting-on-author`, an addon kind → the same id); `input.stage` → `environment`; `{to: done}` unchanged. CEL: `task.state == "working"` → `task.phase == "in-progress"`, `"awaiting"` → `"waiting"`, `task.awaiting.kind == "x"` → `task.stage == "<stage for x>"`, `task.awaiting.stageId` → `task.environment.id`, `repo.deployment.stages` → `repo.deployment.environments`, event names `harbormaster.task.stateChanged` → `phaseChanged`. Anything it cannot translate is kept verbatim with a problem line, so the file shows "not loaded" with the reason (never a silent no-match). |
| A12 | **Task migration** (`json-task-state-access.ts`, on every load, idempotent): fills `phase` / `type` / `stage` / `stageInputs` / `environment` / `outcome` per docs/language.md "Persisted state", and **dual-writes** the legacy `state` and `awaiting` from `phase`/`stage` on every save, so a previous release on the other Mac still reads the file (an unknown `state` is what emptied the board in v0.2.3). Legacy fields are removed in a later release. A task whose `type` names a type that no longer loads keeps its fields. |
| A13 | **Config migration:** `repositories.<id>.deployment.environments` is read (and `stages` as a fallback when `environments` is absent); writes go to `environments` and keep `stages` equal for the transition. `launch.defaultType` (new, default `development`). `inbox.priorityFilter` CEL is translated as in A11 on load (in memory) and rewritten on the next settings write. |
| A14 | **Board views:** `listBoard(view?: BoardView)`, default `{kind: "all"}`. All tasks: four phase columns; groups by stage (type tag + stage label, built-in types' stage order, then user types) then repository, children nested by lineage as today. A type's view: one column per stage; groups by repository (a deploy stage: by environment, then repository). The renderer persists the selected view (`harbormaster.board.view`). |
| A15 | **Change type / Continue as** (C8): `changeTaskType` is allowed when the task is in `backlog` or satisfies the new type's `needs` (`branch`: has a repository worktree binding; `pull-request`: has `pr`; `nothing`); the stage maps to the new type's first stage in the same phase unless `stageId` is given; a refusal returns `ChangeTaskTypeRefusal`. `continueAsType` creates a new task (same repository / folder, the new type's default folder setup, `launchedFromTaskId` = source, first session forks the source's latest session via `forkFromSessionPath`); the source is untouched. UI: the task menu's "Change type…" lists types; refused ones show "Continue as <type>". |
| A16 | **Agent-facing aliases for one release:** CLI `rules …` → `automations …` (prints the new name to stderr); `events --rule` → `--automation`; ops `rules_*` → `automations_*` (old names accepted); `launch_task` `mode` (`task` → `development`, `review`, `chat`) accepted when `type` is absent; the socket op names likewise. |

## Accepted implementation deviations (child A)

- `Task.phase` / `type` / `stage` are required in core; the legacy `state` / `awaiting` exist only on disk (dual-written on save, stripped on load). `BoardColumn.state` is gone (`id`, `phase` required).
- The environment-less deploy wait is `environment: {id: "__production", label: "Production deploy"}`, not absent, so the dual-write stays lossless.
- A scratch task (no repository, no folder) migrates to `chat` (it cannot satisfy Development's `branch` need).
- All tasks view: a task whose stage id equals its phase id (`backlog`, `in-progress`, `done`) gets no stage heading (repository groups only, as before); every other stage, and every waiting stage, is headed with its type tag.
- Contracts: `TaskSearchResult` carries `phase` / `stage` / `stageLabel` / `type` (no `state`); `TaskUsageRow.phase`; `Task.continuedFrom` (fork source of a `continueAsType` task, used once); `DeploymentPipeline.environments` (with the legacy `stages` alias); `GlobalConfig.launch.defaultType`.

## Built-in types (shipped files)

| Type | folder / needs | Stages (`id` label · phase · behavior) |
|---|---|---|
| `development` "Development" | worktree / branch | `backlog` Backlog · backlog; `in-progress` In progress · in-progress; `in-review` In review · waiting · `review`; `waiting-on-reply` Waiting on reply · waiting · `slack`; `approved` Approved · waiting; `deploying` Deploying · waiting · `deploy`; `done` Done · done |
| `review` "Review" | pr-checkout / pull-request | `backlog` Backlog; `reviewing` Reviewing · in-progress; `waiting-on-author` Waiting on author · waiting · `author-response`; `done` Done |
| `chat` "Chat" | in-place / nothing | `backlog` Backlog; `in-progress` In progress; `waiting-on-reply` Waiting on reply · waiting · `slack`; `done` Done |

Type tags on All tasks: "Dev", "Review", "Chat" (user types: their label).

## Commands (CoreCommands after the rename)

| Removed | Replaced by |
|---|---|
| `startTask(id)` | `moveTask(id, <first in-progress stage>)` (the manager keeps a private `startTask` for the Start path) |
| `moveTask(id, state, {awaiting})`, `toAwait(id, kind, {inputs})` | `moveTask(id, stageId, StageMoveOptions)` |
| `listAwaitingKinds(id)` | `listStageOptions(id)` |
| `toDone(id, opts)` | same, `opts.outcome` |
| `listBoard()` | `listBoard(view?)` |
| `listRules`, `setRulesEnabled`, `rulesCheck`, `ensureDefaultRules` | `listAutomations`, `setAutomationsEnabled`, `automationsCheck`, `ensureDefaultAutomations` |
| (new) | `listTaskTypes`, `changeTaskType`, `continueAsType` |
| `ListEventsFilter.ruleId` | `automationId` (audit entries keep their stored `ruleId` field) |

IPC channels follow the command names (`core:moveTask`, `core:listStageOptions`, `core:listAutomations`, …); preload `api.ts` / `index.ts` and `main/index.ts` handlers are updated with them.

## Layering

- **Access:** `json-task-state-access.ts` (A12 migration + dual-write), `json-config-access.ts` (A13), `local-automations-file-access.ts` (was `local-rules-file-access.ts`: reads `general.yaml`, `types/*.yaml`, `legacy-repos/**`, writes defaults/managed files, runs the one-time folder migration A10).
- **Engines (pure):** `engines/task-types.ts` (built-in definitions, stage lookup: first stage of a phase, next stage, `needs` check), `engines/stage-behaviors.ts` (was `awaiting-kinds.ts`), `engines/task-transitions.ts` (phases), `engines/board-grouping.ts` (views), `engines/automations/*` (was `engines/rules/*`: schema, file parsing incl. type files, evaluation with A6/A7, CEL views A8, translate A11, default files A9, managed guide).
- **Manager:** `core-manager.ts` (stage commands; Start/Done/Drop paths; `taskTypes()` provider that the automations runtime feeds), `automations-runtime.ts` (was `rules-runtime.ts`).
- The type registry flows one way: the automations runtime loads type files and hands `TaskTypeDefinition[]` to the manager (`setTaskTypes`); until then (and when every file fails) the manager uses `engines/task-types.ts` built-ins.

## UI

- **Board:** header view switch `All tasks | Development | Review | Chat | <user types>` (segmented, dropdown past five); column titles per A14; stage group headings with a type tag; Done cards show a "Dropped" chip when `outcome == "dropped"`; collapsed-columns persistence keyed by column id (migrate `working` → `in-progress`, `awaiting` → `waiting`).
- **Task actions:** "Await…" → **Move to…** (`MoveToDialog`: `listStageOptions`, inputs, notices; `r` opens it with the suggested stage preselected); **Done** and **Drop** (both ask the Done question; Drop passes `outcome: "dropped"`); **Change type…** with refusals offering **Continue as <type>**. Drag-and-drop: onto a stage column = `moveTask`; onto Done = `toDone`; in All tasks, onto a phase column = the type's first stage in that phase.
- **+ New task ▾:** split button; click = composer on `launch.defaultType`; menu = types (label + description), separator, Import…. Composer: the Task / Review / Chat segment becomes the type switch (segmented up to three, a dropdown beyond); `review` shows the PR block, `chat` runs in place, user types use their `folder`. Draft/prefs `mode` → `type` (`task` → `development`).
- **Automations page** (was Rules; sidebar entry "Automations", lucide `Workflow`, ⌘⇧R kept): top bar tabs Automations / Activity, switch "Automations on/off", Edit split button (Edit in chat titled "Edit automations", pointing at `automations/`). Top level: one tile per type (label, folder, stage chips with phase colors, automation count, task count) and a **General** section listing its automations; **legacy-repos** files listed under "Not loaded" with the reason. Clicking a tile drills into the type: "Starts with" chips, the stage flow (phase label under each stage, behavior note), and its automations (same rows and same On / If / Do sheet as today). Degenerate states carry over (automations off banner + Turn on; missing files → Restore defaults).
- **Strings:** every "Rules" / "rule" in UI copy → "Automations" / "automation"; Settings → General "Automations are on · Manage automations →"; board banner "Automations paused"; onboarding concept step uses tasks, types, stages, automations.

## CLI / MCP

**Command registry (2026-12-13, `docs/commands.md`):** a `run` action runs
any registry command (`with: { command, args }`), and an `inbox` button may
`run: <command id>` with `with` as its arguments instead of a built-in
`action`. Agents reach the same commands through `commands_list` /
`run_command`.

`harbormaster automations list|on|off|check` (ops `automations_list`, `automations_enable`, `automations_check`), `events --automation`, `launch_task` / `review_pull_request` / `createTask` take `type`; `find_tasks` and `subtask_status` report `type`, `stage` (label) and `phase` instead of the column + awaiting reason; aliases per A16. Tool descriptions say "stage" / "phase", never "column" / "awaiting".

## Tests

- core units: task migration (every legacy state/awaiting combination → fields; dual-write round trip readable by the old validator), type file parsing/validation, built-in fallback, stage lookup, `moveTask` per behavior (the old `toAwait` tests ported), `toDone` outcome, `changeTaskType` / `continueAsType`, board views grouping, translate (every shipped default + edited samples + untranslatable → problem), folder migration (default-equal → fresh; edited → general + backup; repos → legacy + inbox item; idempotent), A6 evaluation scoping, `move` target resolution (A7), CEL view, rules-parity test ported to automations.
- app units: board view model, move-to dialog model, composer type switch, automations page format (tiles, legacy, degenerate states), localStorage migrations.
- e2e (lean; each new one proven to fail with its feature reverted): update existing specs for the renamed strings; one spec for board views + Move to… + Drop; the rules spec becomes the automations spec (tiles, drill-in, sheet).

## Delivery

One owner branch (`moshe/product-language-concepts-research-names-9c94eb`), one PR (#23). Children branch off it (`baseBranch: parent`), commit and push to their own branches, **never open PRs**; the owner reviews each branch (up to three review round trips over `send_to_task`) and merges it locally into the owner branch.

| Child | Scope | Owns (files) |
|---|---|---|
| A. core types and stages | A2 built-in definitions in `engines/task-types.ts`, A4 behaviors, A5, A12, A13 (config), A14 (core), A15, `CreateTaskInput.type` / `LaunchTaskInput.type` in the manager, stage commands, `Task.phase/type/stage/...` made the source of truth, `TaskState` usage removed from core (kept only for the legacy dual-write), board grouping | `contracts/model.ts`, `contracts/commands.ts` (stage part), `contracts/stages.ts`, `engines/task-types.ts`, `engines/stage-behaviors.ts`, `engines/task-transitions.ts`, `engines/board-grouping.ts`, `engines/deployment.ts`, `access/json-task-state-access.ts`, `access/json-config-access.ts`, `manager/core-manager.ts`, core tests for these |
| B. automations engine | A1-A3 loading, A6-A11, A9 defaults, A13 priorityFilter translation, addons alias, managed guide, automations commands, audit filter, `contracts/rules.ts` → automation naming | `contracts/rules.ts`, `contracts/automations.ts`, `engines/rules/**` → `engines/automations/**`, `manager/rules-runtime.ts` → `automations-runtime.ts`, `access/local-rules-file-access.ts`, `schemas/`, core tests for these; in `core-manager.ts` only the wiring of the runtime and `setTaskTypes` |
| C. CLI / MCP | A16 and the CLI / MCP section | `core/src/tools/**`, `packages/cli/**`, `packages/extension/**` if it names these, tests for these |
| D. UI board and task verbs | Board, views, columns, Move to…, Done / Drop, Dropped chip, Change type / Continue as, sidebar and inbox strings, audit lines, board localStorage migration, preload/main IPC for stage commands, e2e for these | `renderer/src/components/Board*`, `TaskActions*`, `AwaitDialog` → `MoveToDialog`, `TaskWorkspace`, `Sidebar*`, `sidebar-model`, `lib/board-*`, `lib/task-mutations`, `lib/audit-lines`, `lib/inbox-items`, `lib/sidebar-persistence`, `preload/*` + `main/index.ts` (stage commands only) |
| E. UI automations page, composer, settings | Automations page, + New task ▾, composer type switch, draft/prefs migration, Settings / onboarding / banner strings, preload/main IPC for automation commands and `listTaskTypes` | `RulesView` → `AutomationsView`, `RuleSheet`, `RulesActivity`, `RulesList`, `RulesEditButton`, `lib/rules-format`, `NewTaskComposer`, `NewTaskPickers`, `lib/new-task-draft`, `settings/*`, `Onboarding`, `AutomationPausedBanner`, `App.tsx` (view/shortcut), `preload/*` + `main/index.ts` (automation commands only) |

Shared seams: D and E both touch `preload/api.ts`, `preload/index.ts`, `main/index.ts` (separate blocks; the owner resolves merge conflicts). C codes against the command names above. Children work in parallel against the contracts; each runs its package's typecheck and targeted tests, and is told which other children's files it must not edit.
