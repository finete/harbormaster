// The catch-up card's wording and key rules (docs/catch-me-up.md D6-D8, D10).
// Free of React and the DOM (tests/catch-up-lines.test.ts).
import type { CatchUp, PresenceBadge, Task } from "../../../preload/api";
import { prSummary } from "../components/pr-badge";
import { presenceItem } from "./inbox-items";
import { absoluteDateTime } from "./time-format";

export interface CatchUpLine {
  label: "Needs you" | "About" | "Next" | "PR";
  text: string;
}

export function catchUpLines(input: {
  catchUp: CatchUp;
  task: Task;
  presence: PresenceBadge | undefined;
  waitingOnParent: boolean;
}): CatchUpLine[] {
  const { catchUp, task, presence, waitingOnParent } = input;
  const { about } = catchUp;
  const lines: CatchUpLine[] = [];
  const question = openQuestion(task, presence, waitingOnParent);
  if (question) lines.push({ label: "Needs you", text: question.text });
  if (about && about.text !== question?.note) {
    lines.push({ label: "About", text: about.text });
  }
  if (about?.next) lines.push({ label: "Next", text: about.next });
  if (task.pr) {
    const checks = checksText(task.pr);
    lines.push({
      label: "PR",
      text: `${prSummary(task.pr)}${checks ? ` \u00b7 ${checks}` : ""}`,
    });
  }
  return lines;
}

/** What the agent is stopped on, in the Inbox's words; a finished turn is not a question. */
function openQuestion(
  task: Task,
  presence: PresenceBadge | undefined,
  waitingOnParent: boolean,
): { text: string; note?: string | undefined } | undefined {
  const item = presenceItem(task, presence, waitingOnParent);
  if (item?.kind === "asked") return { text: item.title };
  if (item?.kind === "reported" && presence?.outcome?.status === "blocked") {
    return { text: item.title, note: presence.outcome.note };
  }
  return undefined;
}

function checksText(pr: NonNullable<Task["pr"]>): string | undefined {
  if (pr.state !== "open" && pr.state !== "draft") return undefined;
  if (pr.checks === "success") return "checks passed";
  if (pr.checks === "failure" || pr.checks === "error") return "checks failed";
  return undefined;
}

/** "Away 2 days · recap from Tue 4:20 PM, before the latest turn". */
export function catchUpSubtitle(
  catchUp: CatchUp,
  now: number,
  running: boolean,
  locale?: string,
): string {
  const { about, since } = catchUp;
  const parts = [`Away ${awayText(now - Date.parse(since))}`];
  if (about) {
    const when = momentText(about.at, now, locale);
    parts.push(
      `${about.source} from ${when}${about.stale ? ", before the latest turn" : ""}`,
    );
  }
  if (running) parts.push("agent is working");
  return parts.join(" \u00b7 ");
}

function awayText(ms: number): string {
  const minutes = Math.max(1, Math.floor(ms / 60_000));
  if (minutes < 60) return plural(minutes, "minute");
  const hours = Math.floor(minutes / 60);
  return hours < 24
    ? plural(hours, "hour")
    : plural(Math.floor(hours / 24), "day");
}

function plural(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

const WEEKDAY_WINDOW_MS = 6 * 24 * 60 * 60_000;

function momentText(iso: string, now: number, locale?: string): string {
  if (now - Date.parse(iso) > WEEKDAY_WINDOW_MS) {
    return absoluteDateTime(iso, now, locale);
  }
  return new Date(iso).toLocaleString(locale, {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  });
}

const PULL_REQUEST_URL =
  /(?<!\]\()https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)(?:[/#?][\w\-./#?=&%]*[\w/])?/g;

/** Full pull request URLs outside code become short markdown links (`owner/repo#12`). */
export function shortenPullRequestUrls(text: string): string {
  return text
    .split(/(`[^`]*`)/)
    .map((part) =>
      part.startsWith("`")
        ? part
        : part.replace(PULL_REQUEST_URL, "[$1#$2]($&)"),
    )
    .join("");
}

const MODIFIER_KEYS = new Set([
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "CapsLock",
  "Fn",
]);

/** Whether a keydown is text or a terminal key, not a bare modifier or an app shortcut. */
export function isTyping(event: Pick<KeyboardEvent, "key" | "metaKey">) {
  return !event.metaKey && !MODIFIER_KEYS.has(event.key);
}

/**
 * What a keydown does to an open card. Esc and Enter only close it: passed
 * on, Esc would interrupt the agent and Enter could accept a prompt the card
 * is covering. Anything else typed closes it and still reaches the terminal.
 */
export function catchUpKey(
  event: Pick<KeyboardEvent, "key" | "metaKey">,
  focusInCard: boolean,
): "close" | "close-and-pass" | "ignore" {
  if (!isTyping(event)) return "ignore";
  if (event.key === "Escape") return "close";
  if (focusInCard) return "ignore";
  return event.key === "Enter" ? "close" : "close-and-pass";
}
