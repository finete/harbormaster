// Pure logic behind the `launch_task` catalog tool (see
// /docs/design-decisions.md "Launching tasks from an agent"): resolving the
// tool's plain-string `repository` parameter into the
// `LaunchTaskInput["repository"]` union core's `launchTask` expects, and the
// result text handed back to the calling agent. No I/O: testable with plain
// fake `RepositoryInfo[]` arrays.

import type { KnownLocation, LaunchTaskInput } from "../contracts/commands.js";
import type { TaskTypeDefinition } from "../contracts/stages.js";
import type { RepositoryInfo } from "../contracts/workspace.js";
import { parsePullRequestUrl } from "../engines/pull-request-url.js";

/** Recognizes a clone-URL-shaped `repository` value: a URL scheme, or scp-like/`.git`-suffixed git syntax. */
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

export function looksLikeCloneUrl(value: string): boolean {
  return (
    URL_SCHEME.test(value) || value.startsWith("git@") || value.endsWith(".git")
  );
}

/** Last path segment of a normalized repository id (e.g. `"repo"` from `"github.com/org/repo"`). */
export function repositoryShortName(id: string): string {
  const segments = id.split("/").filter(Boolean);
  return segments[segments.length - 1] ?? id;
}

/**
 * Resolve the `launch_task` tool's plain-string `repository`
 * parameter against the repositories `listRepositories()` discovered:
 * `"none"` (case-insensitive) -> no repository; a clone-URL-shaped value ->
 * cloned by core; otherwise matched against known repository ids first
 * (exact), then unique short names, then registered non-git folders (by
 * path or unique folder name); an absolute path runs in that folder.
 * Unknown or ambiguous input throws a clear error listing the candidates,
 * instead of guessing.
 */
export function resolveLaunchRepository(
  input: string,
  repositories: readonly RepositoryInfo[],
  locations: readonly KnownLocation[] = [],
): LaunchTaskInput["repository"] {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error(
      'repository is required: use "none" for no repository, a discovered repository id or short name, or a git clone URL.',
    );
  }
  if (trimmed.toLowerCase() === "none") return { none: true };
  if (looksLikeCloneUrl(trimmed)) return { cloneUrl: trimmed };

  const byId = repositories.find((repo) => repo.id === trimmed);
  if (byId) return { repositoryId: byId.id };

  const byShortName = repositories.filter(
    (repo) => repositoryShortName(repo.id) === trimmed,
  );
  const [uniqueMatch] = byShortName;
  if (byShortName.length === 1 && uniqueMatch) {
    return { repositoryId: uniqueMatch.id };
  }
  if (byShortName.length > 1) {
    throw new Error(
      `Ambiguous repository "${trimmed}": matches ${byShortName
        .map((repo) => repo.id)
        .join(", ")}. Use the full repository id instead of the short name.`,
    );
  }

  const folders = locations.filter((location) => !location.repositoryId);
  const byPath = folders.find((location) => location.path === trimmed);
  if (byPath) return { folderPath: byPath.path };
  const byName = folders.filter((location) => location.name === trimmed);
  const [uniqueFolder] = byName;
  if (byName.length === 1 && uniqueFolder) {
    return { folderPath: uniqueFolder.path };
  }
  if (byName.length > 1) {
    throw new Error(
      `Ambiguous folder "${trimmed}": matches ${byName
        .map((location) => location.path)
        .join(", ")}. Use the full folder path instead.`,
    );
  }
  // An absolute path: core registers it and resolves git vs. plain folder.
  if (trimmed.startsWith("/")) return { folderPath: trimmed };

  const known = [
    ...repositories.map((repo) => repo.id),
    ...folders.map((location) => location.path),
  ];
  throw new Error(
    known.length
      ? `Unknown repository "${trimmed}". Known repositories and folders: ${known.join(", ")}. Use "none" for no repository, or a git clone URL to clone a new one.`
      : `Unknown repository "${trimmed}". No repositories are discovered under the configured code root. Use "none" for no repository, or a git clone URL to clone a new one.`,
  );
}

