import type { CatchUp, CatchUpAbout } from "../contracts/catch-up.js";
import type { SessionRecap } from "../contracts/harness.js";
import type { GlobalConfig, PresenceRecord } from "../contracts/model.js";
import {
  DEFAULT_CATCH_UP_AFTER_MINUTES,
  DEFAULT_CATCH_UP_ENABLED,
} from "../contracts/settings.js";

export function catchUpEnabled(config: Pick<GlobalConfig, "catchUp">): boolean {
  return config.catchUp?.enabled ?? DEFAULT_CATCH_UP_ENABLED;
}

/** Whether a task last looked at `viewedAt` has been left long enough. */
export function awayLongEnough(
  viewedAt: string,
  now: Date,
  config: Pick<GlobalConfig, "catchUp">,
): boolean {
  const minutes =
    config.catchUp?.afterMinutes ?? DEFAULT_CATCH_UP_AFTER_MINUTES;
  return now.getTime() - Date.parse(viewedAt) >= minutes * 60_000;
}

const NEXT_STEP =
  /(?:([.!?])\s+|;\s+)(?:and\s+)?(?:next(?:[,:]\s+|\s+(?=(?:you|I|we)\b))|(?:(?:the|your)\s+)?next (?:step|action)(?:\s+is(?:\s+to)?|:)\s+)(\S[\s\S]*)$/i;

/** Splits a recap's closing "Next, …" off; the whole text stays in `about` when there is none. */
export function splitRecap(recap: string): { about: string; next?: string } {
  const text = recap.trim();
  const match = NEXT_STEP.exec(text);
  const next = match?.[2]?.trim();
  if (!match || !next) return { about: text };
  return {
    about: `${text.slice(0, match.index)}${match[1] ?? "."}`,
    next: `${next.charAt(0).toUpperCase()}${next.slice(1)}`,
  };
}

/** The agent's last `report_status` note, live or left behind by an ended session. */
export function reportedNote(
  record: Pick<PresenceRecord, "outcome" | "ended"> | undefined,
): { text: string; at: string } | undefined {
  const report = record?.outcome ?? record?.ended;
  const text = report?.note?.trim();
  return report && text ? { text, at: report.at } : undefined;
}

export function buildCatchUp(input: {
  viewedAt: string;
  recap?: SessionRecap | undefined;
  report?: { text: string; at: string } | undefined;
  runningTurn?: boolean | undefined;
}): CatchUp {
  const about = catchUpAbout(input);
  return { since: input.viewedAt, ...(about ? { about } : {}) };
}

function catchUpAbout({
  recap,
  report,
  runningTurn = false,
}: Pick<
  Parameters<typeof buildCatchUp>[0],
  "recap" | "report" | "runningTurn"
>): CatchUpAbout | undefined {
  if (recap && !(report && recap.stale && report.at > recap.at)) {
    const { about, next } = splitRecap(recap.text);
    return {
      source: "recap",
      text: about,
      ...(next ? { next } : {}),
      at: recap.at,
      stale: recap.stale || runningTurn,
    };
  }
  if (!report) return undefined;
  return {
    source: "report",
    text: report.text,
    at: report.at,
    stale: runningTurn,
  };
}
