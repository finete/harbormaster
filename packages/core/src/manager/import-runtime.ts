// Manager (sequence only): the import workflow (docs/import.md "Manager").
// Reads every source concurrently, gathers the folder / PR / board facts the
// pure engine needs, and for `importItems` re-lists (state may have moved),
// validates each selection, and creates the tasks through the CoreManager's
// own task-creation path (`createTask` for the task record, the workspace
// provisioning shared with it for the binding). No storage or process is
// touched here directly: every verb goes through an access interface.

import type {
  PullRequestAccess,
  PullRequestStatus,
} from "../contracts/github.js";
import {
  IMPORT_MOVE_WAIT_MS,
  IMPORT_WINDOW_DAYS,
  type ImportCandidate,
  type ImportCandidateGroup,
  type ImportCandidateListing,
  type ImportCandidateSession,
  type ImportItemSelection,
  type ImportItemsInput,
  type ImportItemsResult,
  type ImportPaneControl,
  type ImportProcessAccess,
  type ImportPullRequestInfo,
  type ImportSkipReason,
  type ImportSourceId,
  type ImportSourceReader,
  type ImportSourceReading,
  type ListImportCandidatesInput,
  type ResumableSessionListing,
  type ResumeSessionInput,
  type ResumeSessionResult,
  type RunningAgentProcess,
  type UndoImportResult,
} from "../contracts/import.js";
import type { CoreLogger } from "../contracts/logger.js";
import type { Task } from "../contracts/model.js";
import type {
  Clock,
  FolderAccess,
  IdGenerator,
  TaskStateAccess,
  WorkspaceBindingAccess,
} from "../contracts/services.js";
import type {
  GitFolderInspection,
  GitRepositoryAccess,
  GitWorktreeAccess,
  RepositoryInfo,
} from "../contracts/workspace.js";
import {
  buildImportCandidates,
  buildResumeRows,
  countLeftOut,
  DEFAULT_BRANCHES,
  type ImportBoardFacts,
  type ImportFolderFacts,
  importCandidateId,
  importFolderIdOf,
  isTinySession,
  summarizeImport,
} from "../engines/import.js";
import { repositoryLabel } from "../engines/repository-label.js";
import { forEachConcurrently } from "../utilities/concurrency.js";

/** Everything `createImportedTask` needs for one validated selection. */
export interface ImportedTaskSpec {
  candidate: ImportCandidate;
  session: ImportCandidateSession;
  title: string;
  /** Bind a fork of the session instead of the session (decision I3). */
  fork: boolean;
  batchId: string;
  at: string;
  sources: ImportSourceId[];
}

export interface ImportInboxItemFields {
  title: string;
  body?: string;
  batchId: string;
  taskIds: string[];
}

export interface ImportRuntimeDeps {
  /** The agent store readers plus any orchestrator reader (herdr) the host plugs in. */
  readers: readonly ImportSourceReader[];
  processes?: ImportProcessAccess;
  /** Move here (docs/import.md R3): inspect and close one herdr pane. Without it no offer is made. */
  paneControl?: ImportPaneControl;
  /** Wait between Move here polls (injected in tests). */
  sleep?(ms: number): Promise<void>;
  /** How long Move here waits for the agent to let go (default `IMPORT_MOVE_WAIT_MS`). */
  moveWaitMs?: number;
  tasks: TaskStateAccess;
  bindings: WorkspaceBindingAccess;
  repositories: GitRepositoryAccess;
  worktrees: GitWorktreeAccess;
  folders?: FolderAccess;
  pullRequests: PullRequestAccess;
  clock: Clock;
  ids: IdGenerator;
  logger: CoreLogger;
  /** `HarnessCapabilities.fork` per harness id (decision I3): read per listing, custom agents included. */
  forkCapability(): Promise<(harness: string) => boolean>;
  /** Known repositories (code root + registered folders), for labels. */
  knownRepositories(): Promise<RepositoryInfo[]>;
  /** Create the task and its binding; the CoreManager's internal path. */
  createTask(spec: ImportedTaskSpec): Promise<Task>;
  /** Persist the summary inbox item (decision I10); returns its id. */
  addSummary(fields: ImportInboxItemFields): Promise<string>;
  /** Remove an untouched imported task (never its folder, branch or session). */
  removeTask(taskId: string): Promise<void>;
  /** Resolve the summary item(s) of a batch after its undo. */
  resolveSummary(batchId: string): Promise<void>;
  /** The user's home folder (never a project). */
  homeDir?: string;
  /** Harbormaster's own worktrees root (leftovers are hidden). */
  worktreesRoot?: string;
}