/** Human-readable label for the resolved repository, for the tool's result text. */
export function launchRepositoryLabel(
  repository: LaunchTaskInput["repository"],
): string {
  if ("none" in repository) return "no repository";
  if ("cloneUrl" in repository) return repository.cloneUrl;
  if ("folderPath" in repository) return repository.folderPath;
  return repository.repositoryId;
}

export interface LaunchResultInput {
  title: string;
  id: string;
  relation: "child" | "standalone";
  repositoryLabel: string;
}

/**
 * Result text handed back to the launching agent: names the task, states
 * the relation and repository, and is explicit that the task is QUEUED and
 * only starts once the Harbormaster app is running — the agent must never
 * assume the work already began (see /docs/design-decisions.md "Launching tasks from an agent": "Launching
 * while the app is closed").
 */
export function buildLaunchResultText(input: LaunchResultInput): string {
  const followUp =
    input.relation === "child" ? " Use subtask_status to check on it." : "";
  return (
    `Launched "${input.title}" (${input.id}) as a ${input.relation} task in ${input.repositoryLabel}. ` +
    `QUEUED — it has not started yet; it starts running in the background once the Harbormaster app is running.${followUp}`
  );
}

/** The three built-in type ids `launch_task`'s `type` always accepts (docs/language.md "Built-in types"). */
export const BUILTIN_LAUNCH_TYPES = ["development", "review", "chat"] as const;
export type LaunchKind = (typeof BUILTIN_LAUNCH_TYPES)[number];

/** True for `development` / `review` / `chat`: resolvable without loading the type files. */
export function isBuiltinLaunchType(typeId: string): typeId is LaunchKind {
  return (BUILTIN_LAUNCH_TYPES as readonly string[]).includes(typeId);
}

/** The deprecated `mode` values (the composer's old Task / Review / Chat switch), accepted for one release. */
const LEGACY_LAUNCH_MODES: Readonly<Record<string, LaunchKind>> = {
  task: "development",
  review: "review",
  chat: "chat",
};

/**
 * The type a launch asks for. `type` wins; the deprecated `mode` alias is read
 * only when `type` is absent (`task` → `development`, docs/automations.md
 * A16); neither → `development`.
 */
export function resolveLaunchTypeId(args: {
  type?: string | undefined;
  mode?: string | undefined;
}): string {
  const type = args.type?.trim();
  if (type) return type;
  const mode = args.mode?.trim();
  if (!mode) return "development";
  const mapped = Object.hasOwn(LEGACY_LAUNCH_MODES, mode)
    ? LEGACY_LAUNCH_MODES[mode]
    : undefined;
  if (!mapped) {
    throw new Error(
      `mode must be one of: ${Object.keys(LEGACY_LAUNCH_MODES).join(", ")} (deprecated: pass type instead)`,
    );
  }
  return mapped;
}

/**
 * How a type launches, as one of the three built-in shapes: a built-in id is
 * itself; a user type follows its `folder` setup (`worktree` → like
 * Development, `pr-checkout` → like Review, `in-place` → like Chat). An id
 * that is neither throws, listing what exists.
 */
export function launchKindOfType(
  typeId: string,
  types: ReadonlyArray<Pick<TaskTypeDefinition, "id" | "folder">> = [],
): LaunchKind {
  if (isBuiltinLaunchType(typeId)) return typeId;
  const definition = types.find((candidate) => candidate.id === typeId);
  if (!definition) {
    const known = [
      ...BUILTIN_LAUNCH_TYPES,
      ...types.map((candidate) => candidate.id),
    ];
    throw new Error(
      `Unknown type "${typeId}". Available: ${[...new Set(known)].join(", ")}.`,
    );
  }
  return definition.folder === "pr-checkout"
    ? "review"
    : definition.folder === "in-place"
      ? "chat"
      : "development";
}

