import { History, Loader2 } from "lucide-react";
import type { JSX, KeyboardEvent } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ResumableSession,
  ResumableSessionListing,
} from "../../../preload/api";
import { requestConfirm } from "../confirm";
import { harnessLabelFrom, useHarnessDescriptors } from "../lib/harnesses";
import { moveHereQuestion } from "../lib/import-list";
import {
  announceResumed,
  closeResumeDialog,
  subscribeResumeDialog,
} from "../lib/resume-dialog";
import {
  filterResumable,
  isMuted,
  moveActive,
  resumeKey,
  resumeRowState,
} from "../lib/resume-list";
import { relativeTime } from "../lib/time-format";
import { useNow } from "../lib/use-now";
import { cn } from "../lib/utils";
import { describeThrown } from "../toast";
import { Button } from "./ui/button";
import { Dialog } from "./ui/dialog";

/** Hosts the Resume… picker (opened from "+ New task ▾"). */
export function ResumeDialogHost(): JSX.Element | null {
  const [open, setOpen] = useState(false);
  useEffect(() => subscribeResumeDialog(setOpen), []);
  if (!open) return null;
  return <ResumeDialog />;
}

function ago(iso: string, now: number): string {
  const text = relativeTime(iso, now);
  return text === "now" || text === "" ? "just now" : `${text} ago`;
}

/**
 * A /resume-style picker over every recent conversation (docs/import.md R4):
 * search, newest first, ↑/↓ + Enter, Esc. Picking creates (or finds) the
 * task and the app opens and focuses it.
 */