/** Git facts are reused briefly: "Check again" re-lists often. */
const FACTS_TTL_MS = 15_000;
const DAY_MS = 86_400_000;
const OLDER_DAYS = 365;
/** `host.tld/owner/repo`: the identities `gh` can look up. */
const GITHUB_STYLE_ID = /^[^/\s]+\.[^/\s]+\/[^/\s]+\/[^/\s]+$/;

function toPullRequestInfo(status: PullRequestStatus): ImportPullRequestInfo {
  return {
    number: status.number,
    url: status.url,
    ...(status.title ? { title: status.title } : {}),
    state:
      status.state === "MERGED"
        ? "merged"
        : status.state === "CLOSED"
          ? "closed"
          : status.isDraft
            ? "draft"
            : "open",
  };
}

/**
 * A row listed before its folder's git facts were known (a tiny item) has a
 * per-session id; with the facts a linked worktree is ONE item under the
 * folder's id (docs/import.md R1), so fall back to that.
 */
function findCandidate(
  candidates: ReadonlyMap<string, ImportCandidate>,
  id: string,
): ImportCandidate | undefined {
  const found = candidates.get(id);
  if (found) return found;
  const folderId = importFolderIdOf(id);
  const worktree = folderId === id ? undefined : candidates.get(folderId);
  return worktree?.kind === "worktree" ? worktree : undefined;
}

export class ImportRuntime {
  private readonly facts = new Map<
    string,
    { at: number; facts: ImportFolderFacts; inspection?: GitFolderInspection }
  >();

  constructor(private readonly deps: ImportRuntimeDeps) {}

