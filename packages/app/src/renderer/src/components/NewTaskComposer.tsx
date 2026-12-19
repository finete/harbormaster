import { ChevronDown, GitBranch, GitPullRequest } from "lucide-react";
import type { JSX } from "react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  HarnessModelCatalog,
  KnownLocation,
  LaunchSettings,
  ListSlashCommandsInput,
  RepositoryInfo,
  SlashCommand,
  SlashCommandCatalog,
  Task,
} from "../../../preload/api";
import { shellEscapePaths } from "../../../shared/shell-escape";
import { useMaxNestingDepth } from "../lib/config-values";
import { DEFAULT_HARNESS_ID } from "../lib/harnesses";
import {
  alternateAction,
  defaultAction,
  effectiveBaseRef,
  effectivePrRole,
  folderWhere,
  isChatType,
  isReviewType,
  type NewTaskDraft,
  parseWhere,
  planSubmit,
  previewSlug,
  repoWhere,
  reviewSuggestion,
  type SubmitAction,
  submitBlocker,
  submitTitle,
  typeFolder,
  usesPullRequest,
  WHERE_CLONE,
  type WhereToken,
} from "../lib/new-task-draft";
import {
  applySlashCommand,
  matchSlashCommands,
  moveSlashSelection,
  type SlashTrigger,
  slashTrigger,
} from "../lib/slash-commands";
import { buildLineageIndex, taskDepth } from "../lib/task-lineage";
import { useTaskTypes } from "../lib/task-types";
import {
  ACTION_LABELS,
  AgentModelPicker,
  AgentPicker,
  actionHint,
  BranchPicker,
  OptionsPicker,
  type OptionsView,
  SubmitSplitButton,
  shortName,
  supportsThinking,
  ThinkingPicker,
  TypeSwitch,
  WherePicker,
  whereLabel,
  whereOptions,
} from "./NewTaskPickers";
import { PullRequestField, usePullRequestLookup } from "./PullRequestField";
import { SlashCommandMenu } from "./SlashCommandMenu";
import { Button } from "./ui/button";
import { Chip } from "./ui/chip";
import { Input } from "./ui/input";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupTextarea,
} from "./ui/input-group";

/** What the composer reports once a submit succeeded; App.tsx clears the draft and routes focus. */
export interface NewTaskOutcome {
  action: SubmitAction;
  task: Task;
}

/** A clipboard image the paste resolver saved to a temp file (`main/clipboard-paste.ts`'s naming). */
const PASTED_IMAGE =
  /(^|\/)clipboard-\d{4}-\d{2}-\d{2}-\d{6}-[0-9A-F]{8}\.png$/;

type PickerId = "where" | "model" | "options" | "branch";

/**
 * The new-task DRAFT page (see /docs/new-task-composer.md): a centered
 * column with the big `Untitled task` title, the PR block (a Review-type
 * draft, or a worktree type's "Attach a PR…"), then the prompt box (the
 * shadcn Input Group the AI Elements Prompt Input is built on) whose footer
 * holds only the type switch (segmented up to three types, a dropdown
 * beyond) and the split submit button. Under the box,
 * the "Where / How" row of labelled chips (Repository · Base · Agent ·
 * Model · Thinking · Options), then the full branch line (`<branch> ←
 * <base>`) or what the Where implies.
 *
 * The draft is renderer-only state owned by App.tsx (persisted to
 * localStorage, lib/new-task-draft.ts): core never sees an unsubmitted task.
 * This component is controlled (`draft` + `onChange`) and talks to core only
 * through `window.harbormaster.core`. Which core command a submit maps to is
 * `planSubmit`'s call (pure, unit-tested).
 *
 * Run in background queues a session and never steals focus: App.tsx returns
 * focus to the origin task and a toast is the only acknowledgement. Thrown
 * errors surface inline; the draft stays so the user can fix the input.
 */
