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
// Per-pane info (docs/import.md R2, R3, F14): every pane that has an agent is
// an `ImportOrchestratorPane` of the record of ITS folder: live panes from
// `herdr api snapshot` (folder = the pane's `foreground_cwd`, the agent
// process's own directory; the saved `cwd` is the shell's and can differ,
// verified with a subshell), saved panes from `session.json` (stopped server:
// `agent_session`, or only `managed_agent_kind` without the integration).
// A pane key of `session.json` maps to its public id through the
// workspace's `public_pane_numbers` (`w1` + key 1 → `w1:p1`).
//
// The class is also the `ImportPaneControl`: `inspectPane` (`api snapshot` +
// `pane process-info`) and `closePane` (`pane close`), through herdr's own
// CLI only.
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
  ImportOrchestratorPane,
  ImportOrchestratorRecord,
  ImportOrchestratorSessionRef,
  ImportPaneAgentStatus,
  ImportPaneControl,
  ImportPaneState,
  ImportPaneTarget,
  ImportReadOptions,
  ImportSourceReader,
  ImportSourceReading,
} from "../contracts/import.js";
import { runOutcome, tryRun } from "../utilities/run.js";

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
    const numbers = isObject(workspace.public_pane_numbers)
      ? workspace.public_pane_numbers
      : {};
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
          panes: [],
        };
        byCwd.set(cwd, record);
        records.push(record);
      }
      return record;
    };
    for (const tab of Array.isArray(workspace.tabs) ? workspace.tabs : []) {
      if (!isObject(tab) || !isObject(tab.panes)) continue;
      for (const [key, pane] of Object.entries(tab.panes)) {
        const cwd = isObject(pane) ? str(pane.cwd) : undefined;
        if (!cwd || !isObject(pane)) continue;
        const record = recordFor(cwd);
        const ref = sessionRef(pane.agent_session);
        addRef(record.sessions, ref);
        const agent = ref?.agent ?? str(pane.managed_agent_kind);
        const number = numbers[key];
        if (agent) {
          // Without a public number or workspace id the id is a best guess
          // (`w?:p<key>`): closing it fails safe (pane_not_found), but the
          // pane still marks its session (herdr restores it on start, F15).
          const saved: ImportOrchestratorPane = {
            paneId: `${workspaceId ?? "w?"}:p${typeof number === "number" ? number : key}`,
            agent,
            ...(HARNESS_BY_HERDR_AGENT[agent]
              ? { harness: HARNESS_BY_HERDR_AGENT[agent] }
              : {}),
            ...(ref ? { session: ref } : {}),
            live: false,
          };
          record.panes = [...(record.panes ?? []), saved];
        }
      }
    }
    const identityCwd = str(workspace.identity_cwd);
    if (byCwd.size === 0 && identityCwd) recordFor(identityCwd);
  }
  return { records };
}

const PANE_STATUSES: readonly ImportPaneAgentStatus[] = [
  "idle",
  "working",
  "blocked",
  "done",
  "unknown",
];

/** herdr's `agent_status`; anything it may add later reads as `unknown` (never as ready). */
function paneStatus(value: unknown): ImportPaneAgentStatus {
  return PANE_STATUSES.find((status) => status === value) ?? "unknown";
}

/** The `--session <name>` prefix of a herdr call (none for the default session). */
const sessionArgs = (name: string): string[] =>
  name === "default" ? [] : ["--session", name];

/** The text of a herdr error: its JSON `error.message` (stdout), else the raw output. */
function herdrErrorText(stdout: string, stderr: string): string {
  for (const text of [stdout, stderr]) {
    try {
      const raw: unknown = JSON.parse(text);
      if (isObject(raw) && isObject(raw.error)) {
        const message = str(raw.error.message) ?? str(raw.error.code);
        if (message) return message;
      }
    } catch {}
  }
  return stderr.trim() || stdout.trim() || "no output";
}

/** The `pane_not_found` error code in a herdr answer (it prints its JSON error on stderr). */
function isPaneNotFound(...texts: string[]): boolean {
  return texts.some((text) => {
    try {
      const raw: unknown = JSON.parse(text);
      return (
        isObject(raw) &&
        isObject(raw.error) &&
        raw.error.code === "pane_not_found"
      );
    } catch {
      return false;
    }
  });
}