  async list(
    input: ListImportCandidatesInput = {},
    /** Candidate ids whose folder gets git facts even when tiny (an import of a row ticked under Show hidden). */
    inspect: ReadonlySet<string> | "all" = new Set(),
  ): Promise<ImportCandidateListing> {
    const { deps } = this;
    const now = deps.clock.now();
    const since = new Date(
      now.getTime() -
        (input.includeOlder ? OLDER_DAYS : IMPORT_WINDOW_DAYS) * DAY_MS,
    );
    const readings = await Promise.all(
      deps.readers.map(async (reader) => {
        try {
          return await reader.read({ since });
        } catch (error) {
          return {
            sessions: [],
            orchestrations: [],
            error: error instanceof Error ? error.message : String(error),
          } satisfies ImportSourceReading;
        }
      }),
    );
    const sessions = readings.flatMap((reading) => reading.sessions);
    const orchestrations = readings.flatMap(
      (reading) => reading.orchestrations,
    );
    const canFork = await deps.forkCapability();
    // A failed process scan is "unknown", never "nothing runs" (I13): the
    // engine then marks every session running until Check again succeeds.
    let runningUnknown: string | undefined;
    const running = await (
      deps.processes?.listRunningAgents() ?? Promise.resolve([])
    ).catch((error: unknown) => {
      runningUnknown = error instanceof Error ? error.message : String(error);
      return [];
    });

    // Canonical (realpath) spellings of every folder the engine will compare.
    const tasks = await deps.tasks.listTasks();
    const bindings = await deps.bindings.listBindings();
    const paths = new Set<string>([
      ...sessions.map((s) => s.cwd),
      ...orchestrations.map((o) => o.cwd),
      ...running.map((p) => p.cwd),
      ...bindings.flatMap((b) => (b.worktreePath ? [b.worktreePath] : [])),
      ...tasks.flatMap((t) => (t.folderPath ? [t.folderPath] : [])),
    ]);
    const canonical = new Map<string, string>();
    await forEachConcurrently([...paths], 16, async (path) => {
      canonical.set(path, await deps.worktrees.canonicalPath(path));
    });
    const canon = (path: string) => canonical.get(path) ?? path;

    const board = this.boardFacts(tasks, bindings, canon);
    // A folder whose sessions are all tiny skips git (it is hidden anyway).
    const tinyFolders = new Map<string, boolean>();
    for (const session of sessions) {
      const folder = canon(session.cwd);
      tinyFolders.set(
        folder,
        (tinyFolders.get(folder) ?? true) && isTinySession(session),
      );
    }
    const folderFacts = await this.gatherFacts(
      [...tinyFolders.keys()],
      tinyFolders,
      inspect,
    );
    const pullRequests = await this.gatherPullRequests(folderFacts, board);

    const groups = buildImportCandidates({
      sessions,
      orchestrations,
      running,
      ...(runningUnknown ? { runningUnknown } : {}),
      canonical: canon,
      facts: (folder) => folderFacts.get(folder)?.facts,
      board,
      pullRequest: (folder) => pullRequests.get(folder),
      canFork,
      now,
      ...(input.includeOlder ? { includeOlder: true } : {}),
      ...(deps.homeDir ? { homeDir: deps.homeDir } : {}),
      ...(deps.worktreesRoot ? { worktreesRoot: deps.worktreesRoot } : {}),
      ...(this.canMove() ? { moveEnabled: true } : {}),
    });
    return {
      groups,
      sources: deps.readers.map((reader, index) => {
        const reading = readings[index] as ImportSourceReading;
        return {
          id: reader.id,
          label: reader.label,
          found: reading.sessions.length + reading.orchestrations.length,
          ...(reading.error ? { error: reading.error } : {}),
        };
      }),
      scannedAt: now.toISOString(),
    };
  }

  private boardFacts(
    tasks: readonly Task[],
    bindings: readonly {
      taskId: string;
      worktreePath?: string;
      sessionId?: string;
      sessionPath?: string;
      previousSessionPath?: string;
    }[],
    canon: (path: string) => string,
  ): ImportBoardFacts {
    const folders = new Map<string, string>();
    const sessionIds = new Map<string, string>();
    const sessionPaths = new Map<string, string>();
    for (const binding of bindings) {
      if (binding.worktreePath)
        folders.set(canon(binding.worktreePath), binding.taskId);
      if (binding.sessionId) sessionIds.set(binding.sessionId, binding.taskId);
      for (const path of [binding.sessionPath, binding.previousSessionPath]) {
        if (path) sessionPaths.set(path, binding.taskId);
      }
    }
    for (const task of tasks) {
      if (task.folderPath) folders.set(canon(task.folderPath), task.id);
    }
    return { folders, sessionIds, sessionPaths };
  }