export function NewTaskComposer({
  draft,
  onChange,
  origin,
  tasks,
  recents,
  focusSignal,
  onSubmitted,
}: {
  draft: NewTaskDraft;
  onChange: (patch: Partial<NewTaskDraft>) => void;
  /** The task focused when the draft was opened (first parent suggestion), if it still exists. */
  origin: Task | null;
  /** Every board task, for the parent picker. */
  tasks: readonly Task[];
  /** Recently used Where tokens, most recent first. */
  recents: readonly WhereToken[];
  /** Bumped when the draft is re-focused (Cmd/Ctrl+N while already open). */
  focusSignal: number;
  onSubmitted: (outcome: NewTaskOutcome) => void;
}): JSX.Element {
  const types = useTaskTypes();
  // A draft whose type no longer loads still shows (and keeps) it in the switch.
  const switchTypes = useMemo(
    () =>
      types.some((entry) => entry.id === draft.type)
        ? types
        : [
            ...types,
            {
              id: draft.type,
              label: draft.type,
              folder: typeFolder(draft.type),
            },
          ],
    [types, draft.type],
  );
  const [repositories, setRepositories] = useState<RepositoryInfo[]>([]);
  const [locations, setLocations] = useState<KnownLocation[]>([]);
  const [catalogs, setCatalogs] = useState<HarnessModelCatalog[]>([]);
  const [modelsError, setModelsError] = useState<string | null>(null);
  /** Load (or retry) the model catalogs; a failure is shown in the picker, never thrown. */
  const loadModels = useCallback((): void => {
    setModelsError(null);
    void window.harbormaster.core
      .listModels()
      .then((next) => {
        setCatalogs(next);
        if (next.length === 0) setModelsError("No agent reported any models");
      })
      .catch((thrown: unknown) =>
        setModelsError(
          thrown instanceof Error ? thrown.message : String(thrown),
        ),
      );
  }, []);
  const [branches, setBranches] = useState<{
    repositoryId: string;
    list: string[];
  } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [openPicker, setOpenPicker] = useState<PickerId | null>(null);
  const [optionsView, setOptionsView] = useState<OptionsView>("main");
  /** A worktree type's "Attach a PR…" was used (the field shows even while empty). */
  const [attachPr, setAttachPr] = useState(false);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  /**
   * Where the caret goes once the prompt shows `text` (a slash pick or an
   * insert). Placed right after that commit, never a frame later: a key
   * typed in between would otherwise be put behind the stale caret.
   */
  const pendingCaret = useRef<{ text: string; caret: number } | null>(null);
  useLayoutEffect(() => {
    const pending = pendingCaret.current;
    const element = promptRef.current;
    if (!pending || !element) return;
    pendingCaret.current = null;
    if (element.value !== pending.text) return;
    element.focus();
    element.setSelectionRange(pending.caret, pending.caret);
  });
  const cloneRef = useRef<HTMLInputElement>(null);
  const prRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const core = window.harbormaster.core;
    void core.listRepositories().then(setRepositories);
    void core.listLocations().then(setLocations);
    loadModels();
  }, [loadModels]);

  // A Review-type draft with no PR yet starts at its PR field (as switching
  // to Review does); anything else at the prompt.
  // biome-ignore lint/correctness/useExhaustiveDependencies: focusSignal is the trigger
  useEffect(() => {
    if (isReviewType(draft.type, types) && !draft.prUrl.trim()) {
      prRef.current?.focus();
      return;
    }
    promptRef.current?.focus();
  }, [focusSignal]);

  const where = parseWhere(draft.where);
  // Repository-aware defaults: the agent a task gets when none is chosen
  // and whether a background run bypasses permission prompts.
  const settingsRepo = where.kind === "repository" ? where.repositoryId : "";
  const [launchSettings, setLaunchSettings] = useState<Pick<
    LaunchSettings,
    "defaultHarness" | "bypassPermissions"
  > | null>(null);
  useEffect(() => {
    let cancelled = false;
    void window.harbormaster.core
      .getLaunchSettings(settingsRepo || undefined)
      .then((settings) => {
        if (!cancelled) setLaunchSettings(settings);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [settingsRepo]);
  // A child inherits its parent's agent (R8); else the repository / app default.
  const parentHarness = draft.parentTaskId
    ? tasks.find((task) => task.id === draft.parentTaskId)?.harness
    : undefined;
  const defaultHarness =
    parentHarness ??
    launchSettings?.defaultHarness ??
    catalogs[0]?.harness ??
    DEFAULT_HARNESS_ID;
  const effectiveHarness = draft.harness || defaultHarness;
  const bypass =
    draft.bypassPermissions ?? launchSettings?.bypassPermissions ?? true;
  const options = useMemo(
    () => whereOptions(repositories, locations),
    [repositories, locations],
  );
  const parent = draft.parentTaskId
    ? (tasks.find((task) => task.id === draft.parentTaskId) ?? null)
    : null;
  // A task already at the max nesting depth can't have a child.
  const maxNestingDepth = useMaxNestingDepth();
  const lineageIndex = useMemo(() => buildLineageIndex(tasks), [tasks]);
  const mayHaveChild = useCallback(
    (task: Task): boolean =>
      task.phase !== "done" && taskDepth(task, lineageIndex) < maxNestingDepth,
    [lineageIndex, maxNestingDepth],
  );
  const parentCandidates = useMemo(
    () => tasks.filter(mayHaveChild),
    [tasks, mayHaveChild],
  );
  const suggestedParent = origin && mayHaveChild(origin) ? origin : null;

  const selectedRepo =
    where.kind === "repository"
      ? repositories.find((repo) => repo.id === where.repositoryId)
      : undefined;
  const baseRef = effectiveBaseRef(draft, parent, types);
  const base = baseRef ?? selectedRepo?.defaultBranch;
  const parentBranch =
    parent?.branch && parent.repositoryId === selectedRepo?.id
      ? parent.branch
      : undefined;

  // Branches load lazily, the first time the branch picker opens for a repo.
  useEffect(() => {
    if (openPicker !== "branch" || !selectedRepo) return;
    if (branches?.repositoryId === selectedRepo.id) return;
    const repositoryId = selectedRepo.id;
    void window.harbormaster.core
      .listBranches(repositoryId)
      .then((list) => setBranches({ repositoryId, list }))
      .catch(() => setBranches({ repositoryId, list: [] }));
  }, [openPicker, selectedRepo, branches]);

  const primary = defaultAction(draft);
  const alternate = alternateAction(draft);
  const chat = isChatType(draft.type, types);
  const review = isReviewType(draft.type, types);
  // A PR (a Review-type draft, or a worktree type's "Attach a PR…"): core looks the URL
  // up; the task binds to that PR in its repository, on its head branch.
  const prBound = usesPullRequest(draft, types);
  const showPrField =
    review ||
    (typeFolder(draft.type, types) === "worktree" && (attachPr || prBound));
  const prLookup = usePullRequestLookup(draft.prUrl, prBound);
  const pullRequest = prLookup?.status === "resolved" ? prLookup.pr : null;
  const prRole = effectivePrRole(draft, pullRequest, types);
  const repositoryIds = useMemo(
    () => new Set(repositories.map((repo) => repo.id)),
    [repositories],
  );
  const suggestion = showPrField
    ? undefined
    : reviewSuggestion(draft, repositoryIds, types);
  const blockerFor = useCallback(
    (action: SubmitAction) => submitBlocker(draft, action, prLookup, types),
    [draft, prLookup, types],
  );
  // Only a task in a repository (or a clone, or on a PR) gets a branch + worktree.
  const hasWorktree =
    prBound ||
    (!chat && (where.kind === "repository" || where.kind === "clone"));
  const hintFor = useCallback(
    (action: SubmitAction) =>
      actionHint(action, {
        chat,
        hasParent: !!draft.parentTaskId,
        hasWorktree,
      }),
    [chat, draft.parentTaskId, hasWorktree],
  );
  const primaryBlocker = blockerFor(primary);

  // The `/` menu (docs/new-task-composer.md "Slash commands"): the
  // effective agent's skills and commands for where the task would run,
  // fetched ahead of the first `/` (Claude's plugin listing takes a moment)
  // and again whenever the agent or the place changes.
  const slashRepositoryId = prBound
    ? pullRequest?.repositoryId
    : where.kind === "repository"
      ? where.repositoryId
      : undefined;
  const slashFolderPath =
    !prBound && where.kind === "folder" ? where.path : undefined;
  const slashInput = useMemo<ListSlashCommandsInput>(
    () => ({
      harness: effectiveHarness,
      ...(slashRepositoryId ? { repositoryId: slashRepositoryId } : {}),
      ...(slashFolderPath ? { folderPath: slashFolderPath } : {}),
    }),
    [effectiveHarness, slashRepositoryId, slashFolderPath],
  );
  const [slashCatalog, setSlashCatalog] = useState<{
    input: ListSlashCommandsInput;
    catalog?: SlashCommandCatalog;
    error?: string;
  } | null>(null);
  useEffect(() => {
    let cancelled = false;
    void window.harbormaster.core
      .listSlashCommands(slashInput)
      .then((catalog) => {
        if (!cancelled) setSlashCatalog({ input: slashInput, catalog });
      })
      .catch((thrown: unknown) => {
        if (cancelled) return;
        setSlashCatalog({
          input: slashInput,
          error: thrown instanceof Error ? thrown.message : String(thrown),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [slashInput]);
  const [slash, setSlash] = useState<SlashTrigger | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  /** Escape closed the menu; typing reopens it. */
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [promptFocused, setPromptFocused] = useState(false);
  const slashMenuId = useId();
  const slashLoaded = slashCatalog?.input === slashInput ? slashCatalog : null;
  const slashEntries = useMemo(
    () =>
      slash && slashLoaded?.catalog
        ? matchSlashCommands(slashLoaded.catalog.commands, slash.query)
        : [],
    [slash, slashLoaded],
  );
  // Nothing matching a typed name (a path like `/tmp/x`) closes it.
  const slashOpen =
    promptFocused &&
    !!slash &&
    !slashDismissed &&
    (slashEntries.length > 0 || slash.query === "");
  const activeSlash = Math.min(
    slashIndex,
    Math.max(0, slashEntries.length - 1),
  );
  const agentLabel =
    catalogs.find((entry) => entry.harness === effectiveHarness)?.label ??
    slashLoaded?.catalog?.label ??
    effectiveHarness;
  const slashStatus = !slashLoaded
    ? `Loading ${agentLabel}'s skills and commands\u2026`
    : slashLoaded.error
      ? `Couldn't list ${agentLabel}'s skills and commands: ${slashLoaded.error}`
      : slashLoaded.catalog?.commands.length === 0
        ? `${agentLabel} has no skills or commands to offer here${slashLoaded.catalog.error ? ` (${slashLoaded.catalog.error})` : ""}`
        : slashLoaded.catalog?.error
          ? `Some may be missing: ${slashLoaded.catalog.error}`
          : undefined;

  /** Open, move or close the menu from the prompt's text and caret. */
  function trackSlash(element: HTMLTextAreaElement): void {
    const next = slashTrigger(element.value, element.selectionStart ?? 0);
    if (next?.query !== slash?.query) setSlashIndex(0);
    setSlash(next);
    setPromptFocused(true);
  }

  function pickSlash(entry: SlashCommand): void {
    if (!slash) return;
    const { text, caret } = applySlashCommand(draft.prompt, slash, entry);
    pendingCaret.current = { text, caret };
    onChange({ prompt: text });
    setSlash(null);
  }

  /** The menu's keys, ahead of the composer-wide shortcuts (⌘↵ still submits). */
  function onPromptKeyDown(
    event: React.KeyboardEvent<HTMLTextAreaElement>,
  ): void {
    if (!slashOpen || event.metaKey || event.ctrlKey || event.altKey) return;
    const entry = slashEntries[activeSlash];
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!slashEntries.length) return;
      event.preventDefault();
      setSlashIndex(
        moveSlashSelection(
          activeSlash,
          slashEntries.length,
          event.key === "ArrowDown" ? 1 : -1,
        ),
      );
    } else if (
      (event.key === "Enter" || event.key === "Tab") &&
      !event.shiftKey &&
      entry
    ) {
      event.preventDefault();
      pickSlash(entry);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setSlashDismissed(true);
    }
  }

  async function submit(action: SubmitAction): Promise<void> {
    if (submitting || submitBlocker(draft, action, prLookup, types)) return;
    setSubmitting(true);
    setError(null);
    try {
      const plan = planSubmit(draft, action, parent, pullRequest, types);
      const core = window.harbormaster.core;
      const task =
        plan.command === "launchTask"
          ? await core.launchTask(plan.input)
          : await core.createTask(plan.input);
      onSubmitted({ action, task });
    } catch (thrown) {
      setError(thrown instanceof Error ? thrown.message : String(thrown));
    } finally {
      setSubmitting(false);
    }
  }

  function closePicker(): void {
    setOpenPicker(null);
    // After the popover's own focus restore, so the prompt wins.
    requestAnimationFrame(() => promptRef.current?.focus());
  }

  function pickerProps(id: PickerId) {
    return {
      open: openPicker === id,
      onOpenChange: (open: boolean) => {
        if (open) setOpenPicker(id);
        else if (openPicker === id) closePicker();
      },
    };
  }

  function openOptions(view: OptionsView): void {
    setOptionsView(view);
    setOpenPicker("options");
  }

  function changeType(type: NewTaskDraft["type"]): void {
    onChange({ type });
    // A Review-type draft starts at its PR field (until a PR is resolved).
    if (isReviewType(type, types) && !pullRequest) {
      requestAnimationFrame(() => prRef.current?.focus());
    } else {
      promptRef.current?.focus();
    }
  }

  function removePullRequest(): void {
    onChange({ prUrl: "", prRole: "" });
    setAttachPr(false);
    requestAnimationFrame(() =>
      (review ? prRef.current : promptRef.current)?.focus(),
    );
  }

  function selectWhere(token: WhereToken): void {
    onChange({ where: token, baseRef: null });
    if (token === WHERE_CLONE) {
      setOpenPicker(null);
      requestAnimationFrame(() => cloneRef.current?.focus());
      return;
    }
    closePicker();
  }

  async function openFolder(): Promise<void> {
    setOpenPicker(null);
    const path = await window.harbormaster.app.pickFolder();
    if (!path) {
      promptRef.current?.focus();
      return;
    }
    try {
      const location = await window.harbormaster.core.addLocation(path);
      const [repos, locs] = await Promise.all([
        window.harbormaster.core.listRepositories(),
        window.harbormaster.core.listLocations(),
      ]);
      setRepositories(repos);
      setLocations(locs);
      onChange({
        where: location.repositoryId
          ? repoWhere(location.repositoryId)
          : folderWhere(location.path),
        baseRef: null,
      });
      setError(null);
    } catch (thrown) {
      setError(thrown instanceof Error ? thrown.message : String(thrown));
    }
    promptRef.current?.focus();
  }

  /** Insert text at the prompt's cursor (replacing the selection), caret after it. */
  function insertAtCursor(text: string): void {
    const element = promptRef.current;
    const value = draft.prompt;
    const start = element?.selectionStart ?? value.length;
    const end = element?.selectionEnd ?? value.length;
    const before = value.slice(0, start);
    const pad = before && !/\s$/.test(before) ? " " : "";
    const next = `${before}${pad}${text}${value.slice(end)}`;
    pendingCaret.current = {
      text: next,
      caret: start + pad.length + text.length,
    };
    onChange({ prompt: next });
  }

  function trackAttachment(text: string): string[] {
    return PASTED_IMAGE.test(text) && !draft.attachments.includes(text)
      ? [...draft.attachments, text]
      : draft.attachments;
  }

  // Paste: files and images go through the same resolver as terminal panes
  // (Finder files -> paths, a clipboard image -> a saved temp PNG's path);
  // plain text keeps the native paste (and its undo).
  async function onPaste(
    event: React.ClipboardEvent<HTMLTextAreaElement>,
  ): Promise<void> {
    const data = event.clipboardData;
    const hasFiles =
      data.files.length > 0 ||
      Array.from(data.types).some(
        (type) => type === "Files" || type.startsWith("image/"),
      );
    if (!hasFiles) return;
    event.preventDefault();
    const text = await window.harbormaster.terminalHost.resolveClipboardPaste();
    if (!text) return;
    const attachments = trackAttachment(text);
    insertAtCursor(text);
    if (attachments !== draft.attachments) onChange({ attachments });
  }

  function onDrop(event: React.DragEvent<HTMLTextAreaElement>): void {
    const files = Array.from(event.dataTransfer.files);
    if (files.length === 0) return;
    event.preventDefault();
    const paths = files
      .map((file) => window.harbormaster.terminalHost.getPathForFile(file))
      .filter(Boolean);
    if (paths.length) insertAtCursor(shellEscapePaths(paths));
  }

  function onKeyDown(event: React.KeyboardEvent): void {
    const mod = event.metaKey || event.ctrlKey;
    if (!mod) return;
    const key = event.key.toLowerCase();
    if (event.key === "Enter") {
      event.preventDefault();
      void submit(event.altKey ? alternate : primary);
    } else if (key === "p" && !event.shiftKey) {
      event.preventDefault();
      setOpenPicker("where");
    } else if (key === "m" && event.shiftKey) {
      event.preventDefault();
      setOpenPicker("model");
    } else if (key === "p" && event.shiftKey) {
      event.preventDefault();
      openOptions("parent");
    }
  }

  const title = submitTitle(draft, pullRequest, types);
  // The title input's placeholder: what an empty title falls back to.
  const derived = submitTitle({ ...draft, title: "" }, pullRequest, types);
  const catalog =
    catalogs.find((entry) => entry.harness === effectiveHarness) ?? catalogs[0];
  const defaultBypass = launchSettings?.bypassPermissions ?? true;
  const blockerNote = error
    ? null
    : primaryBlocker &&
      `${primaryBlocker} to ${ACTION_LABELS[primary].toLowerCase()}`;

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: composer-wide shortcuts (see onKeyDown)
    <div
      data-testid="new-task-composer"
      data-type={draft.type}
      className="h-full flex-1 overflow-y-auto bg-background"
      onKeyDown={onKeyDown}
    >
      <div className="mx-auto flex w-full max-w-[680px] flex-col gap-3 px-6 pb-12 pt-[16vh]">
        <input
          data-testid="new-task-title-input"
          aria-label="Title"
          value={draft.title}
          onChange={(event) => onChange({ title: event.target.value })}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.metaKey && !event.ctrlKey) {
              event.preventDefault();
              promptRef.current?.focus();
            }
          }}
          placeholder={
            derived || (review ? "Untitled review" : "Untitled task")
          }
          className="mb-1 w-full border-0 bg-transparent px-1 text-3xl font-semibold tracking-tight text-foreground placeholder:text-muted-foreground/50 focus-visible:outline-none"
        />
        {showPrField && (
          <PullRequestField
            url={draft.prUrl}
            lookup={prLookup}
            mode={review ? "review" : "task"}
            role={prRole}
            roleOverridden={!!draft.prRole}
            inputRef={prRef}
            autoFocus={review || attachPr}
            onChange={(patch) => onChange(patch)}
            onRemove={removePullRequest}
          />
        )}
        <InputGroup data-testid="new-task-prompt-box">
          <InputGroupTextarea
            ref={promptRef}
            autoFocus={!review}
            data-testid="new-task-prompt-input"
            aria-label="Prompt"
            rows={5}
            value={draft.prompt}
            onChange={(event) => {
              onChange({ prompt: event.target.value });
              setSlashDismissed(false);
              trackSlash(event.target);
            }}
            onSelect={(event) => trackSlash(event.currentTarget)}
            onKeyDown={onPromptKeyDown}
            onFocus={() => setPromptFocused(true)}
            onBlur={() => setPromptFocused(false)}
            aria-autocomplete="list"
            aria-controls={
              slashOpen && slashEntries.length ? slashMenuId : undefined
            }
            aria-activedescendant={
              slashOpen && slashEntries.length
                ? `${slashMenuId}-${activeSlash}`
                : undefined
            }
            onPaste={(event) => void onPaste(event)}
            onDrop={onDrop}
            placeholder={
              review
                ? "What should the review focus on?"
                : chat
                  ? selectedRepo || where.kind === "folder"
                    ? `Ask anything about ${whereLabel(draft.where, options)}\u2026`
                    : "Ask anything\u2026"
                  : "What should the agent do? / for skills and commands; paste screenshots or drop files."
            }
            className="min-h-[132px] text-[13px] leading-relaxed"
          />
          <InputGroupAddon
            align="block-end"
            data-testid="new-task-prompt-footer"
            className="gap-2"
          >
            <TypeSwitch
              value={draft.type}
              types={switchTypes}
              onChange={changeType}
            />
            <div
              data-testid="new-task-submit-group"
              className="ml-auto flex min-w-0 items-center gap-2.5"
            >
              {blockerNote && (
                <span
                  id="new-task-blocker"
                  data-testid="new-task-blocker"
                  className="min-w-0 truncate text-[11px] text-muted-foreground"
                  title={blockerNote}
                >
                  {blockerNote}
                </span>
              )}
              <SubmitSplitButton
                primary={primary}
                alternate={alternate}
                submitting={submitting}
                blockerFor={blockerFor}
                hintFor={hintFor}
                describedBy="new-task-blocker"
                onSubmit={(action) => void submit(action)}
              />
            </div>
          </InputGroupAddon>
          {slashOpen && (
            <SlashCommandMenu
              id={slashMenuId}
              entries={slashEntries}
              activeIndex={activeSlash}
              status={slashStatus}
              onPick={pickSlash}
              onHover={setSlashIndex}
            />
          )}
        </InputGroup>
        <div
          data-testid="new-task-details"
          className="flex flex-wrap items-center gap-1.5 px-0.5"
        >
          {prBound ? (
            <>
              <Chip
                readOnly
                data-testid="new-task-where"
                data-where={
                  pullRequest ? `repo:${pullRequest.repositoryId}` : ""
                }
                label="Repository"
                value={
                  pullRequest
                    ? shortName(pullRequest.repositoryId)
                    : "from the PR"
                }
                title={`Repository: ${pullRequest?.repositoryId ?? "from the PR"} (from the pull request)`}
              />
              <Chip
                readOnly
                data-testid="new-task-base"
                valueTestId="new-task-base-ref"
                label="Base"
                value={pullRequest?.baseRefName ?? "from the PR"}
                title="Base: from the pull request"
                overflowTitle={`Base: ${pullRequest?.baseRefName ?? "from the PR"}`}
              />
            </>
          ) : (
            <>
              <WherePicker
                value={draft.where}
                options={options}
                recents={recents}
                {...pickerProps("where")}
                onSelect={selectWhere}
                onOpenFolder={() => void openFolder()}
              />
              {!chat && selectedRepo && base && (
                <BranchPicker
                  branches={
                    branches?.repositoryId === selectedRepo.id
                      ? branches.list
                      : null
                  }
                  defaultBranch={selectedRepo.defaultBranch}
                  {...(parentBranch ? { parentBranch } : {})}
                  value={base}
                  {...pickerProps("branch")}
                  onSelect={(ref) => {
                    onChange({ baseRef: ref });
                    closePicker();
                  }}
                >
                  <Chip
                    data-testid="new-task-base"
                    valueTestId="new-task-base-ref"
                    label="Base"
                    value={base}
                    overflowTitle={`Base: ${base}`}
                    title="Change the base branch"
                  >
                    <ChevronDown />
                  </Chip>
                </BranchPicker>
              )}
            </>
          )}
          <AgentPicker
            catalogs={catalogs}
            harness={draft.harness}
            defaultHarness={defaultHarness}
            onChange={(harness) =>
              onChange({ harness, model: "", thinking: "" })
            }
          />
          <AgentModelPicker
            catalogs={catalogs}
            harness={effectiveHarness}
            model={draft.model}
            loadError={modelsError}
            open={openPicker === "model"}
            onOpenChange={(open) => {
              // Retry a failed/empty load whenever the picker opens.
              if (open && catalogs.length === 0) loadModels();
              pickerProps("model").onOpenChange(open);
            }}
            onChange={(patch) => {
              // The agent is the agent dropdown's call; the model picker
              // only ever shows (and edits) the effective agent's models.
              // A concrete model pins the agent it belongs to.
              const { harness: _ignored, ...rest } = patch;
              onChange(
                rest.model ? { ...rest, harness: effectiveHarness } : rest,
              );
            }}
          />
          {supportsThinking(catalog, draft.model) && (
            <ThinkingPicker
              catalog={catalog}
              thinking={draft.thinking}
              onChange={(thinking) => onChange({ thinking })}
            />
          )}
          <OptionsPicker
            open={openPicker === "options"}
            view={optionsView}
            onOpenChange={(open) => {
              if (open) setOptionsView("main");
              pickerProps("options").onOpenChange(open);
            }}
            onViewChange={setOptionsView}
            bypass={bypass}
            defaultBypass={defaultBypass}
            onBypassChange={(next) =>
              onChange({
                bypassPermissions: next === defaultBypass ? null : next,
              })
            }
            parent={parent}
            parentCandidates={parentCandidates}
            suggestedParent={suggestedParent}
            onParentChange={(taskId) => {
              onChange({ parentTaskId: taskId, baseRef: null });
              if (taskId) closePicker();
            }}
          />
          {suggestion && (
            <Button
              variant="ghost"
              size="sm"
              data-testid="new-task-review-suggestion"
              title={`Make this a Review task on pull request #${suggestion.number}: it checks out the PR head and the task links to the PR`}
              onClick={() => {
                onChange({
                  type: suggestion.type,
                  prUrl: suggestion.url,
                  prRole: "",
                });
                promptRef.current?.focus();
              }}
              className="px-2"
            >
              <GitPullRequest />
              Review #{suggestion.number} instead
            </Button>
          )}
          {typeFolder(draft.type, types) === "worktree" && !showPrField && (
            <Button
              variant="ghost"
              size="sm"
              data-testid="new-task-attach-pr"
              title="Continue your own pull request: the task works on its head branch"
              onClick={() => setAttachPr(true)}
              className="px-2"
            >
              <GitPullRequest />
              Attach a PR…
            </Button>
          )}
        </div>
        {where.kind === "clone" && !prBound && (
          <Input
            ref={cloneRef}
            data-testid="new-task-clone-url-input"
            aria-label="Clone URL"
            value={draft.cloneUrl}
            onChange={(event) => onChange({ cloneUrl: event.target.value })}
            placeholder="https://github.com/org/repo.git"
            className="text-[13px]"
          />
        )}
        <div className="flex min-h-5 flex-wrap items-center gap-x-2 gap-y-1 px-1 text-[11px] text-muted-foreground">
          {prBound ? (
            pullRequest?.headRefName ? (
              <span
                data-testid="new-task-branch-preview"
                data-readonly="true"
                className="flex items-center gap-1.5 break-all font-mono"
                title={
                  prRole === "reviewer"
                    ? "Checks out the PR head to review it: never pushes or opens a PR"
                    : "Continues the PR on its head branch"
                }
              >
                <GitBranch className="size-3 shrink-0" />
                <span>{pullRequest.headRefName}</span>
                <span className="opacity-60">{"\u2190"}</span>
                <span>{pullRequest.baseRefName}</span>
              </span>
            ) : (
              <span data-testid="new-task-where-hint">
                Repository, base and branch come from the pull request
              </span>
            )
          ) : chat && selectedRepo ? (
            <span data-testid="new-task-where-hint" title={selectedRepo.root}>
              Chats in your {whereLabel(draft.where, options)} checkout: no
              branch or worktree, and any edits land directly in it
            </span>
          ) : selectedRepo && base ? (
            <button
              type="button"
              data-testid="new-task-branch-preview"
              title="Change the base branch"
              onClick={() => setOpenPicker("branch")}
              className="flex items-center gap-1.5 break-all rounded px-1 py-0.5 text-left font-mono hover:bg-accent/60 hover:text-foreground"
            >
              <GitBranch className="size-3 shrink-0" />
              <span>{`${previewSlug(title || "task")}-\u2026`}</span>
              <span className="opacity-60">{"\u2190"}</span>
              <span>{base}</span>
            </button>
          ) : where.kind === "folder" ? (
            <span data-testid="new-task-where-hint">
              Runs in place in {where.path}: no branch or worktree
            </span>
          ) : where.kind === "none" ? (
            <span data-testid="new-task-where-hint">
              No folder: the agent starts in an empty scratch directory
            </span>
          ) : where.kind === "clone" ? (
            <span data-testid="new-task-where-hint">
              {chat
                ? "Cloned into your repositories folder; the chat runs in the clone"
                : "Cloned into your repositories folder, then a new branch + worktree"}
            </span>
          ) : null}
          {error && (
            <span
              className="ml-auto text-status-error"
              data-testid="new-task-error"
              role="alert"
            >
              {error}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
