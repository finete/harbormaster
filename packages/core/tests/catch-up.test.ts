// Catch-up (docs/catch-me-up.md): the pure rules, then the commands on real
// JSON state files with a Claude Code transcript in a temp dir. The recap
// line has the shape Claude Code 2.1.340 writes.

import {
  appendFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Clock } from "../src/contracts/index.js";
import { buildCatchUp, splitRecap } from "../src/engines/catch-up.js";
import { type Core, createCore } from "../src/index.js";

describe("splitRecap", () => {
  it.each([
    [
      "Reviewing PR #12: one blocker left. Next, submit the pending review.",
      "Reviewing PR #12: one blocker left.",
      "Submit the pending review.",
    ],
    [
      "The index is open and self-reviewed; next, get it merged.",
      "The index is open and self-reviewed.",
      "Get it merged.",
    ],
    [
      "The gate passes. The next step is getting a re-approval.",
      "The gate passes.",
      "Getting a re-approval.",
    ],
    [
      "The build fails. Next, you decide which fix to take. A is safer.",
      "The build fails.",
      "You decide which fix to take. A is safer.",
    ],
  ])("splits the next step off %j", (recap, about, next) => {
    expect(splitRecap(recap)).toEqual({ about, next });
  });

  it.each([
    "All fixes are live. Next week's promotion turns the flag on.",
    "The table is drafted and only needs you to send it.",
    "Next, submit the review.",
  ])("keeps %j whole", (recap) => {
    expect(splitRecap(recap)).toEqual({ about: recap });
  });
});

describe("buildCatchUp", () => {
  const viewedAt = "2026-12-01T00:00:00.000Z";
  const recap = {
    text: "Fixed the lock. Next, merge it.",
    at: "2026-12-01T10:00:00.000Z",
    stale: false,
  };
  const report = { text: "Done: lock fixed", at: "2026-12-01T09:57:00.000Z" };

  it("prefers the recap, unless the agent reported something after it", () => {
    expect(buildCatchUp({ viewedAt, recap, report }).about).toEqual({
      source: "recap",
      text: "Fixed the lock.",
      next: "Merge it.",
      at: recap.at,
      stale: false,
    });
    const later = { ...report, at: "2026-12-01T12:00:00.000Z" };
    expect(
      buildCatchUp({
        viewedAt,
        recap: { ...recap, stale: true },
        report: later,
      }).about,
    ).toMatchObject({ source: "report", text: "Done: lock fixed" });
  });

  it("marks either one stale while a turn is running", () => {
    expect(
      buildCatchUp({ viewedAt, recap, runningTurn: true }).about?.stale,
    ).toBe(true);
    expect(
      buildCatchUp({ viewedAt, report, runningTurn: true }).about?.stale,
    ).toBe(true);
  });

  it("still answers for an agent that wrote nothing", () => {
    expect(buildCatchUp({ viewedAt })).toEqual({ since: viewedAt });
  });
});

class TestClock implements Clock {
  current = Date.parse("2026-12-01T00:00:00.000Z");
  now(): Date {
    return new Date(this.current);
  }
  advanceMinutes(minutes: number): void {
    this.current += minutes * 60_000;
  }
}