  /** Folder / git facts for every folder worth them (tiny items skip git: they are hidden anyway). */
  private async gatherFacts(
    folders: readonly string[],
    tinyFolders: ReadonlyMap<string, boolean>,
    inspect: ReadonlySet<string> | "all" = new Set(),
  ): Promise<
    Map<string, { facts: ImportFolderFacts; inspection?: GitFolderInspection }>
  > {
    const { deps } = this;
    const out = new Map<
      string,
      { facts: ImportFolderFacts; inspection?: GitFolderInspection }
    >();
    const nowMs = deps.clock.now().getTime();
    const repositories = await deps.knownRepositories().catch(() => []);
    await forEachConcurrently([...folders], 6, async (folder) => {
      const cached = this.facts.get(folder);
      if (cached && nowMs - cached.at < FACTS_TTL_MS) {
        out.set(folder, cached);
        return;
      }
      const exists = deps.folders
        ? await deps.folders.isDirectory(folder)
        : true;
      let facts: ImportFolderFacts = { exists, kind: "folder" };
      let inspection: GitFolderInspection | undefined;
      const tiny =
        (tinyFolders.get(folder) ?? false) &&
        inspect !== "all" &&
        !inspect.has(importCandidateId(folder));
      if (exists && !tiny && deps.repositories.inspectFolder) {
        inspection = await deps.repositories.inspectFolder(folder);
        if (inspection.kind !== "folder") {
          const known = repositories.find(
            (repo) =>
              repo.id === inspection?.repositoryId ||
              repo.checkouts.some(
                (checkout) => checkout.root === inspection?.mainCheckout,
              ),
          );
          const repositoryId = known?.id ?? inspection.repositoryId;
          facts = {
            exists,
            kind: inspection.kind,
            ...(repositoryId ? { repositoryId } : {}),
            groupLabel: known
              ? repositoryLabel(known)
              : (repositoryId ?? folder),
            ...(inspection.branch ? { branch: inspection.branch } : {}),
          };
        }
      }
      const entry = { at: nowMs, facts, ...(inspection ? { inspection } : {}) };
      // Tiny items skipped git: do not cache that as the folder's answer.
      if (!tiny) this.facts.set(folder, entry);
      out.set(folder, entry);
    });
    return out;
  }

  /** PR title/state per folder (one batched lookup per repository); gh failing = no PR info (F9). */
  private async gatherPullRequests(
    facts: ReadonlyMap<string, { facts: ImportFolderFacts }>,
    board: ImportBoardFacts,
  ): Promise<Map<string, ImportPullRequestInfo>> {
    const { deps } = this;
    const result = new Map<string, ImportPullRequestInfo>();
    const wanted = new Map<string, { folder: string; branch: string }[]>();
    for (const [folder, { facts: folderFacts }] of facts) {
      const { repositoryId, branch } = folderFacts;
      if (
        folderFacts.kind === "folder" ||
        !repositoryId ||
        !branch ||
        board.folders.has(folder) ||
        !GITHUB_STYLE_ID.test(repositoryId) ||
        DEFAULT_BRANCHES.has(branch)
      ) {
        continue;
      }
      const list = wanted.get(repositoryId) ?? [];
      list.push({ folder, branch });
      wanted.set(repositoryId, list);
    }
    await forEachConcurrently(
      [...wanted],
      3,
      async ([repositoryId, entries]) => {
        try {
          const branches = [...new Set(entries.map((entry) => entry.branch))];
          const statuses = deps.pullRequests.statusMany
            ? await deps.pullRequests.statusMany(repositoryId, branches)
            : new Map(
                await Promise.all(
                  branches.map(
                    async (branch) =>
                      [
                        branch,
                        await deps.pullRequests.status(repositoryId, branch),
                      ] as const,
                  ),
                ),
              );
          for (const entry of entries) {
            const status = statuses.get(entry.branch);
            if (status) result.set(entry.folder, toPullRequestInfo(status));
          }
        } catch {
          // No gh, no network, no access: no PR info, never an error.
        }
      },
    );
    return result;
  }

  /**
   * Whether an imported task's own session is held by an agent outside
   * Harbormaster right now (decision I3 at first open): the same rules as
   * the listing (session-exact for Claude, conservative per folder and
   * harness otherwise; a failed scan is busy too).
   */
  async sessionBusy(
    harness: string,
    folder: string,
    sessionId: string | undefined,
  ): Promise<string | undefined> {
    const { deps } = this;
    if (!deps.processes) return undefined;
    let running: RunningAgentProcess[];
    try {
      running = await deps.processes.listRunningAgents();
    } catch (error) {
      return `Couldn't check whether this session runs outside Harbormaster (${error instanceof Error ? error.message : String(error)}): try again.`;
    }
    const target = await deps.worktrees.canonicalPath(folder);
    for (const process of running) {
      if (process.harness !== harness) continue;
      const holds = process.sessionId
        ? process.sessionId === sessionId
        : (await deps.worktrees.canonicalPath(process.cwd)) === target;
      if (holds) {
        return "This session is running outside Harbormaster: close it there, then open the task again.";
      }
    }
    return undefined;
  }

