// Resource Access: the herdr reader of "import existing work" (docs/import.md
// I2, F7). Each herdr session (`default` plus named ones) keeps its state in
//
//   default  → <config>/herdr/session.json
//   named    → <config>/herdr/sessions/<name>/session.json
//
// where <config> is `$XDG_CONFIG_HOME`, else `<home>/.config`. Every
// workspace pane becomes part of one `ImportOrchestratorRecord` per folder,
// with the workspace's `custom_name` and the agent sessions herdr recorded
// (`agent_session`, written by herdr's agent integration).
//
// Only the snapshot format herdr 0.9 writes (version 3) is read; any other
// version is an `error` on the reading, never a throw. Live state comes from
// `herdr session list --json` and `herdr api snapshot` (short timeout); a
// missing binary or a stopped server means "nothing live", and the files are
// still read.

import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type {
  ImportOrchestratorRecord,
  ImportOrchestratorSessionRef,
  ImportReadOptions,
  ImportSourceReader,
  ImportSourceReading,
} from "../contracts/import.js";
import { tryRun } from "../utilities/run.js";

/** The snapshot version herdr 0.9.x writes, the only one read. */
export const HERDR_SNAPSHOT_VERSION = 3;

/** Wall-clock limit for each `herdr` spawn. */
export const HERDR_IMPORT_TIMEOUT_MS = 4_000;

/** herdr's agent name → our harness id. Other agents (omp, gemini, …) have no adapter. */
const HARNESS_BY_HERDR_AGENT: Readonly<Record<string, string>> = {
  claude: "claude-code",
  codex: "codex",
  pi: "pi",
  cursor: "cursor",
};

export interface HerdrImportAccessOptions {
  /** Home folder (config defaults to `<home>/.config/herdr`); when given it wins over `XDG_CONFIG_HOME`. Default: the OS home. */
  home?: string;
  /** The herdr config dir itself (the one holding `session.json`). Overrides everything else. */
  configDir?: string;
  /** Environment to read `XDG_CONFIG_HOME` from. Default: `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** The `herdr` binary. Default: `herdr` from PATH. */
  herdrBinary?: string;
  /** Per-spawn time limit. Default {@link HERDR_IMPORT_TIMEOUT_MS}. */
  timeoutMs?: number;
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

/** herdr's `agent_session` (`{agent, kind: "id" | "path", value}`) as a session ref. */
function sessionRef(raw: unknown): ImportOrchestratorSessionRef | undefined {
  if (!isObject(raw)) return undefined;
  const agent = str(raw.agent);
  const value = str(raw.value);
  if (!agent || !value) return undefined;
  const harness = HARNESS_BY_HERDR_AGENT[agent];
  const base = { agent, ...(harness ? { harness } : {}) };
  if (raw.kind === "path") return { ...base, sessionPath: value };
  if (raw.kind === "id") return { ...base, sessionId: value };
  return undefined;
}

function addRef(
  refs: ImportOrchestratorSessionRef[],
  ref: ImportOrchestratorSessionRef | undefined,
): void {
  if (
    ref &&
    !refs.some(
      (existing) =>
        existing.agent === ref.agent &&
        existing.sessionId === ref.sessionId &&
        existing.sessionPath === ref.sessionPath,
    )
  ) {
    refs.push(ref);
  }
}

/** The records of one herdr session file; `error` for anything but a version-3 snapshot. */
function parseSnapshot(
  text: string,
  sessionName: string,
): { records: ImportOrchestratorRecord[] } | { error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return {
      error: `not valid JSON (${error instanceof Error ? error.message : String(error)})`,
    };
  }
  if (!isObject(raw)) return { error: "not a JSON object" };
  if (raw.version !== HERDR_SNAPSHOT_VERSION) {
    return {
      error: `snapshot version ${String(raw.version ?? "none")} is not supported (herdr 0.9 writes ${HERDR_SNAPSHOT_VERSION})`,
    };
  }
  const records: ImportOrchestratorRecord[] = [];
  for (const workspace of Array.isArray(raw.workspaces) ? raw.workspaces : []) {
    if (!isObject(workspace)) continue;
    const workspaceId = str(workspace.id);
    const workspaceName = str(workspace.custom_name);
    const byCwd = new Map<string, ImportOrchestratorRecord>();
    const recordFor = (cwd: string): ImportOrchestratorRecord => {
      let record = byCwd.get(cwd);
      if (!record) {
        record = {
          source: "herdr",
          orchestratorSession: sessionName,
          ...(workspaceId ? { workspaceId } : {}),
          ...(workspaceName ? { workspaceName } : {}),
          cwd,
          sessions: [],
          running: false,
        };
        byCwd.set(cwd, record);
        records.push(record);
      }
      return record;
    };
    for (const tab of Array.isArray(workspace.tabs) ? workspace.tabs : []) {
      if (!isObject(tab) || !isObject(tab.panes)) continue;
      for (const pane of Object.values(tab.panes)) {
        const cwd = isObject(pane) ? str(pane.cwd) : undefined;
        if (!cwd || !isObject(pane)) continue;
        addRef(recordFor(cwd).sessions, sessionRef(pane.agent_session));
      }
    }
    const identityCwd = str(workspace.identity_cwd);
    if (byCwd.size === 0 && identityCwd) recordFor(identityCwd);
  }
  return { records };
}