export interface LaunchTypeArgs {
  /** The type's launch shape (`launchKindOfType`). */
  kind: LaunchKind;
  /** The type id as asked, for error messages. */
  type?: string | undefined;
  /** The tool's `repository` string, if given. */
  repository?: string | undefined;
  /** A PR URL, or a PR number (then `repository` names its repository). */
  pullRequest?: string | undefined;
  role?: "author" | "reviewer" | undefined;
}

export interface ResolvedLaunchType {
  /** The `repository` string to resolve (a PR URL supplies it when omitted). */
  repository: string;
  inPlace?: true;
  pullRequest?: number;
  role?: "author" | "reviewer";
}

/**
 * Map the tool's `type` / `pullRequest` / `role` onto `LaunchTaskInput`, the
 * way the composer does (see /docs/new-task-composer.md): a Chat-shaped type
 * runs in place and takes no PR; a Review-shaped one needs a PR and leaves
 * the role to GitHub (`viewerIsAuthor`) unless `role` says; a
 * Development-shaped one with a PR continues it as its `author`.
 */
export function resolveLaunchType(args: LaunchTypeArgs): ResolvedLaunchType {
  const kind = args.kind;
  const label = args.type ?? kind;
  const repositoryArg = args.repository?.trim() || undefined;
  // "none": the caller confirmed a task that only mentions a PR (see
  // `pullRequestMention`) is not about working on it.
  const prRaw = args.pullRequest?.trim() || undefined;
  const prArg = prRaw?.toLowerCase() === "none" ? undefined : prRaw;
  if (args.role && !prArg) {
    throw new Error("role only applies together with pullRequest");
  }
  if (kind === "chat") {
    if (prArg) {
      throw new Error(
        `type "${label}" takes no pullRequest; use type "review" to work on a pull request`,
      );
    }
    if (!repositoryArg) throw new Error("repository is required");
    return { repository: repositoryArg, inPlace: true };
  }
  if (!prArg) {
    if (kind === "review") {
      throw new Error(
        `type "${label}" needs pullRequest (a PR URL, or a PR number together with repository)`,
      );
    }
    if (!repositoryArg) throw new Error("repository is required");
    return { repository: repositoryArg };
  }

  let number: number;
  let repository = repositoryArg;
  const fromUrl = parsePullRequestUrl(prArg);
  if (fromUrl) {
    number = fromUrl.number;
    repository ??= fromUrl.repositoryId;
  } else if (/^#?\d+$/.test(prArg)) {
    number = Number(prArg.replace(/^#/, ""));
    if (!repository) {
      throw new Error(
        "a pullRequest number needs repository (or pass the PR URL instead)",
      );
    }
  } else {
    throw new Error(
      `pullRequest must be a PR URL (…/org/repo/pull/12) or number: ${prArg}`,
    );
  }
  const role = args.role ?? (kind === "development" ? "author" : undefined);
  return {
    repository,
    pullRequest: number,
    ...(role ? { role } : {}),
  };
}

/**
 * The pull request a launch's title or prompt points at, if any: a GitHub
 * PR URL, or "PR #12" / "pull request 12" next to the word "review". A
 * launch that names one but passes no `pullRequest` almost always meant to
 * review or continue it (agents skip the tool's fields and describe the PR
 * in prose instead): it gets a fresh branch off the default branch, never
 * sees the PR's code, and shows no PR link.
 */
export function pullRequestMention(
  title: string,
  prompt: string,
): string | undefined {
  const text = `${title}\n${prompt}`;
  const url = text.match(/https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+/);
  if (url) return url[0];
  if (!/\breview/i.test(text)) return undefined;
  const numbered = text.match(/\b(?:PR|pull request)\s*#?(\d+)/i);
  return numbered ? `#${numbered[1]}` : undefined;
}