  /**
   * One import at a time (the dialog and the CLI, or a double submit): each
   * re-lists after the previous one created its tasks, so a folder is
   * on-board by then and cannot land twice.
   */
  importItems(input: ImportItemsInput): Promise<ImportItemsResult> {
    const next = this.importing.then(() => this.importItemsNow(input));
    this.importing = next.catch(() => undefined);
    return next;
  }

  private importing: Promise<unknown> = Promise.resolve();

  private async importItemsNow(
    input: ImportItemsInput,
  ): Promise<ImportItemsResult> {
    const { deps } = this;
    const { listing, candidates } = await this.relist(
      input.includeOlder === true,
      input.items,
    );
    const batchId = deps.ids.next();
    const at = deps.clock.now().toISOString();
    const imported: ImportItemsResult["imported"] = [];
    const skipped: ImportItemsResult["skipped"] = [];
    const seen = new Set<string>();
    const created: {
      task: Task;
      candidate: ImportCandidate;
      session: ImportCandidateSession;
    }[] = [];

    for (const selection of input.items) {
      if (seen.has(selection.candidateId)) continue;
      seen.add(selection.candidateId);
      const outcome = await this.createFromSelection(
        selection,
        candidates,
        batchId,
        at,
      );
      if (outcome.skip) {
        skipped.push({
          candidateId: selection.candidateId,
          reason: outcome.skip.reason,
          ...(outcome.skip.detail ? { detail: outcome.skip.detail } : {}),
        });
        continue;
      }
      imported.push({
        candidateId: selection.candidateId,
        taskId: outcome.task.id,
      });
      created.push(outcome);
    }

    const leftOut = countLeftOut(
      listing.groups,
      new Set(imported.map((entry) => entry.candidateId)),
      skipped,
    );
    if (imported.length === 0) {
      return { imported, skipped, leftOut };
    }
    const labels = new Map(
      deps.readers.map((reader) => [reader.id as string, reader.label]),
    );
    const sourceLabels = created.flatMap(({ task }) =>
      (task.imported?.sources ?? []).map((id) => labels.get(id) ?? id),
    );
    const summary = summarizeImport(imported.length, sourceLabels, leftOut);
    const body = this.leftOutBody(
      listing.groups,
      skipped,
      new Set(imported.map((i) => i.candidateId)),
    );
    const inboxItemId = await deps
      .addSummary({
        title: summary.title,
        ...(body ? { body } : {}),
        batchId,
        taskIds: imported.map((entry) => entry.taskId),
      })
      .catch(() => undefined);
    deps.logger.info(
      "import",
      `imported ${imported.length} task(s), batch ${batchId}`,
      {
        count: imported.length,
        outcome: "ok",
      },
    );
    return {
      batchId,
      imported,
      skipped,
      leftOut,
      ...(inboxItemId ? { inboxItemId } : {}),
    };
  }

  /** Move here can run: a pane control and a way to see processes exit (docs/import.md R3). */
  private canMove(): boolean {
    return !!(this.deps.paneControl && this.deps.processes?.alivePids);
  }

