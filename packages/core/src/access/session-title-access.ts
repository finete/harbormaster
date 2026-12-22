// Resource Access: the agents' own session titles (docs/task-titles.md),
// read where each agent writes them (formats in docs/import.md F1-F5):
// Claude Code's transcript (`custom-title` from `/rename`, a person's, wins
// over `ai-title`), Pi's session file (the last `session_info` name),
// Codex's `session_index.jsonl` (the last `thread_name` per id) and Cursor's
// chat `meta.json` (`title`). Pi writes the same `session_info` for `/name`,
// `--name` and an extension's `pi.setSessionName()`, and Codex and Cursor
// write a rename where they write their own names, so none of theirs count
// as a person's. Read at every turn end, so the append-only files are
// scanned incrementally: each read parses only the lines added since the
// previous one.

import { open, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { SessionRecap, SessionTitle } from "../contracts/harness.js";
import { listDir, statOrUndefined } from "./import-reader-common.js";

const CHUNK_BYTES = 1024 * 1024;
const NEWLINE = 0x0a;

/**
 * Folds the complete lines of append-only files into a per-file state,
 * resuming where the previous scan of that file stopped. A line still
 * being written (no newline yet) waits for the next scan; a file that
 * shrank was replaced and is scanned again from the start. `wants` is a
 * cheap byte check: only matching lines are decoded and handed to `fold`.
 */
export class AppendedLinesScanner<S> {
  private readonly scans = new Map<string, { offset: number; state: S }>();

  constructor(
    private readonly initial: () => S,
    private readonly wants: (line: Buffer) => boolean,
    private readonly fold: (state: S, line: string) => void,
  ) {}

  async scan(path: string): Promise<S | undefined> {
    const info = await statOrUndefined(path);
    if (!info || info.isDirectory) return undefined;
    let scan = this.scans.get(path);
    if (!scan || info.size < scan.offset) {
      scan = { offset: 0, state: this.initial() };
    }
    if (info.size > scan.offset) {
      scan.offset = await this.foldFrom(
        path,
        scan.offset,
        info.size,
        scan.state,
      );
    }
    this.scans.set(path, scan);
    return scan.state;
  }

  /** Folds the complete lines in `[start, end)`; returns the offset after the last one. */
  private async foldFrom(
    path: string,
    start: number,
    end: number,
    state: S,
  ): Promise<number> {
    const handle = await open(path, "r");
    try {
      let consumed = start;
      let pending: Buffer[] = [];
      let position = start;
      while (position < end) {
        const chunk = Buffer.alloc(Math.min(CHUNK_BYTES, end - position));
        const { bytesRead } = await handle.read(
          chunk,
          0,
          chunk.length,
          position,
        );
        if (bytesRead === 0) break;
        position += bytesRead;
        let from = 0;
        for (
          let at = chunk.indexOf(NEWLINE, 0);
          at !== -1 && at < bytesRead;
          at = chunk.indexOf(NEWLINE, from)
        ) {
          const piece = chunk.subarray(from, at);
          const line = pending.length
            ? Buffer.concat([...pending, piece])
            : piece;
          pending = [];
          if (line.length > 0 && this.wants(line)) {
            this.fold(state, line.toString("utf8"));
          }
          consumed += line.length + 1;
          from = at + 1;
        }
        if (from < bytesRead) pending.push(chunk.subarray(from, bytesRead));
      }
      return consumed;
    } finally {
      await handle.close();
    }
  }
}

function parseLine(line: string): Record<string, unknown> | undefined {
  try {
    const entry = JSON.parse(line);
    return entry && typeof entry === "object" ? entry : undefined;
  } catch {
    return undefined;
  }
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function titled(
  title: string | undefined,
  byUser: boolean,
): SessionTitle | undefined {
  return title ? { title, byUser } : undefined;
}

const AI_TITLE = Buffer.from('"ai-title"');
const CUSTOM_TITLE = Buffer.from('"custom-title"');
const AWAY_SUMMARY = Buffer.from('"away_summary"');
const ASSISTANT = '"type":"assistant"';
const ASSISTANT_BYTES = Buffer.from(ASSISTANT);
const RECAP_HINT = /\s*\(turn off recaps in \/config\)\s*$/;

/** Claude Code: the transcript's `/rename` title (a person's), else its latest AI title; and its latest recap. */
export class ClaudeSessionTitleAccess {
  private readonly scanner = new AppendedLinesScanner<{
    custom: string | undefined;
    ai: string | undefined;
    recap: SessionRecap | undefined;
  }>(
    () => ({ custom: undefined, ai: undefined, recap: undefined }),
    (line) =>
      line.includes(AI_TITLE) ||
      line.includes(CUSTOM_TITLE) ||
      line.includes(AWAY_SUMMARY) ||
      line.includes(ASSISTANT_BYTES),
    (state, line) => {
      if (line.includes(ASSISTANT)) {
        if (state.recap) state.recap = { ...state.recap, stale: true };
        return;
      }
      const entry = parseLine(line);
      if (entry?.type === "system" && entry.subtype === "away_summary") {
        const text = nonEmpty(
          typeof entry.content === "string"
            ? entry.content.replace(RECAP_HINT, "")
            : undefined,
        );
        const at = nonEmpty(entry.timestamp);
        if (text && at) state.recap = { text, at, stale: false };
        return;
      }
      if (entry?.type === "custom-title") {
        state.custom = nonEmpty(entry.customTitle) ?? state.custom;
      } else if (entry?.type === "ai-title") {
        state.ai = nonEmpty(entry.aiTitle) ?? state.ai;
      }
    },
  );

  async read(transcriptPath: string): Promise<SessionTitle | undefined> {
    const state = await this.scanner
      .scan(transcriptPath)
      .catch(() => undefined);
    return titled(state?.custom, true) ?? titled(state?.ai, false);
  }

  async readRecap(transcriptPath: string): Promise<SessionRecap | undefined> {
    const state = await this.scanner
      .scan(transcriptPath)
      .catch(() => undefined);
    return state?.recap;
  }
}

const SESSION_INFO = Buffer.from('"type":"session_info"');

/** Pi: the session file's last `session_info` name (`/name`, `--name` or an extension's `pi.setSessionName()`, not told apart). */
export class PiSessionTitleAccess {
  private readonly scanner = new AppendedLinesScanner<{
    name: string | undefined;
  }>(
    () => ({ name: undefined }),
    (line) => line.includes(SESSION_INFO),
    (state, line) => {
      const entry = parseLine(line);
      if (entry?.type === "session_info" && typeof entry.name === "string") {
        state.name = nonEmpty(entry.name);
      }
    },
  );

  async read(sessionPath: string): Promise<SessionTitle | undefined> {
    const state = await this.scanner.scan(sessionPath).catch(() => undefined);
    return titled(state?.name, false);
  }
}

const THREAD_NAME = Buffer.from('"thread_name"');

/** Codex: the thread's name in `<codexHome>/session_index.jsonl` (the last line per id wins). */
export class CodexSessionTitleAccess {
  private readonly scanner = new AppendedLinesScanner<Map<string, string>>(
    () => new Map(),
    (line) => line.includes(THREAD_NAME),
    (names, line) => {
      const entry = parseLine(line);
      const name = nonEmpty(entry?.thread_name);
      if (typeof entry?.id === "string" && name) names.set(entry.id, name);
    },
  );

  constructor(private readonly codexHome: () => string) {}

  async read(sessionId: string): Promise<SessionTitle | undefined> {
    const names = await this.scanner
      .scan(join(this.codexHome(), "session_index.jsonl"))
      .catch(() => undefined);
    return titled(names?.get(sessionId), false);
  }
}

/** Cursor: the `title` in `<configDir>/chats/<md5(cwd)>/<chatId>/meta.json`. */
export class CursorSessionTitleAccess {
  /** Chat id → its `meta.json`, once found. */
  private readonly found = new Map<string, string>();

  constructor(private readonly configDir: () => string) {}

  async read(chatId: string): Promise<SessionTitle | undefined> {
    const path = await this.metaPath(chatId);
    if (!path) return undefined;
    try {
      const meta = JSON.parse(await readFile(path, "utf8"));
      return titled(nonEmpty(meta?.title), false);
    } catch {
      return undefined;
    }
  }

  /** Found by chat id under any folder hash: the hash is of the cwd as Cursor resolved it. */
  private async metaPath(chatId: string): Promise<string | undefined> {
    const known = this.found.get(chatId);
    if (known && (await statOrUndefined(known))) return known;
    const root = join(this.configDir(), "chats");
    for (const hash of await listDir(root)) {
      if (!hash.isDirectory) continue;
      const path = join(root, hash.name, chatId, "meta.json");
      if (await statOrUndefined(path)) {
        this.found.set(chatId, path);
        return path;
      }
    }
    return undefined;
  }
}
