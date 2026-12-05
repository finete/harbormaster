// Engine: who may rename a task, and how an agent's title is cleaned
// (docs/task-titles.md). Pure: no I/O.

import type {
  HarnessCapabilities,
  SessionTitle,
} from "../contracts/harness.js";
import type { Task, TaskTitleSource } from "../contracts/model.js";
import { cutAtWord } from "../utilities/cut-at-word.js";

/** Where an agent's title is cut at a word. */
export const MAX_AGENT_TITLE_CHARS = 80;

/** One line, no wrapping quotes, cut at a word past `MAX_AGENT_TITLE_CHARS`; `undefined` when nothing is left. */
export function cleanAgentTitle(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let title = raw.replace(/\s+/g, " ").trim();
  const quoted = /^["'`“‘]([^"'`“”‘’]*)["'`”’]$/.exec(title);
  if (quoted) title = (quoted[1] ?? "").trim();
  return title ? cutAtWord(title, MAX_AGENT_TITLE_CHARS) : undefined;
}

/** The user wrote the title: nothing an agent or its session says replaces it. */
export function isUserTitle(source: TaskTitleSource | undefined): boolean {
  return source === undefined;
}

/**
 * The task's title after its session titled itself: a person's rename in
 * the agent (`byUser`) becomes the user's title; the agent's own title
 * replaces only the prompt's first line, once, so a later one never renames
 * the task mid-task. `undefined` = unchanged.
 */
export function adoptSessionTitle(
  task: Pick<Task, "title" | "titleSource">,
  session: SessionTitle,
): Pick<Task, "title" | "titleSource"> | undefined {
  if (isUserTitle(task.titleSource)) return undefined;
  if (session.byUser) return { title: session.title };
  if (task.titleSource !== "prompt" || session.title === task.title) {
    return undefined;
  }
  return { title: session.title, titleSource: "session" };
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