export class ImportHerdrAccess
  implements ImportSourceReader, ImportPaneControl
{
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
      const serverRunning = running?.has(session.name);
      if (serverRunning) await this.markLive(session.name, parsed.records);
      if (serverRunning !== undefined) {
        for (const record of parsed.records) {
          record.serverRunning = serverRunning;
        }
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

  /** Names of the herdr sessions whose server runs (`session list --json`); `undefined` when herdr cannot answer. */
  private async runningSessions(): Promise<Set<string> | undefined> {
    const out = await this.herdr(["session", "list", "--json"]);
    if (out === undefined) return undefined;
    const names = new Set<string>();
    try {
      const raw: unknown = JSON.parse(out);
      const list =
        isObject(raw) && Array.isArray(raw.sessions) ? raw.sessions : [];
      for (const entry of list) {
        const name = isObject(entry) ? str(entry.name) : undefined;
        if (name && isObject(entry) && entry.running === true) names.add(name);
      }
    } catch {
      return undefined;
    }
    return names;
  }

  /** `herdr api snapshot` of one session: its panes, or `undefined` when the server cannot answer. */
  private async snapshotPanes(
    sessionName: string,
  ): Promise<Json[] | undefined> {
    const out = await this.herdr([
      ...sessionArgs(sessionName),
      "api",
      "snapshot",
    ]);
    if (out === undefined) return undefined;
    try {
      const raw: unknown = JSON.parse(out);
      const snapshot =
        isObject(raw) && isObject(raw.result) ? raw.result.snapshot : undefined;
      if (isObject(snapshot) && Array.isArray(snapshot.panes)) {
        return snapshot.panes.filter(isObject);
      }
    } catch {}
    return undefined;
  }

  /**
   * Replaces the saved panes of a running server with its live ones
   * (`herdr api snapshot`): each pane with an agent joins the record of its
   * own folder (`foreground_cwd`, else `cwd`; created when no saved pane
   * lives there) and its session ref stays with that pane. A record is
   * `running` while one of its live panes has an agent, even a finished one
   * (`agent_status: "done"`); the engine decides what that marks (R2). When
   * the snapshot cannot be read the saved panes stay (not live).
   */
  private async markLive(
    sessionName: string,
    records: ImportOrchestratorRecord[],
  ): Promise<void> {
    const panes = await this.snapshotPanes(sessionName);
    if (!panes) return;
    for (const record of records) record.panes = [];
    const perWorkspace = new Map<string | undefined, number>();
    for (const pane of panes) {
      const id = str(pane.workspace_id);
      perWorkspace.set(id, (perWorkspace.get(id) ?? 0) + 1);
    }
    for (const pane of panes) {
      const agent = str(pane.agent);
      const paneId = str(pane.pane_id);
      const workspaceId = str(pane.workspace_id);
      const cwd = str(pane.foreground_cwd) ?? str(pane.cwd);
      if (!agent || !paneId || !cwd) continue;
      let record = records.find(
        (candidate) =>
          candidate.cwd === cwd && candidate.workspaceId === workspaceId,
      );
      if (!record) {
        const sibling = records.find(
          (candidate) => candidate.workspaceId === workspaceId,
        );
        record = {
          source: "herdr",
          orchestratorSession: sessionName,
          ...(workspaceId ? { workspaceId } : {}),
          ...(sibling?.workspaceName
            ? { workspaceName: sibling.workspaceName }
            : {}),
          cwd,
          sessions: [],
          running: false,
          panes: [],
        };
        records.push(record);
      }
      record.running = true;
      const ref = sessionRef(pane.agent_session);
      addRef(record.sessions, ref);
      const harness = HARNESS_BY_HERDR_AGENT[agent];
      record.panes = [
        ...(record.panes ?? []),
        {
          paneId,
          agent,
          ...(harness ? { harness } : {}),
          ...(ref ? { session: ref } : {}),
          live: true,
          agentStatus: paneStatus(pane.agent_status),
          lastInWorkspace: perWorkspace.get(workspaceId) === 1,
        },
      ];
    }
  }

  async inspectPane(
    target: ImportPaneTarget,
  ): Promise<ImportPaneState | undefined> {
    const prefix = sessionArgs(target.orchestratorSession);
    const panes = await this.snapshotPanes(target.orchestratorSession);
    const pane = panes?.find(
      (candidate) => candidate.pane_id === target.paneId,
    );
    if (!panes || !pane) return undefined;
    const info = await runOutcome(
      this.binary,
      [...prefix, "pane", "process-info", "--pane", target.paneId],
      {
        timeoutMs: this.timeoutMs,
        unsetEnv: this.unsetEnv,
        env: this.spawnEnv,
      },
    );
    if (!info.ok) {
      if (isPaneNotFound(info.stdout, info.stderr)) return undefined;
      // The pane exists but its processes are unknown: never read that as "none".
      throw new Error(
        `herdr pane process-info ${target.paneId} failed: ${
          info.notFound
            ? "herdr not found"
            : info.timedOut
              ? "timed out"
              : herdrErrorText(info.stdout, info.stderr)
        }`,
      );
    }
    const pids = processIds(info.stdout);
    if (!pids) {
      throw new Error(
        `herdr pane process-info ${target.paneId}: unreadable answer`,
      );
    }
    const ref = sessionRef(pane.agent_session);
    const agent = str(pane.agent);
    const inWorkspace = panes.filter(
      (candidate) => candidate.workspace_id === pane.workspace_id,
    );
    return {
      ...(agent ? { agent } : {}),
      ...(agent ? { agentStatus: paneStatus(pane.agent_status) } : {}),
      ...(ref ? { session: ref } : {}),
      pids,
      lastInWorkspace: inWorkspace.length === 1,
    };
  }

  async closePane(target: ImportPaneTarget): Promise<void> {
    const result = await runOutcome(
      this.binary,
      [
        ...sessionArgs(target.orchestratorSession),
        "pane",
        "close",
        target.paneId,
      ],
      {
        timeoutMs: this.timeoutMs,
        unsetEnv: this.unsetEnv,
        env: this.spawnEnv,
      },
    );
    if (result.ok) return;
    throw new Error(
      `herdr pane close ${target.paneId} failed: ${
        result.notFound
          ? "herdr not found"
          : result.timedOut
            ? "timed out"
            : herdrErrorText(result.stdout, result.stderr)
      }`,
    );
  }
}

/** Pids of `herdr pane process-info`: the foreground process group and every foreground process (the agent is the foreground group; the shell is not included); `undefined` when unreadable. */
function processIds(text: string): number[] | undefined {
  try {
    const raw: unknown = JSON.parse(text);
    const info =
      isObject(raw) && isObject(raw.result)
        ? raw.result.process_info
        : undefined;
    if (!isObject(info)) return undefined;
    const pids = new Set<number>();
    const add = (value: unknown): void => {
      if (typeof value === "number" && Number.isInteger(value) && value > 0) {
        pids.add(value);
      }
    };
    add(info.foreground_process_group_id);
    for (const entry of Array.isArray(info.foreground_processes)
      ? info.foreground_processes
      : []) {
      if (isObject(entry)) add(entry.pid);
    }
    return [...pids];
  } catch {
    return undefined;
  }
}