describe("getCatchUp / markTaskViewed", () => {
  let dir: string;
  let core: Core;
  let clock: TestClock;
  let transcript: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "harbormaster-catch-up-"));
    clock = new TestClock();
    transcript = join(dir, "session.jsonl");
    await mkdir(join(dir, "Code"));
    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({ automation: false, codeRoot: join(dir, "Code") }),
    );
    core = createCore({ stateDir: dir, clock });
  });
  afterEach(async () => {
    core.close();
    await rm(dir, { recursive: true, force: true });
  });

  const recapLine = (content: string): string =>
    `${JSON.stringify({
      parentUuid: "ce39ffa4-4618-4a2c-b82f-77dd95d304b9",
      isSidechain: false,
      type: "system",
      subtype: "away_summary",
      content,
      timestamp: clock.now().toISOString(),
      uuid: "bea8ea2b-5fd0-447f-9ff1-ab4df1d11ed2",
      isMeta: false,
      version: "2.1.340",
    })}\n`;
  const assistantLine = `${JSON.stringify({ message: { role: "assistant", content: [] }, type: "assistant" })}\n`;
  const marks = (): Promise<string[]> =>
    readdir(join(dir, "catch-up")).catch(() => []);

  async function claudeTask(): Promise<string> {
    const { id } = await core.commands.createTask({
      title: "Lock timeout",
      initialPrompt: "Fix it",
      harness: "claude-code",
      start: true,
    });
    await core.commands.claimSessionLaunch(id);
    const file = join(dir, "workspace-bindings.json");
    const state = JSON.parse(await readFile(file, "utf8"));
    state.bindings[0].sessionPath = transcript;
    await writeFile(file, JSON.stringify(state));
    core.close();
    core = createCore({ stateDir: dir, clock });
    return id;
  }

  it("answers after the configured time away, with the agent's latest recap", async () => {
    const id = await claudeTask();
    expect(await core.commands.getCatchUp(id)).toBeUndefined();

    await core.commands.markTaskViewed(id);
    const since = clock.now().toISOString();
    await writeFile(
      transcript,
      assistantLine +
        recapLine("First pass. Next, wait.") +
        assistantLine +
        recapLine(
          "Fixed the lock. Next, merge it. (turn off recaps in /config)",
        ),
    );
    clock.advanceMinutes(119);
    expect(await core.commands.getCatchUp(id)).toBeUndefined();
    clock.advanceMinutes(1);
    expect(await core.commands.getCatchUp(id)).toEqual({
      since,
      about: {
        source: "recap",
        text: "Fixed the lock.",
        next: "Merge it.",
        at: since,
        stale: false,
      },
    });

    await appendFile(transcript, assistantLine);
    expect((await core.commands.getCatchUp(id))?.about?.stale).toBe(true);

    await core.commands.updateSettings({ "catchUp.afterMinutes": 180 });
    expect(await core.commands.getCatchUp(id)).toBeUndefined();
    clock.advanceMinutes(60);
    expect(await core.commands.getCatchUp(id)).toMatchObject({ since });

    await core.commands.markTaskViewed(id);
    expect(await core.commands.getCatchUp(id)).toBeUndefined();
  });

  it("never touches the task record or the board", async () => {
    const id = await claudeTask();
    const before = await readFile(join(dir, "tasks.json"), "utf8");
    const board = vi.fn();
    core.events.on("board-changed", board);
    await core.commands.markTaskViewed(id);
    expect(await marks()).toHaveLength(1);
    expect(await readFile(join(dir, "tasks.json"), "utf8")).toBe(before);
    expect(board).not.toHaveBeenCalled();
  });

  it("forgets a deleted task and ignores an unknown one", async () => {
    const id = await claudeTask();
    await core.commands.markTaskViewed(id);
    await core.commands.deleteTask(id);
    expect(await marks()).toEqual([]);
    await core.commands.markTaskViewed(id);
    expect(await marks()).toEqual([]);
  });

  it("turning it off stops and forgets everything; changing the time keeps the marks", async () => {
    const id = await claudeTask();
    await core.commands.markTaskViewed(id);
    clock.advanceMinutes(500);
    await core.commands.updateSettings({ "catchUp.afterMinutes": 60 });
    expect(await core.commands.getCatchUp(id)).toBeDefined();

    await core.commands.updateSettings({ "catchUp.enabled": false });
    await vi.waitFor(async () => expect(await marks()).toEqual([]));
    await core.commands.markTaskViewed(id);
    expect(await marks()).toEqual([]);

    await core.commands.updateSettings({ "catchUp.enabled": true });
    expect(await core.commands.getCatchUp(id)).toBeUndefined();
  });
});