  /** Re-list with fresh git facts (state may have moved); rows ticked under Show hidden get theirs too. */
  private async relist(
    includeOlder: boolean,
    items: readonly { candidateId: string }[],
  ): Promise<{
    listing: ImportCandidateListing;
    candidates: Map<string, ImportCandidate>;
  }> {
    this.facts.clear();
    const listing = await this.list(
      includeOlder ? { includeOlder: true } : {},
      // A tiny row ticked under Show hidden still gets its git facts, so a
      // linked worktree imports as one (External), not as a plain folder.
      // Per-session ids carry the folder's id as their prefix.
      new Set(items.map((item) => importFolderIdOf(item.candidateId))),
    );
    const candidates = new Map<string, ImportCandidate>();
    for (const group of listing.groups) {
      for (const candidate of group.candidates) {
        candidates.set(candidate.id, candidate);
      }
    }
    return { listing, candidates };
  }

  /**
   * Validate one selection against the fresh listing and create its task:
   * the shared path of `importItems` and `resumeSession`. Move here's close
   * and wait run here, so they stay inside the one-at-a-time queue.
   */
  private async createFromSelection(
    selection: ImportItemSelection,
    candidates: ReadonlyMap<string, ImportCandidate>,
    batchId: string,
    at: string,
  ): Promise<
    | { skip: { reason: ImportSkipReason; detail?: string }; task?: never }
    | {
        skip?: never;
        task: Task;
        candidate: ImportCandidate;
        session: ImportCandidateSession;
      }
  > {
    const { deps } = this;
    const refuse = (reason: ImportSkipReason, detail?: string) => ({
      skip: { reason, ...(detail ? { detail } : {}) },
    });
    const candidate = findCandidate(candidates, selection.candidateId);
    if (!candidate) return refuse("error", "no longer listed");
    if (candidate.blocked === "on-board") return refuse("on-board");
    if (candidate.hidden === "folder-missing") return refuse("folder-missing");
    if (candidate.hidden === "harbormaster-leftover") {
      // Harbormaster's own orphan worktree: the orphan scan owns it.
      return refuse("error", "a Harbormaster leftover worktree");
    }
    const session = candidate.sessions.find(
      (s) =>
        s.sessionId === (selection.sessionId || candidate.defaultSessionId),
    );
    if (!session) return refuse("session-missing");
    const fork = selection.fork === true;
    const moveHere = selection.moveHere === true;
    if (fork && !session.canFork) return refuse("cannot-fork");
    if (fork && moveHere) {
      return refuse(
        "cannot-move",
        "Move here and Fork instead cannot be combined.",
      );
    }
    if (moveHere) {
      const failure = await this.moveHere(candidate, session);
      if (failure) return refuse("cannot-move", failure);
    } else if (session.running && !fork) {
      return refuse("running", session.running.message);
    }
    try {
      const sources = [
        ...new Set<ImportSourceId>([
          session.harness as ImportSourceId,
          ...(candidate.sources.includes("herdr")
            ? (["herdr"] as ImportSourceId[])
            : []),
        ]),
      ];
      const task = await deps.createTask({
        candidate,
        session,
        title: selection.title.trim() || candidate.title,
        fork,
        batchId,
        at,
        sources,
      });
      return { task, candidate, session };
    } catch (error) {
      return refuse(
        "error",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  /**
   * Every process that could hold the session right now: an exact entry for
   * it, or a folder-level one of its harness in its folder (conservative,
   * I13). Throws when the scan fails (unknown is never free).
   */
  private async holdersOf(
    candidate: ImportCandidate,
    session: ImportCandidateSession,
  ): Promise<RunningAgentProcess[]> {
    const { deps } = this;
    const running = (await deps.processes?.listRunningAgents()) ?? [];
    const holders: RunningAgentProcess[] = [];
    for (const process of running) {
      if (process.harness !== session.harness) continue;
      if (process.sessionId) {
        if (process.sessionId === session.sessionId) holders.push(process);
      } else if (
        (await deps.worktrees.canonicalPath(process.cwd)) ===
        candidate.folderPath
      ) {
        holders.push(process);
      }
    }
    return holders;
  }

  /**
   * Move here (docs/import.md R3): close the one herdr pane that holds the
   * session, wait until it let go. Returns the refusal text, or undefined
   * once the session is free. Nothing is closed unless every check passed.
   */
  private async moveHere(
    candidate: ImportCandidate,
    session: ImportCandidateSession,
  ): Promise<string | undefined> {
    const { deps } = this;
    const offer = session.moveHere;
    const control = deps.paneControl;
    const alivePids = deps.processes?.alivePids?.bind(deps.processes);
    if (!offer || !control || !alivePids) {
      return "Move here is not available for this session anymore: check again.";
    }
    const target = {
      orchestratorSession: offer.orchestratorSession,
      paneId: offer.paneId,
    };
    // (2) the pane now: still there, idle or done, still this session.
    let pane: Awaited<ReturnType<ImportPaneControl["inspectPane"]>>;
    try {
      pane = await control.inspectPane(target);
    } catch (error) {
      return `Couldn't read the herdr pane (${error instanceof Error ? error.message : String(error)}): nothing was closed.`;
    }
    if (!pane) return "The herdr pane is gone: check again.";
    const sameSession =
      pane.session !== undefined &&
      ((pane.session.sessionId !== undefined &&
        pane.session.sessionId === session.sessionId) ||
        (pane.session.sessionPath !== undefined &&
          pane.session.sessionPath === session.sessionPath));
    if (
      (pane.agentStatus !== "idle" && pane.agentStatus !== "done") ||
      !sameSession
    ) {
      return "The agent in the herdr pane is busy or changed: nothing was closed.";
    }
    // (3) nobody else may hold it (the pane's own processes, and a Codex
    // app-server daemon that is waited for, are fine).
    let holders: RunningAgentProcess[];
    try {
      holders = await this.holdersOf(candidate, session);
    } catch (error) {
      return `Couldn't check what else holds this session (${error instanceof Error ? error.message : String(error)}): nothing was closed.`;
    }
    const foreign = holders.find(
      (holder) =>
        holder.host !== "app-server" && !pane.pids.includes(holder.pid),
    );
    if (foreign) {
      return `Another process (pid ${foreign.pid}) also holds this session: nothing was closed.`;
    }
    // (4) close that pane.
    try {
      await control.closePane(target);
    } catch (error) {
      return `herdr could not close the pane (${error instanceof Error ? error.message : String(error)}): nothing was closed.`;
    }
    deps.logger.info("import", `Move here closed herdr pane ${offer.paneId}`, {
      outcome: "ok",
    });
    // (5) wait until the pane's processes exited and nothing holds the session.
    const sleep =
      deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    const step = 1000;
    const polls = Math.max(
      1,
      Math.ceil((deps.moveWaitMs ?? IMPORT_MOVE_WAIT_MS) / step),
    );
    for (let poll = 0; poll < polls; poll++) {
      if (poll > 0) await sleep(step);
      try {
        const alive = await alivePids(pane.pids);
        if (
          alive.length === 0 &&
          (await this.holdersOf(candidate, session)).length === 0
        ) {
          return undefined;
        }
      } catch {
        // A failed scan while waiting is still held.
      }
    }
    return `The pane was closed, but ${pane.agent ?? session.harness} still holds this session: Check again in a minute.`;
  }

  /** Resume… rows: the import listing, flattened (docs/import.md R4). */
  async listResumable(
    input: ListImportCandidatesInput = {},
  ): Promise<ResumableSessionListing> {
    // Every folder gets its git facts (tiny ones are listed too, and a linked
    // worktree must read as Development).
    const listing = await this.list(input, "all");
    return {
      sessions: buildResumeRows(listing.groups),
      sources: listing.sources,
      scannedAt: listing.scannedAt,
    };
  }

  /** Resume… picked one session: existing task, a new task, or a refusal; no inbox summary. */
  resume(input: ResumeSessionInput): Promise<ResumeSessionResult> {
    const next = this.importing.then(() => this.resumeNow(input));
    this.importing = next.catch(() => undefined);
    return next;
  }

  private async resumeNow(
    input: ResumeSessionInput,
  ): Promise<ResumeSessionResult> {
    const { deps } = this;
    const { candidates } = await this.relist(input.includeOlder === true, [
      input,
    ]);
    const candidate = findCandidate(candidates, input.candidateId);
    if (candidate?.onBoardTaskId) {
      return { status: "existing", taskId: candidate.onBoardTaskId };
    }
    const outcome = await this.createFromSelection(
      {
        candidateId: input.candidateId,
        sessionId: input.sessionId,
        title:
          candidate?.sessions
            .find((entry) => entry.sessionId === input.sessionId)
            ?.title?.trim() ?? "",
        ...(input.fork ? { fork: true } : {}),
        ...(input.moveHere ? { moveHere: true } : {}),
      },
      candidates,
      deps.ids.next(),
      deps.clock.now().toISOString(),
    );
    if (outcome.skip) {
      return {
        status: "refused",
        reason: outcome.skip.reason,
        ...(outcome.skip.detail ? { detail: outcome.skip.detail } : {}),
      };
    }
    return { status: "created", taskId: outcome.task.id };
  }

  /** The summary body: what was left out, by reason, one line per item. */
  private leftOutBody(
    groups: readonly ImportCandidateGroup[],
    skipped: ImportItemsResult["skipped"],
    imported: ReadonlySet<string>,
  ): string | undefined {
    const titles = new Map<string, string>();
    const lines = new Map<string, string[]>();
    const add = (reason: string, id: string) => {
      const list = lines.get(reason) ?? [];
      list.push(titles.get(id) ?? id);
      lines.set(reason, list);
    };
    const skippedIds = new Set(skipped.map((s) => s.candidateId));
    for (const group of groups) {
      for (const candidate of group.candidates)
        titles.set(
          candidate.id,
          `${candidate.title} (${candidate.folderPath})`,
        );
    }
    for (const entry of skipped) add(entry.reason, entry.candidateId);
    for (const group of groups) {
      for (const candidate of group.candidates) {
        if (
          imported.has(candidate.id) ||
          skippedIds.has(candidate.id) ||
          candidate.blocked === "on-board"
        )
          continue;
        if (candidate.hidden === "folder-missing")
          add("folder-missing", candidate.id);
        else if (candidate.blocked === "running" && !candidate.hidden)
          add("running", candidate.id);
      }
    }
    if (lines.size === 0) return undefined;
    const names: Record<string, string> = {
      running: "Running elsewhere",
      "on-board": "Already in Harbormaster",
      "folder-missing": "Folder missing",
      "session-missing": "Session missing",
      "cannot-fork": "Cannot fork",
      error: "Failed",
    };
    return [...lines]
      .map(
        ([reason, items]) =>
          `${names[reason] ?? reason}:\n${items.map((i) => `- ${i}`).join("\n")}`,
      )
      .join("\n\n");
  }

  async undo(batchId: string): Promise<UndoImportResult> {
    const { deps } = this;
    const result: UndoImportResult = { batchId, removed: [], kept: [] };
    const now = deps.clock.now().toISOString();
    const tasks = (await deps.tasks.listTasks()).filter(
      (task) => task.imported?.batchId === batchId && !task.imported.undoneAt,
    );
    for (const listed of tasks) {
      // Re-read: the user may have opened the task since the list was read.
      const task = (await deps.tasks.getTask(listed.id)) ?? listed;
      if (task.imported?.touchedAt) {
        result.kept.push({ taskId: task.id, title: task.title });
        await deps.tasks.patchTask(task.id, (fresh) =>
          fresh.imported && !fresh.imported.undoneAt
            ? { ...fresh, imported: { ...fresh.imported, undoneAt: now } }
            : undefined,
        );
        continue;
      }
      await deps.removeTask(task.id);
      result.removed.push(task.id);
    }
    if (tasks.length > 0) await deps.resolveSummary(batchId);
    return result;
  }
}
