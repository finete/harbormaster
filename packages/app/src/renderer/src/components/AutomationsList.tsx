// The Automations tab's body (docs/automations.md "UI"; row and degenerate
// states from docs/rules-page.md decisions 2, 4, 9, 11, 12). Top level: one
// tile per type (label, folder setup, stage chips colored by phase,
// automation and task counts), the General section (its automations as
// two-line rows) and the "Not loaded" legacy files with their reason. A
// tile drills into its type: "Starts with" chips, the stage flow (phase
// label under each stage, a behavior note) and the type's own automations
// as the same rows. Degenerate states carry over: automations off (banner +
// Turn on), no files (Restore defaults), only broken files. Purely
// presentational (props in, callbacks out, no window access) so the states
// render under plain vitest (tests/automations-list.test.ts);
// AutomationsView.tsx owns data and selection.
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  FileCode2,
  Workflow,
} from "lucide-react";
import type { JSX } from "react";
import type {
  Automation,
  AutomationFile,
  AutomationsListing,
  AutomationTypeEntry,
} from "../../../preload/api";
import {
  type AutomationKey,
  automationCount,
  automationDot,
  automationKeyString,
  automationsPageState,
  DOT_CLASS,
  DOT_TITLE,
  doChipText,
  generalHeaderSegments,
  lastFiredText,
  legacyReason,
  onChips,
  PHASE_CHIP_CLASS,
  problemLine,
  stageFlow,
  startsWithChips,
  taskCount,
  typeTile,
} from "../lib/automations-format";
import { cn } from "../lib/utils";
import { Button } from "./ui/button";

export const AUTOMATIONS_OFF_BANNER =
  "Automations are turned off. They're loaded but never run.";
export const ONLY_BROKEN_HINT =
  "Nothing is loaded. Fix the problem above and the automations will reload on the next refresh.";
export const NO_AUTOMATIONS_FOLDER_TITLE =
  "The automations folder is not known until its files exist";

export interface AutomationsListProps {
  listing: AutomationsListing;
  /** The drilled-in type's id; `null` = the top level (tiles, General, Not loaded). */
  drill: string | null;
  selected: string | null;
  now: number;
  onSelect: (key: AutomationKey) => void;
  onOpenType: (typeId: string) => void;
  /** Back from a type to the top level. */
  onBack: () => void;
  /** Open an automations file in the default open-in app. */
  onOpenFile: (path: string) => void;
  /** Open the automations folder; absent = its location is unknown (button disabled). */
  onOpenFolder?: (() => void) | undefined;
  /** Write the shipped defaults; absent = not available (button disabled). */
  onRestoreDefaults?: (() => void) | undefined;
  onTurnOn: () => void;
}