export class ImportHerdrAccess implements ImportSourceReader {
  readonly id = "herdr" as const;
  readonly label = "herdr";

  private readonly configDir: string;
  private readonly binary: string;
  private readonly timeoutMs: number;
  private readonly spawnEnv: Record<string, string>;
  private readonly unsetEnv: string[];

  constructor(options: HerdrImportAccessOptions = {}) {
    const env = options.env ?? process.env;
    // An explicit `home` (tests, e2e's fake home) wins over the user's own
    // XDG_CONFIG_HOME, so it can never reach the real herdr state.
    const xdg = options.home ? undefined : str(env.XDG_CONFIG_HOME);
    const configRoot = xdg ?? join(options.home ?? homedir(), ".config");
    this.configDir = options.configDir ?? join(configRoot, "herdr");
    this.binary = options.herdrBinary ?? "herdr";
    this.timeoutMs = options.timeoutMs ?? HERDR_IMPORT_TIMEOUT_MS;
    // The spawned herdr must look at the config dir this reader reads, never
    // at a server inherited through HERDR_* variables (a pane of another herdr).
    this.spawnEnv =
      basename(this.configDir) === "herdr"
        ? { XDG_CONFIG_HOME: dirname(this.configDir) }
        : {};
    this.unsetEnv = Object.keys(env).filter((name) =>
      name.startsWith("HERDR_"),
    );
  }

  async read(_options: ImportReadOptions): Promise<ImportSourceReading> {
    const running = await this.runningSessions();
    const named = await readdir(join(this.configDir, "sessions"), {
      withFileTypes: true,
    }).catch(() => []);
    const sessions = [
      { name: "default", dir: this.configDir },
      ...named
        .filter((entry) => entry.isDirectory())
        .map((entry) => ({
          name: entry.name,
          dir: join(this.configDir, "sessions", entry.name),
        })),
    ];
    const orchestrations: ImportOrchestratorRecord[] = [];
    const errors: string[] = [];
    for (const session of sessions) {
      const text = await readFile(
        join(session.dir, "session.json"),
        "utf8",
      ).catch(() => undefined);
      if (text === undefined) continue;
      const parsed = parseSnapshot(text, session.name);
      if ("error" in parsed) {
        errors.push(`herdr session "${session.name}": ${parsed.error}`);
        continue;
      }
      if (running.has(session.name)) {
        await this.markLive(session.name, parsed.records);
      }
      orchestrations.push(...parsed.records);
    }
    return {
      sessions: [],
      orchestrations,
      ...(errors.length > 0 ? { error: errors.join("; ") } : {}),
    };
  }

  private herdr(args: string[]): Promise<string | undefined> {
    return tryRun(this.binary, args, undefined, {
      timeoutMs: this.timeoutMs,
      unsetEnv: this.unsetEnv,
      env: this.spawnEnv,
    });
  }

  /** Names of the herdr sessions whose server runs (`session list --json`); empty when herdr cannot answer. */
  private async runningSessions(): Promise<Set<string>> {
    const out = await this.herdr(["session", "list", "--json"]);
    const names = new Set<string>();
    try {
      const raw: unknown = out === undefined ? undefined : JSON.parse(out);
      const list =
        isObject(raw) && Array.isArray(raw.sessions) ? raw.sessions : [];
      for (const entry of list) {
        const name = isObject(entry) ? str(entry.name) : undefined;
        if (name && isObject(entry) && entry.running === true) names.add(name);
      }
    } catch {}
    return names;
  }

  /**
   * Marks a record running when a live pane in the same workspace and folder
   * has an agent (`herdr api snapshot`): its process holds the session, even
   * after a finished turn (`agent_status: "done"`), so this is conservative.
   */
  private async markLive(
    sessionName: string,
    records: ImportOrchestratorRecord[],
  ): Promise<void> {
    const args =
      sessionName === "default"
        ? ["api", "snapshot"]
        : ["--session", sessionName, "api", "snapshot"];
    const out = await this.herdr(args);
    let panes: unknown[] = [];
    try {
      const raw: unknown = out === undefined ? undefined : JSON.parse(out);
      const snapshot =
        isObject(raw) && isObject(raw.result) ? raw.result.snapshot : undefined;
      if (isObject(snapshot) && Array.isArray(snapshot.panes)) {
        panes = snapshot.panes;
      }
    } catch {}
    for (const pane of panes) {
      if (!isObject(pane) || !str(pane.agent)) continue;
      const record = records.find(
        (candidate) =>
          candidate.cwd === str(pane.cwd) &&
          candidate.workspaceId === str(pane.workspace_id),
      );
      if (!record) continue;
      record.running = true;
      addRef(record.sessions, sessionRef(pane.agent_session));
    }
  }
}
