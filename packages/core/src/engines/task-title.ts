// Engine: who may rename a task, and how an agent's title is cleaned
// (docs/task-titles.md). Pure: no I/O.

import type { HarnessCapabilities } from "../contracts/harness.js";
import type { Task, TaskTitleSource } from "../contracts/model.js";

/** Longest title an agent's own naming sets; longer ones are cut at a word. */
export const MAX_AGENT_TITLE_CHARS = 80;

/** One line, no wrapping quotes, at most `MAX_AGENT_TITLE_CHARS`; `undefined` when nothing is left. */
export function cleanAgentTitle(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let title = raw.replace(/\s+/g, " ").trim();
  const quoted = /^["'`“‘]([^"'`“”‘’]*)["'`”’]$/.exec(title);
  if (quoted) title = (quoted[1] ?? "").trim();
  if (!title) return undefined;
  if (title.length <= MAX_AGENT_TITLE_CHARS) return title;
  const cut = title.slice(0, MAX_AGENT_TITLE_CHARS - 1);
  const lastSpace = cut.lastIndexOf(" ");
  const base = (lastSpace > 20 ? cut.slice(0, lastSpace) : cut).replace(
    /[\s.,;:!?-]+$/,
    "",
  );
  return `${base}\u2026`;
}

/** The session's own title replaces a prompt-derived title or an earlier session title. */
export function sessionTitleMayReplace(
  source: TaskTitleSource | undefined,
): boolean {
  return source === "prompt" || source === "session";
}

/** `set_task_title` replaces any title the user did not write. */
export function agentTitleMayReplace(
  source: TaskTitleSource | undefined,
): boolean {
  return source !== undefined;
}

/** The line appended to the first prompt of a task its agent should name. */
export const TITLE_REQUEST =
  "Harbormaster: this task is still named after the first line of this prompt. Before you start, call the Harbormaster `set_task_title` tool once with a short title (3-6 words) that names the work.";

/**
 * Whether the first prompt asks the agent to name the task: the title is
 * still the prompt's, and the agent titles no session by itself (an agent
 * that does gets its own title adopted instead).
 */
export function asksAgentForTitle(
  task: Pick<Task, "titleSource">,
  sessionTitle: HarnessCapabilities["sessionTitle"],
): boolean {
  return task.titleSource === "prompt" && sessionTitle === "named";
}