function ResumeDialog(): JSX.Element {
  const now = useNow();
  const descriptors = useHarnessDescriptors();
  const labelOf = useCallback(
    (harness: string) => harnessLabelFrom(descriptors, harness),
    [descriptors],
  );
  const [listing, setListing] = useState<ResumableSessionListing>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [query, setQuery] = useState("");
  const [includeOlder, setIncludeOlder] = useState(false);
  const [active, setActive] = useState(0);
  // The row a call is running for, and why a row was refused.
  const [busy, setBusy] = useState<{ key: string; moving: boolean }>();
  const [refusals, setRefusals] = useState<Record<string, string>>({});
  const request = useRef(0);
  const busyRef = useRef(busy);
  busyRef.current = busy;

  const load = useCallback(async (older: boolean): Promise<void> => {
    const mine = ++request.current;
    setLoading(true);
    try {
      const next = await window.harbormaster.core.listResumableSessions(
        older ? { includeOlder: true } : undefined,
      );
      if (mine !== request.current) return;
      setListing(next);
      setError(undefined);
    } catch (thrown) {
      if (mine !== request.current) return;
      setError(describeThrown(thrown));
    } finally {
      if (mine === request.current) setLoading(false);
    }
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the first listing only; "Show older" re-lists explicitly.
  useEffect(() => {
    void load(false);
    return () => {
      request.current += 1;
    };
  }, []);

  const rows = useMemo(
    () => (listing ? filterResumable(listing.sessions, query, labelOf) : []),
    [listing, query, labelOf],
  );
  const activeIndex = Math.min(active, Math.max(rows.length - 1, 0));

  async function pick(
    session: ResumableSession,
    how: { fork?: boolean; moveHere?: boolean } = {},
  ): Promise<void> {
    if (busyRef.current) return;
    const key = resumeKey(session);
    const state = resumeRowState(session);
    if (state === "running" && !how.fork && !how.moveHere) return;
    if (how.moveHere && !(await requestConfirm(moveHereQuestion(session))))
      return;
    setRefusals((all) => {
      const { [key]: _gone, ...rest } = all;
      return rest;
    });
    setBusy({ key, moving: how.moveHere === true });
    try {
      const result = await window.harbormaster.core.resumeSession({
        candidateId: session.candidateId,
        sessionId: session.sessionId,
        ...(how.fork ? { fork: true } : {}),
        ...(how.moveHere ? { moveHere: true } : {}),
        ...(includeOlder ? { includeOlder: true } : {}),
      });
      if (result.status === "refused") {
        setRefusals((all) => ({
          ...all,
          [key]: result.detail ?? `Couldn't resume this (${result.reason}).`,
        }));
        return;
      }
      closeResumeDialog();
      announceResumed(result.taskId);
    } catch (thrown) {
      setRefusals((all) => ({ ...all, [key]: describeThrown(thrown) }));
    } finally {
      setBusy(undefined);
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setActive(
        moveActive(
          activeIndex,
          event.key === "ArrowDown" ? 1 : -1,
          rows.length,
        ),
      );
    } else if (event.key === "Enter") {
      const target = event.target as HTMLElement;
      if (target.tagName === "BUTTON") return;
      const session = rows[activeIndex];
      if (!session) return;
      event.preventDefault();
      void pick(session);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) closeResumeDialog();
      }}
      title="Resume a conversation"
      testId="resume-dialog"
      className="flex max-h-[80vh] w-[760px] max-w-[92vw] flex-col"
    >
      {/* biome-ignore lint/a11y/noStaticElementInteractions: key boundary (↑/↓/Enter) for the search box and rows inside. */}
      <div className="flex min-h-0 flex-1 flex-col gap-2" onKeyDown={onKeyDown}>
        <input
          type="text"
          data-testid="resume-search"
          aria-label="Search conversations"
          placeholder="Search by title, folder or agent"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(0);
          }}
          className="w-full rounded-md border border-input bg-transparent px-2 py-1.5 text-sm focus-visible:border-primary focus-visible:outline-none"
        />
        <div
          role="listbox"
          aria-label="Conversations"
          className="min-h-0 flex-1 overflow-y-auto"
        >
          {!listing && loading && (
            <p
              data-testid="resume-loading"
              className="flex items-center gap-2 px-2 py-3 text-sm text-muted-foreground"
            >
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
              Looking for recent conversations…
            </p>
          )}
          {error && (
            <p
              data-testid="resume-error"
              className="px-2 py-3 text-sm text-destructive"
            >
              Could not read your conversations: {error}
            </p>
          )}
          {listing && rows.length === 0 && (
            <p
              data-testid="resume-empty"
              className="px-2 py-3 text-sm text-muted-foreground"
            >
              No recent conversations found
            </p>
          )}
          {rows.map((session, index) => (
            <ResumeRow
              key={resumeKey(session)}
              session={session}
              active={index === activeIndex}
              busy={busy?.key === resumeKey(session) ? busy : undefined}
              disabled={busy !== undefined}
              refusal={refusals[resumeKey(session)]}
              agentLabel={labelOf(session.harness)}
              now={now}
              onHover={() => setActive(index)}
              onPick={(how) => void pick(session, how)}
            />
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border px-2 pt-2 text-xs text-muted-foreground">
          <label className="inline-flex items-center gap-1.5">
            <input
              type="checkbox"
              data-testid="resume-show-older"
              className="h-3.5 w-3.5 accent-primary"
              checked={includeOlder}
              onChange={(event) => {
                setIncludeOlder(event.target.checked);
                void load(event.target.checked);
              }}
            />
            Show older
          </label>
          {loading && listing && (
            <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
          )}
          <span className="ml-auto">
            ↑/↓ to choose · Enter to resume · Esc to close
          </span>
          <Button
            size="sm"
            variant="secondary"
            data-testid="resume-close"
            onClick={closeResumeDialog}
          >
            Close
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

function ResumeRow({
  session,
  active,
  busy,
  disabled,
  refusal,
  agentLabel,
  now,
  onHover,
  onPick,
}: {
  session: ResumableSession;
  active: boolean;
  busy: { moving: boolean } | undefined;
  disabled: boolean;
  refusal: string | undefined;
  agentLabel: string;
  now: number;
  onHover: () => void;
  onPick: (how?: { fork?: boolean; moveHere?: boolean }) => void;
}): JSX.Element {
  const state = resumeRowState(session);
  const muted = isMuted(session);
  const words = agentLabel.split(/\s+/).filter(Boolean);
  const initials =
    words.length > 1
      ? words
          .slice(0, 2)
          .map((word) => word[0])
          .join("")
      : agentLabel.slice(0, 2);
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the search box owns the keyboard (↑/↓/Enter), rows are a pointer shortcut.
    <div
      role="option"
      aria-selected={active}
      tabIndex={-1}
      data-testid="resume-row"
      data-session-id={session.sessionId}
      data-state={state}
      data-active={active ? "true" : "false"}
      onMouseEnter={onHover}
      onClick={(event) => {
        if ((event.target as HTMLElement).closest("button")) return;
        onPick();
      }}
      className={cn(
        "flex items-start gap-2.5 rounded-md px-2 py-1.5",
        active && "bg-accent",
        state === "running" ? "cursor-default opacity-70" : "cursor-pointer",
        muted && "opacity-60",
      )}
    >
      <span
        data-testid="resume-agent-icon"
        data-harness={session.harness}
        title={agentLabel}
        className="mt-0.5 flex h-5 w-6 shrink-0 items-center justify-center rounded border border-border bg-muted text-[10px] font-semibold uppercase text-muted-foreground"
      >
        {initials}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span
            data-testid="resume-title"
            className="min-w-0 flex-1 truncate text-sm font-medium text-foreground"
          >
            {session.displayTitle}
          </span>
          {state === "on-board" && (
            <span
              data-testid="resume-open-task"
              className="inline-flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground"
            >
              <History className="h-3 w-3" aria-hidden />
              Open task
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
          <span className="font-mono">
            {session.groupLabel}
            {session.branch ? ` · ${session.branch}` : ""}
          </span>
          <span>{ago(session.lastActiveAt, now)}</span>
          <span>
            {session.userPrompts}{" "}
            {session.userPrompts === 1 ? "prompt" : "prompts"}
          </span>
        </div>
        {state === "running" && session.running && (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 pt-0.5 text-xs text-muted-foreground">
            <span data-testid="resume-running-message">
              {session.running.message}
            </span>
            {session.moveHere &&
              (busy?.moving ? (
                <span
                  data-testid="resume-moving"
                  className="inline-flex items-center gap-1"
                >
                  <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
                  Closing the herdr pane…
                </span>
              ) : (
                <Button
                  size="sm"
                  variant="secondary"
                  data-testid="resume-move"
                  disabled={disabled}
                  title="Close the herdr pane and continue the conversation here"
                  onClick={() => onPick({ moveHere: true })}
                >
                  Move here
                </Button>
              ))}
            {session.canFork && (
              <Button
                size="sm"
                variant="secondary"
                data-testid="resume-fork"
                disabled={disabled}
                title="Continue a copy of the conversation; the running one is left alone"
                onClick={() => onPick({ fork: true })}
              >
                Fork instead
              </Button>
            )}
          </div>
        )}
        {refusal && (
          <p
            data-testid="resume-refused"
            className="pt-0.5 text-xs text-destructive"
          >
            {refusal}
          </p>
        )}
      </div>
    </div>
  );
}
