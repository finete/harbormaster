import { describe, expect, it } from "vitest";
import type { CatchUp, PresenceBadge, Task } from "../src/preload/api";
import {
  catchUpKey,
  catchUpLines,
  catchUpSubtitle,
  shortenPullRequestUrls,
} from "../src/renderer/src/lib/catch-up-lines";

const task = (pr?: Partial<NonNullable<Task["pr"]>>): Task =>
  ({
    id: "t1",
    title: "Lock timeout",
    phase: "in-progress",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...(pr ? { pr: { number: 50, state: "open", ...pr } } : {}),
  }) as Task;

const presence = (patch: Partial<PresenceBadge>): PresenceBadge => ({
  live: true,
  runningTurn: false,
  corroboration: "record",
  ...patch,
});

const catchUp = (about?: Partial<NonNullable<CatchUp["about"]>>): CatchUp => ({
  since: "2026-12-01T10:00:00.000Z",
  ...(about
    ? {
        about: {
          source: "recap",
          text: "Fixed the lock.",
          at: "2026-12-01T10:20:00.000Z",
          stale: false,
          ...about,
        },
      }
    : {}),
});

const lines = (
  input: Partial<Parameters<typeof catchUpLines>[0]>,
): Array<[string, string]> =>
  catchUpLines({
    catchUp: catchUp(),
    task: task(),
    presence: undefined,
    waitingOnParent: false,
    ...input,
  }).map((line) => [line.label, line.text]);

describe("catchUpLines", () => {
  it("puts an open question first, then about, next and the PR", () => {
    expect(
      lines({
        catchUp: catchUp({ next: "Merge it." }),
        task: task({ reviewDecision: "APPROVED", checks: "failure" }),
        presence: presence({
          status: { state: "blocked", message: "Merge now?" },
        }),
      }),
    ).toEqual([
      ["Needs you", "Merge now?"],
      ["About", "Fixed the lock."],
      ["Next", "Merge it."],
      ["PR", "#50 \u00b7 open \u00b7 approved \u00b7 checks failed"],
    ]);
  });

  it("a finished turn, or a question for the parent task, does not need you", () => {
    expect(
      lines({ presence: presence({ status: { state: "done" } }) }),
    ).toEqual([]);
    expect(
      lines({ presence: presence({ outcome: { status: "done" } }) }),
    ).toEqual([]);
    expect(
      lines({
        presence: presence({ status: { state: "blocked", message: "Which?" } }),
        waitingOnParent: true,
      }),
    ).toEqual([]);
  });

  it("says a blocked report once", () => {
    expect(
      lines({
        catchUp: catchUp({ source: "report", text: "no access" }),
        presence: presence({
          outcome: { status: "blocked", note: "no access" },
        }),
      }),
    ).toEqual([["Needs you", "Blocked: no access"]]);
  });

  it("mentions checks only once they settled on a live PR", () => {
    const pr = (patch: Partial<NonNullable<Task["pr"]>>) =>
      lines({ task: task(patch) })[0]?.[1];
    expect(pr({ checks: "success" })).toBe(
      "#50 \u00b7 open \u00b7 checks passed",
    );
    expect(pr({ checks: "pending" })).toBe("#50 \u00b7 open");
    expect(pr({ state: "merged", checks: "failure" })).toBe(
      "#50 \u00b7 merged",
    );
  });
});

describe("catchUpSubtitle", () => {
  const at = (iso: string): number => Date.parse(iso);

  it("says how long, and where the text comes from", () => {
    expect(
      catchUpSubtitle(catchUp(), at("2026-12-01T10:45:00.000Z"), false),
    ).toBe("Away 45 minutes");
    expect(
      catchUpSubtitle(catchUp(), at("2026-12-01T11:59:00.000Z"), true),
    ).toBe("Away 1 hour \u00b7 agent is working");
    expect(
      catchUpSubtitle(
        catchUp({ stale: true }),
        at("2026-12-03T10:00:00.000Z"),
        false,
        "en-US",
      ),
    ).toMatch(
      /^Away 2 days \u00b7 recap from Tue \d+:20\s[AP]M, before the latest turn$/,
    );
  });
});

describe("shortenPullRequestUrls", () => {
  it.each([
    "See [PR 12](https://github.com/acme/web/pull/12).",
    "Run `gh pr view https://github.com/acme/web/pull/12`.",
    "Open `https://github.com/acme/web/pull/12`.",
  ])("leaves %j alone", (text) => {
    expect(shortenPullRequestUrls(text)).toBe(text);
  });

  it("shortens pull request links and leaves everything else", () => {
    expect(
      shortenPullRequestUrls(
        "Submit https://github.com/acme/web/pull/12#pullrequestreview-9 and https://github.com/acme/web/pull/13. See https://example.com/x",
      ),
    ).toBe(
      "Submit [acme/web#12](https://github.com/acme/web/pull/12#pullrequestreview-9) and [acme/web#13](https://github.com/acme/web/pull/13). See https://example.com/x",
    );
  });
});

describe("catchUpKey", () => {
  const press = (
    key: string,
    state: { metaKey?: boolean; focusInCard?: boolean; asking?: boolean } = {},
  ) =>
    catchUpKey(
      { key, metaKey: state.metaKey ?? false },
      {
        focusInCard: state.focusInCard ?? false,
        asking: state.asking ?? false,
      },
    );

  it("Esc and Enter close without reaching the agent; text and a paste close and pass", () => {
    expect(press("Escape")).toBe("close");
    expect(press("Enter")).toBe("close");
    expect(press("a")).toBe("close-and-pass");
    expect(press("v", { metaKey: true })).toBe("close-and-pass");
  });

  it("no key answers a prompt hidden under the card", () => {
    for (const key of ["1", "y", " ", "ArrowDown"]) {
      expect(press(key, { asking: true })).toBe("close");
    }
    expect(press("v", { metaKey: true, asking: true })).toBe("close");
  });

  it("ignores modifiers, app shortcuts and keys pressed on the card itself", () => {
    expect(press("Shift")).toBe("ignore");
    expect(press("c", { metaKey: true })).toBe("ignore");
    expect(press("Enter", { focusInCard: true })).toBe("ignore");
    expect(press("Escape", { focusInCard: true })).toBe("close");
  });
});
