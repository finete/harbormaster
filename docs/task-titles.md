# Task titles

A task created without a typed title used to keep the prompt's first line
forever (the composer's `deriveTitle`, cut to 60 characters). Now that line only
stands in until a better name arrives: the agent session's own title, or a name
the agent picks when asked. The agent session's tab carries the same name.

## Decisions

| # | Decision |
|---|---|
| T1 | **Who wrote the title is recorded.** `Task.titleSource`: `prompt` (the prompt's first line), `session` (the agent session's own title), `agent` (the agent's `set_task_title` call). Absent = the user wrote it: typed in the composer, renamed in the sidebar (`updateTaskState` with a new title clears the field), or any task from before the field existed. Launched tasks (`launch_task`), imports, automations and PR titles (`Review: <title>`) are written deliberately and carry none. |
| T2 | **The composer marks a prompt title.** `createTask` / `launchTask` take `titleSource: "prompt"` when no title was typed and the prompt's first line became the title (`submitTitleSource`). A Review draft's PR title is not a prompt title. |
| T3 | **Agents that title their sessions are adopted, never asked.** `HarnessCapabilities.sessionTitle: "generated"` (Claude Code's `ai-title`, a `/rename` winning over it; Codex's `thread_name` in `session_index.jsonl`; Cursor's `meta.json` `title`), read by `HarnessAdapter.readSessionTitle` (`access/session-title-access.ts`). Seen on disk: Claude Code writes its AI title after the first turn and repeats it; Codex's index names every thread; Cursor's recorded chat (fixture 2026.11.22) carries a generated title. No extra model call, no prompt text. |
| T4 | **Adopted at turn ends.** Core reads the title when a turn ends (the presence record's `runningTurn` true → false, from any of OSC 7501, a `stop` boundary or hook presence) and when the session ends (`manager/title-runtime.ts`, one read per task at a time). A `prompt` or `session` title is replaced; `agent` and user titles are not. |
| T5 | **Reads stay O(new lines).** The append-only files (Claude and Pi transcripts, Codex's index) are scanned from where the previous read stopped (`AppendedLinesScanner`); only lines containing the title marker are parsed. A transcript of hundreds of MB costs one full scan once per app run (measured: a 107 MB transcript in 71 ms, the next turn's read in 0.2 ms). |
| T6 | **Agents that name no session are asked once.** `sessionTitle: "named"` (Pi: a session has a name only after `/name` or an extension's `pi.setSessionName()`, per its `docs/session-format.md` and changelog): `claimInitialPrompt` appends `TITLE_REQUEST` to the first prompt of a `prompt`-titled task, asking for the `set_task_title` tool. Not appended to a prompt starting with a `/command` or `$skill` (the rest of the prompt is its arguments). Pi's `/name` is adopted like T3 too. `none` (custom CLIs: no session titles, no Harbormaster tools): nothing is adopted or asked. |
| T7 | **`set_task_title`** (catalog tool, MCP + CLI): renames the caller's task unless the user wrote its title (the result says "Kept the title …"); the cleaned title (one line, wrapping quotes dropped, at most 80 characters cut at a word) becomes `agent`, and session titles stop replacing it. |
| T8 | **The session tab is the task's name.** The primary (agent session) pane's tab shows the task's title and follows every change (`TaskWorkspace`); the agent's own OSC title no longer reaches it (it was `π <OSC title>`, Pi's being `π - <folder>`). Shell tabs keep tracking their OSC titles. |

## Not done

- **Naming the agent's own session after a typed title.** Claude Code 2.1.334
  has `--name <name>` (shown in its `/resume` picker); the floor (2.1.295) is
  not verified to accept it, and an unknown flag stops the launch. Pi and Codex
  have no launch flag for it.
- **Titles from a separate model call.** Rejected: a model, credentials and cost
  in core for what the agents already produce.