export function AutomationsList(props: AutomationsListProps): JSX.Element {
  const { listing } = props;
  const state = automationsPageState(listing);
  const entry = props.drill
    ? listing.types.find((candidate) => candidate.type.id === props.drill)
    : undefined;
  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-y-auto"
      data-testid="automations-list"
      data-state={state}
      data-drill={entry ? entry.type.id : undefined}
    >
      {!listing.enabled && (
        <div
          role="status"
          data-testid="automations-off-banner"
          className="mx-3 mt-3 flex items-center gap-3 rounded-lg border border-status-needsYou/45 bg-status-needsYou/15 px-3 py-2 text-sm text-status-needsYou"
        >
          <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden />
          <span className="flex-1">{AUTOMATIONS_OFF_BANNER}</span>
          <Button
            size="sm"
            variant="secondary"
            data-testid="automations-turn-on"
            onClick={props.onTurnOn}
          >
            Turn on
          </Button>
        </div>
      )}
      <div
        className={cn(
          "flex flex-col gap-4 py-3",
          !listing.enabled && "opacity-60",
        )}
        data-dimmed={!listing.enabled || undefined}
      >
        {state === "no-files" ? (
          <NoFiles {...props} />
        ) : entry ? (
          <TypeDetail entry={entry} {...props} />
        ) : (
          <>
            <Tiles {...props} />
            <GeneralSection {...props} />
            <NotLoaded {...props} />
          </>
        )}
        {state === "only-broken" && !entry && (
          <div
            data-testid="automations-only-broken"
            className="mx-3 flex items-center gap-3 text-sm text-muted-foreground"
          >
            <span className="flex-1">{ONLY_BROKEN_HINT}</span>
            <Button
              size="sm"
              variant="secondary"
              data-testid="automations-only-broken-open"
              disabled={!listing.general.path}
              onClick={() => {
                if (listing.general.path)
                  props.onOpenFile(listing.general.path);
              }}
            >
              <FileCode2 aria-hidden />
              Open in editor
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

function NoFiles({
  onOpenFolder,
  onRestoreDefaults,
}: AutomationsListProps): JSX.Element {
  return (
    <div
      data-testid="automations-empty"
      className="flex flex-col items-center gap-3 px-6 py-16 text-center"
    >
      <Workflow className="h-6 w-6 text-muted-foreground" aria-hidden />
      <p className="text-sm font-medium">No automations files</p>
      <div className="flex items-center gap-2">
        <Button
          size="sm"
          data-testid="automations-restore-defaults"
          disabled={!onRestoreDefaults}
          onClick={onRestoreDefaults}
        >
          Restore defaults
        </Button>
        <Button
          size="sm"
          variant="secondary"
          data-testid="automations-empty-open-folder"
          disabled={!onOpenFolder}
          title={onOpenFolder ? undefined : NO_AUTOMATIONS_FOLDER_TITLE}
          onClick={onOpenFolder}
        >
          Open automations folder
        </Button>
      </div>
    </div>
  );
}

// --- Top level -------------------------------------------------------------

const SECTION_LABEL =
  "mx-3 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground";

function Tiles({ listing, onOpenType }: AutomationsListProps): JSX.Element {
  return (
    <section className="flex flex-col gap-1.5" data-testid="automations-tiles">
      <h2 className={SECTION_LABEL}>Types</h2>
      <div className="mx-3 grid grid-cols-1 gap-2 lg:grid-cols-2">
        {listing.types.map((entry) => (
          <Tile
            key={entry.type.id}
            entry={entry}
            onOpen={() => onOpenType(entry.type.id)}
          />
        ))}
      </div>
    </section>
  );
}

function StageChip({
  label,
  phase,
}: {
  label: string;
  phase: keyof typeof PHASE_CHIP_CLASS;
}): JSX.Element {
  return (
    <span
      data-phase={phase}
      data-testid="automations-stage-chip"
      className={cn(
        "inline-flex items-center whitespace-nowrap rounded-md border px-1.5 py-px text-[11px]",
        PHASE_CHIP_CLASS[phase],
      )}
    >
      {label}
    </span>
  );
}

function Tile({
  entry,
  onOpen,
}: {
  entry: AutomationTypeEntry;
  onOpen: () => void;
}): JSX.Element {
  const tile = typeTile(entry);
  return (
    <button
      type="button"
      data-testid={`automations-tile-${tile.id}`}
      data-broken={tile.broken || undefined}
      onClick={onOpen}
      className="flex flex-col gap-2 rounded-lg border border-border bg-card px-3 py-2.5 text-left outline-none transition-colors duration-[120ms] ease-out hover:border-foreground/20 focus-visible:border-primary"
    >
      <div className="flex items-baseline gap-2">
        <span
          className="min-w-0 flex-1 truncate text-sm font-medium"
          data-testid="automations-tile-label"
        >
          {tile.label}
        </span>
        <span
          className="shrink-0 text-[11px] text-muted-foreground"
          data-testid="automations-tile-folder"
        >
          {tile.folder}
        </span>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-1">
        {tile.stages.map((stage, index) => (
          <span key={stage.id} className="flex items-center gap-1">
            {index > 0 && (
              <ArrowRight
                className="h-3 w-3 shrink-0 text-muted-foreground"
                aria-hidden
              />
            )}
            <StageChip label={stage.label} phase={stage.phase} />
          </span>
        ))}
      </div>
      <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
        <span data-testid="automations-tile-automations">
          {automationCount(tile.automationCount)}
        </span>
        <span aria-hidden>·</span>
        <span data-testid="automations-tile-tasks">
          {taskCount(tile.taskCount)}
        </span>
        {tile.broken && (
          <span
            className="ml-auto font-medium text-status-error"
            data-testid="automations-tile-broken"
          >
            file has problems
          </span>
        )}
      </div>
    </button>
  );
}

function FileHeader({
  file,
  title,
  segments,
}: {
  file: AutomationFile;
  title: string;
  segments: ReadonlyArray<{ text: string; strong?: boolean }>;
}): JSX.Element {
  const broken = file.problems.length > 0;
  return (
    <header
      className={cn(
        "mx-3 flex items-start gap-2 border-l-2 pl-2",
        broken ? "border-status-error" : "border-transparent",
      )}
    >
      <div className="min-w-0 flex-1">
        <div
          className="text-[13px] text-muted-foreground"
          data-testid="automations-file-header"
        >
          <span className="font-medium text-foreground">{title}</span>{" "}
          {segments.map((segment) =>
            segment.strong ? (
              <strong
                key={segment.text}
                className={cn(
                  "font-semibold",
                  broken ? "text-status-error" : "text-foreground",
                )}
              >
                {segment.text}
              </strong>
            ) : (
              <span key={segment.text}>{segment.text}</span>
            ),
          )}
        </div>
        {file.path && (
          <div className="truncate font-mono text-[11px] text-muted-foreground/80">
            {file.path}
          </div>
        )}
        {broken && (
          <ul
            data-testid="automations-file-problems"
            className="mt-1 flex flex-col gap-0.5 font-mono text-[11px] text-status-error"
          >
            {file.problems.map((problem) => (
              <li key={problem}>{problemLine(problem, file.file)}</li>
            ))}
          </ul>
        )}
      </div>
    </header>
  );
}

function Rows({
  file,
  selected,
  now,
  onSelect,
}: {
  file: AutomationFile;
  selected: string | null;
  now: number;
  onSelect: (key: AutomationKey) => void;
}): JSX.Element {
  return (
    <>
      {file.automations.map((automation) => {
        const key = automationKeyString({
          file: automation.file,
          automationId: automation.id,
        });
        return (
          <AutomationRow
            key={key}
            automation={automation}
            rowKey={key}
            selected={selected === key}
            now={now}
            onSelect={() =>
              onSelect({ file: automation.file, automationId: automation.id })
            }
          />
        );
      })}
    </>
  );
}

function GeneralSection({
  listing,
  selected,
  now,
  onSelect,
}: AutomationsListProps): JSX.Element {
  const file = listing.general;
  return (
    <section
      data-testid={`automations-file-${file.file}`}
      data-section="general"
      className="flex flex-col gap-1.5"
    >
      <h2 className={SECTION_LABEL}>General</h2>
      <FileHeader
        file={file}
        title={file.file}
        segments={generalHeaderSegments(file)}
      />
      <Rows file={file} selected={selected} now={now} onSelect={onSelect} />
    </section>
  );
}

function NotLoaded({
  listing,
  onOpenFile,
}: AutomationsListProps): JSX.Element | null {
  if (listing.legacy.length === 0) return null;
  return (
    <section
      data-testid="automations-not-loaded"
      className="flex flex-col gap-1.5"
    >
      <h2 className={SECTION_LABEL}>Not loaded</h2>
      {listing.legacy.map((file) => (
        <div
          key={file.file}
          data-testid={`automations-legacy-${file.file}`}
          className="mx-3 flex items-start gap-3 rounded-lg border border-border bg-card px-3 py-2"
        >
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-medium">{file.file}</div>
            <div
              className="text-[11px] text-muted-foreground"
              data-testid="automations-legacy-reason"
            >
              {legacyReason(file)}
            </div>
          </div>
          <Button
            size="sm"
            variant="secondary"
            disabled={!file.path}
            data-testid="automations-legacy-open"
            onClick={() => {
              if (file.path) onOpenFile(file.path);
            }}
          >
            <FileCode2 aria-hidden />
            Open in editor
          </Button>
        </div>
      ))}
    </section>
  );
}

// --- Drill-in --------------------------------------------------------------

function TypeDetail({
  entry,
  listing,
  selected,
  now,
  onSelect,
  onBack,
}: AutomationsListProps & { entry: AutomationTypeEntry }): JSX.Element {
  const { type, file } = entry;
  const flow = stageFlow(type);
  const starts = startsWithChips(type.id, listing);
  return (
    <section
      data-testid={`automations-type-${type.id}`}
      className="flex flex-col gap-4"
    >
      <div className="mx-3 flex flex-col gap-1">
        <button
          type="button"
          data-testid="automations-back"
          onClick={onBack}
          className="flex items-center gap-1 self-start text-xs text-muted-foreground transition-colors duration-[120ms] ease-out hover:text-primary"
        >
          <ArrowLeft className="h-3 w-3" aria-hidden />
          Automations
        </button>
        <div className="flex items-baseline gap-2">
          <h2
            className="text-base font-semibold"
            data-testid="automations-type-label"
          >
            {type.label}
          </h2>
          <span className="text-xs text-muted-foreground">
            {typeTile(entry).folder} · {taskCount(entry.taskCount)}
          </span>
        </div>
        {type.description && (
          <p className="text-sm text-muted-foreground">{type.description}</p>
        )}
      </div>
      <FileHeader
        file={file}
        title={file.file}
        segments={
          file.problems.length > 0
            ? [
                { text: "· " },
                {
                  text: type.builtIn
                    ? "not loaded, running on the shipped definition"
                    : "not loaded",
                  strong: true,
                },
              ]
            : [{ text: `· ${automationCount(file.automations.length)}` }]
        }
      />
      <section
        className="flex flex-col gap-1.5"
        data-testid="automations-starts-with"
      >
        <h3 className={SECTION_LABEL}>Starts with</h3>
        <div className="mx-3 flex flex-wrap gap-1">
          {starts.map((chip) =>
            chip.kind === "automation" && chip.key ? (
              <button
                type="button"
                key={`${chip.key.file}#${chip.key.automationId}`}
                data-testid="automations-starts-with-chip"
                data-kind="automation"
                onClick={() => chip.key && onSelect(chip.key)}
                className={cn(
                  CHIP,
                  "text-foreground transition-colors duration-[120ms] ease-out hover:border-foreground/30",
                )}
              >
                {chip.label}
              </button>
            ) : (
              <span
                key="new-task"
                data-testid="automations-starts-with-chip"
                data-kind="new-task"
                className={cn(CHIP, "text-foreground")}
              >
                {chip.label}
              </span>
            ),
          )}
        </div>
      </section>
      <section className="flex flex-col gap-1.5" data-testid="automations-flow">
        <h3 className={SECTION_LABEL}>Stages</h3>
        <ol className="mx-3 flex flex-wrap items-start gap-1">
          {flow.map((stage, index) => (
            <li
              key={stage.id}
              data-testid={`automations-flow-stage-${stage.id}`}
              className="flex items-start gap-1"
            >
              {index > 0 && (
                <ArrowRight
                  className="mt-1 h-3 w-3 shrink-0 text-muted-foreground"
                  aria-hidden
                />
              )}
              <div className="flex max-w-[11rem] flex-col gap-0.5">
                <StageChip label={stage.label} phase={stage.phase} />
                <span
                  className="px-0.5 text-[10px] uppercase tracking-wider text-muted-foreground"
                  data-testid="automations-flow-phase"
                >
                  {stage.phaseLabel}
                </span>
                {stage.note && (
                  <span
                    className="px-0.5 text-[11px] text-muted-foreground"
                    data-testid="automations-flow-note"
                  >
                    {stage.note}
                  </span>
                )}
              </div>
            </li>
          ))}
        </ol>
      </section>
      <section
        className="flex flex-col gap-1.5"
        data-testid={`automations-file-${file.file}`}
      >
        <h3 className={SECTION_LABEL}>Automations</h3>
        {file.automations.length === 0 && (
          <p
            className="mx-3 text-sm text-muted-foreground"
            data-testid="automations-type-empty"
          >
            No automations in this type.
          </p>
        )}
        <Rows file={file} selected={selected} now={now} onSelect={onSelect} />
      </section>
    </section>
  );
}

// --- Rows ------------------------------------------------------------------

const CHIP =
  "inline-flex max-w-[16rem] items-center truncate rounded-md border border-border bg-muted px-1.5 py-px font-mono text-[11px] text-muted-foreground";

function AutomationRow({
  automation,
  rowKey,
  selected,
  now,
  onSelect,
}: {
  automation: Automation;
  rowKey: string;
  selected: boolean;
  now: number;
  onSelect: () => void;
}): JSX.Element {
  const dot = automationDot(automation.activity);
  const on = onChips(automation.on);
  return (
    // biome-ignore lint/a11y/useSemanticElements: a block-level div keeps the two-line row layout (matches the inbox rows).
    <div
      role="button"
      tabIndex={-1}
      data-testid={`automation-row-${rowKey}`}
      data-automation-key={rowKey}
      data-selected={selected || undefined}
      aria-pressed={selected}
      onClick={onSelect}
      onKeyDown={() => {}}
      className={cn(
        "relative mx-3 flex cursor-default flex-col gap-1 rounded-lg border border-border bg-card px-3 py-2 outline-none transition-colors duration-[120ms] ease-out hover:border-foreground/20",
        selected && "border-primary hover:border-primary",
      )}
    >
      <div className="flex items-center gap-2">
        <span
          data-testid="automation-dot"
          data-dot={dot}
          title={DOT_TITLE[dot]}
          className={cn("h-2 w-2 shrink-0 rounded-full", DOT_CLASS[dot])}
        />
        <span
          className="min-w-0 flex-1 truncate text-sm"
          data-testid="automation-label"
        >
          {automation.label}
        </span>
        <span
          className="shrink-0 text-[11px] text-muted-foreground"
          title={automation.activity?.lastAt}
          data-testid="automation-last-fired"
        >
          {lastFiredText(automation.activity, now)}
        </span>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-1">
        {on.shown.map((glob) => (
          <span key={glob} className={CHIP} title={glob}>
            {glob}
          </span>
        ))}
        {on.more > 0 && (
          <span className={CHIP} title={automation.on.slice(2).join("\n")}>
            +{on.more}
          </span>
        )}
        <ArrowRight
          className="h-3 w-3 shrink-0 text-muted-foreground"
          aria-hidden
        />
        {automation.do.map((spec, index) => (
          <span
            // biome-ignore lint/suspicious/noArrayIndexKey: actions are positional.
            key={index}
            className={cn(CHIP, "text-foreground")}
            data-testid="automation-do-chip"
          >
            {doChipText(spec)}
          </span>
        ))}
      </div>
    </div>
  );
}
