// The agents' own session titles (docs/task-titles.md), read from the
// recorded sessions of each pinned CLI (tests/fixtures/import/<agent>/), and
// the incremental scan that keeps a per-turn read O(new lines).

import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppendedLinesScanner } from "../src/access/session-title-access.js";
import { ClaudeCodeHarnessAdapter } from "../src/harness/claude-code-adapter.js";
import { CodexHarnessAdapter } from "../src/harness/codex-adapter.js";
import { CursorHarnessAdapter } from "../src/harness/cursor-adapter.js";
import { PiHarnessAdapter } from "../src/harness/pi-adapter.js";

const FIXTURES = join(import.meta.dirname, "fixtures", "import");
const CLAUDE_TRANSCRIPT = join(
  FIXTURES,
  "claude-code/2.1.326/projects/-__ROOT__-wt/9762527c-413a-4c0d-8e00-97db45b040ec.jsonl",
);
const PI_SESSION = join(
  FIXTURES,
  "pi/1.5.2/sessions/--__ROOT__-wt--/2026-11-24T16-46-55-863Z_01a20e74-0b77-712f-b27b-bd0ac02dd2dd.jsonl",
);

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "harbormaster-titles-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("readSessionTitle on recorded sessions", () => {
  it("Claude Code: the AI title, then the /rename title (a person's) once it is written", async () => {
    const lines = (await readFile(CLAUDE_TRANSCRIPT, "utf8")).split("\n");
    const renameAt = lines.findIndex((line) => line.includes('"custom-title"'));
    const transcript = join(dir, "session.jsonl");
    await writeFile(transcript, `${lines.slice(0, renameAt).join("\n")}\n`);
    const claude = new ClaudeCodeHarnessAdapter();
    const query = { cwd: "/wt", sessionPath: transcript };

    expect(await claude.readSessionTitle(query)).toEqual({
      title: "ONE",
      byUser: false,
    });
    await appendFile(transcript, lines.slice(renameAt).join("\n"));
    expect(await claude.readSessionTitle(query)).toEqual({
      title: "reply-with-number-words",
      byUser: true,
    });
    expect(await claude.readSessionTitle({ cwd: "/wt" })).toBeUndefined();
  });

  it("Pi: the session's name, never told to be a person's", async () => {
    expect(
      await new PiHarnessAdapter().readSessionTitle({
        cwd: "/wt",
        sessionPath: PI_SESSION,
      }),
    ).toEqual({ title: "Import fixture session", byUser: false });
  });

  it("Codex: the thread's last name in session_index.jsonl", async () => {
    const codex = new CodexHarnessAdapter({
      homeDir: join(FIXTURES, "codex/0.170.0"),
    });
    expect(
      await codex.readSessionTitle({
        cwd: "/wt",
        sessionId: "01a20e76-9127-7400-ba77-672ae2f7b5a7",
      }),
    ).toEqual({ title: "Import fixture thread", byUser: false });
    expect(
      await codex.readSessionTitle({ cwd: "/wt", sessionId: "unknown" }),
    ).toBeUndefined();
  });

  it("Cursor: the chat's meta.json title, found by chat id", async () => {
    const cursor = new CursorHarnessAdapter({
      configDir: join(FIXTURES, "cursor/2026.11.22"),
    });
    expect(
      await cursor.readSessionTitle({
        cwd: "/wt",
        sessionId: "d7b41402-dffc-44a9-a90b-b13a5782afca",
      }),
    ).toEqual({ title: "Word One", byUser: false });
    expect(
      await cursor.readSessionTitle({ cwd: "/wt", sessionId: "missing" }),
    ).toBeUndefined();
  });
});

describe("AppendedLinesScanner", () => {
  function counting() {
    const folded: string[] = [];
    const scanner = new AppendedLinesScanner<{ last: string | undefined }>(
      () => ({ last: undefined }),
      (line) => line.includes("title"),
      (state, line) => {
        folded.push(line);
        state.last = line;
      },
    );
    return { scanner, folded };
  }

  it("folds only the lines added since the last scan", async () => {
    const path = join(dir, "log.jsonl");
    await writeFile(path, "title 1\nother\ntitle 2\n");
    const { scanner, folded } = counting();
    expect((await scanner.scan(path))?.last).toBe("title 2");
    await appendFile(path, "title 3\n");
    expect((await scanner.scan(path))?.last).toBe("title 3");
    expect(folded).toEqual(["title 1", "title 2", "title 3"]);
  });

  it("waits for a line's newline, and rescans a file that shrank", async () => {
    const path = join(dir, "log.jsonl");
    await writeFile(path, "title 1\ntitle 2 (half");
    const { scanner, folded } = counting();
    expect((await scanner.scan(path))?.last).toBe("title 1");
    await appendFile(path, " written)\n");
    expect((await scanner.scan(path))?.last).toBe("title 2 (half written)");
    await writeFile(path, "title new\n");
    expect((await scanner.scan(path))?.last).toBe("title new");
    expect(folded).toEqual(["title 1", "title 2 (half written)", "title new"]);
  });

  it("reads a line longer than one chunk whole", async () => {
    const path = join(dir, "log.jsonl");
    const long = `title ${"x".repeat(3 * 1024 * 1024)} end`;
    await writeFile(path, `${long}\ntitle after\n`);
    const { scanner, folded } = counting();
    expect((await scanner.scan(path))?.last).toBe("title after");
    expect(folded[0]).toBe(long);
  });

  it("resolves undefined for a missing file", async () => {
    expect(
      await counting().scanner.scan(join(dir, "missing.jsonl")),
    ).toBeUndefined();
  });
});
