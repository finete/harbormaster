import { ArrowUpCircle, Check, Copy, Loader2, RotateCw, X } from "lucide-react";
import { type JSX, useEffect, useState } from "react";
import type { InstalledUpdate, UpdateInfo } from "../../../preload/api";
import { midTurnRestartWarning } from "../../../shared/mid-turn";
import { usePresenceMap } from "../core-client";

/** Dismissing hides the banner for that version only; a newer release shows again. */
const DISMISSED_KEY = "harbormaster.update.dismissedVersion";

function readDismissed(): string | null {
  try {
    return window.localStorage.getItem(DISMISSED_KEY);
  } catch {
    return null;
  }
}

type InstallState =
  | { phase: "idle" }
  | { phase: "confirming" }
  | { phase: "installing" }
  | { phase: "failed"; error: string };

/**
 * "New version available" card (release plan, "Build and distribution"),
 * floating bottom-right above the toast stack like Cursor's. Main's update
 * check (main/update-check.ts) compares the latest GitHub release with the
 * running version; the app is installed and upgraded only through the
 * Homebrew cask, so "Install and restart" has main run the cask upgrade and
 * relaunch (main/update-install.ts). It asks first while an agent is
 * mid-turn, since restarting interrupts it; a failed install shows brew's
 * error and the command to run by hand. Closing it hides it for that
 * version only; a newer release shows again. Renders nothing otherwise.
 *
 * Once the app on disk has been replaced outside the card (the upgrade ran
 * in a terminal), the same card offers a restart instead: this window keeps
 * working, but this process can no longer load a new one.
 */
export function UpdateBanner(): JSX.Element | null {
  const [update, setUpdate] = useState<UpdateInfo | null>(null);
  const [installed, setInstalled] = useState<InstalledUpdate | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(readDismissed);
  const [installedDismissed, setInstalledDismissed] = useState(false);
  const [install, setInstall] = useState<InstallState>({ phase: "idle" });

  useEffect(() => {
    let alive = true;
    void window.harbormaster.app
      .getUpdate()
      .then((latest) => {
        if (alive && latest) setUpdate(latest);
      })
      .catch(() => {});
    void window.harbormaster.app
      .getInstalledUpdate()
      .then((next) => {
        if (alive && next) setInstalled(next);
      })
      .catch(() => {});
    const unsubscribe = window.harbormaster.app.onUpdateAvailable((next) => {
      setUpdate(next);
      setInstall((current) =>
        current.phase === "installing" ? current : { phase: "idle" },
      );
    });
    const unsubscribeInstalled = window.harbormaster.app.onInstalledUpdate(
      (next) => setInstalled(next),
    );
    return () => {
      alive = false;
      unsubscribe();
      unsubscribeInstalled();
    };
  }, []);

  const installing = install.phase === "installing";
  if (installed && !installing) {
    if (installedDismissed) return null;
    return (
      <RestartCard
        installed={installed}
        onDismiss={() => setInstalledDismissed(true)}
      />
    );
  }
  if (!update || (dismissed === update.version && !installing)) return null;

  const dismiss = (): void => {
    try {
      window.localStorage.setItem(DISMISSED_KEY, update.version);
    } catch {}
    setDismissed(update.version);
  };

  return (
    <UpdateCard
      update={update}
      install={install}
      setInstall={setInstall}
      onDismiss={dismiss}
    />
  );
}

function UpdateCard({
  update,
  install,
  setInstall,
  onDismiss,
}: {
  update: UpdateInfo;
  install: InstallState;
  setInstall: (state: InstallState) => void;
  onDismiss: () => void;
}): JSX.Element {
  const presence = usePresenceMap();
  const midTurn = Object.values(presence).filter(
    (badge) => badge.runningTurn,
  ).length;
  const [copied, setCopied] = useState(false);

  const start = (): void => {
    setInstall({ phase: "installing" });
    void window.harbormaster.app.installUpdate().then(
      (result) => {
        if (!result.ok) setInstall({ phase: "failed", error: result.error });
      },
      (error: unknown) =>
        setInstall({
          phase: "failed",
          error: error instanceof Error ? error.message : String(error),
        }),
    );
  };
  const copy = (): void => {
    void window.harbormaster.app.copyText(update.command).then(() => {
      setCopied(true);
    });
  };

  const asking = install.phase === "confirming" && midTurn > 0;
  const title =
    install.phase === "installing"
      ? "Installing update"
      : install.phase === "failed"
        ? "Update didn't install"
        : "New version available";
  const detail =
    install.phase === "installing"
      ? `Installing Harbormaster v${update.version} with Homebrew; the app restarts when it's done.`
      : install.phase === "failed"
        ? `${install.error} You can run the upgrade yourself:`
        : asking
          ? midTurnRestartWarning(midTurn)
          : `Harbormaster v${update.version} is available. Installing it restarts the app and stops running agents.`;

  return (
    <div
      data-testid="update-banner"
      data-version={update.version}
      data-phase={install.phase}
      role="status"
      className="pointer-events-auto w-80 self-end rounded-lg border border-border bg-card p-3 text-sm text-foreground shadow-lg"
    >
      <div className="flex items-start gap-2">
        <ArrowUpCircle className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
        <div className="min-w-0 flex-1">
          <p className="font-medium">{title}</p>
          <p
            data-testid="update-banner-detail"
            className="mt-0.5 break-words text-xs text-muted-foreground"
          >
            {detail}
          </p>
        </div>
        {install.phase !== "installing" && (
          <button
            type="button"
            data-testid="update-banner-dismiss"
            onClick={onDismiss}
            title="Close"
            aria-label="Close"
            className="shrink-0 rounded p-0.5 text-muted-foreground transition-colors duration-[120ms] ease-out hover:bg-accent hover:text-foreground"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
      {install.phase === "failed" && (
        <div className="mt-2 flex items-center gap-1.5">
          <code
            data-testid="update-banner-command"
            className="min-w-0 flex-1 truncate rounded border border-border bg-muted px-2 py-1 font-mono text-xs"
            title={update.command}
          >
            {update.command}
          </code>
          <button
            type="button"
            data-testid="update-banner-copy"
            onClick={copy}
            title="Copy the upgrade command"
            className="inline-flex shrink-0 items-center gap-1 rounded border border-border px-2 py-1 text-xs text-muted-foreground transition-colors duration-[120ms] ease-out hover:bg-accent hover:text-foreground"
          >
            {copied ? (
              <Check className="h-3.5 w-3.5" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
      )}
      <div className="mt-2 flex justify-end gap-1.5">
        {asking ? (
          <>
            <button
              type="button"
              data-testid="update-banner-cancel"
              onClick={() => setInstall({ phase: "idle" })}
              className="inline-flex shrink-0 items-center rounded border border-border px-2 py-1 text-xs text-muted-foreground transition-colors duration-[120ms] ease-out hover:bg-accent hover:text-foreground"
            >
              Cancel
            </button>
            <button
              type="button"
              data-testid="update-banner-confirm"
              onClick={start}
              className="inline-flex shrink-0 items-center gap-1 rounded bg-status-error px-2 py-1 text-xs text-background transition-colors duration-[120ms] ease-out hover:bg-status-error/90"
            >
              <RotateCw className="h-3.5 w-3.5" />
              Install anyway
            </button>
          </>
        ) : (
          <button
            type="button"
            data-testid="update-banner-install"
            disabled={install.phase === "installing"}
            onClick={() =>
              midTurn > 0 ? setInstall({ phase: "confirming" }) : start()
            }
            className="inline-flex shrink-0 items-center gap-1 rounded bg-primary px-2 py-1 text-xs text-primary-foreground transition-colors duration-[120ms] ease-out hover:bg-primary/90 disabled:opacity-60 disabled:hover:bg-primary"
          >
            {install.phase === "installing" ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RotateCw className="h-3.5 w-3.5" />
            )}
            {install.phase === "installing"
              ? "Installing…"
              : install.phase === "failed"
                ? "Try again"
                : "Install and restart"}
          </button>
        )}
      </div>
    </div>
  );
}

function restartCardText(installed: InstalledUpdate): {
  title: string;
  detail: string;
} {
  if (installed.version === installed.runningVersion) {
    return {
      title: "Restart to finish reinstalling",
      detail: "Harbormaster was reinstalled; restart to keep things working.",
    };
  }
  return {
    title: "Restart to finish updating",
    detail: installed.version
      ? `Harbormaster v${installed.version} is installed; this window is still v${installed.runningVersion}.`
      : `A new Harbormaster is installed; this window is still v${installed.runningVersion}.`,
  };
}

function RestartCard({
  installed,
  onDismiss,
}: {
  installed: InstalledUpdate;
  onDismiss: () => void;
}): JSX.Element {
  const presence = usePresenceMap();
  const midTurn = Object.values(presence).filter(
    (badge) => badge.runningTurn,
  ).length;
  const [confirming, setConfirming] = useState(false);
  const { title, detail } = restartCardText(installed);
  const restart = (): void => void window.harbormaster.app.restartToUpdate();
  const asking = confirming && midTurn > 0;
  return (
    <div
      data-testid="restart-banner"
      data-version={installed.version ?? ""}
      role="status"
      className="pointer-events-auto w-80 self-end rounded-lg border border-border bg-card p-3 text-sm text-foreground shadow-lg"
    >
      <div className="flex items-start gap-2">
        <ArrowUpCircle className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
        <div className="min-w-0 flex-1">
          <p className="font-medium">{title}</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {asking
              ? midTurnRestartWarning(midTurn)
              : `${detail} Restarting stops running agents.`}
          </p>
        </div>
        <button
          type="button"
          data-testid="restart-banner-dismiss"
          onClick={onDismiss}
          title="Close"
          aria-label="Close"
          className="shrink-0 rounded p-0.5 text-muted-foreground transition-colors duration-[120ms] ease-out hover:bg-accent hover:text-foreground"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      <div className="mt-2 flex justify-end gap-1.5">
        {asking ? (
          <>
            <button
              type="button"
              data-testid="restart-banner-cancel"
              onClick={() => setConfirming(false)}
              className="inline-flex shrink-0 items-center rounded border border-border px-2 py-1 text-xs text-muted-foreground transition-colors duration-[120ms] ease-out hover:bg-accent hover:text-foreground"
            >
              Cancel
            </button>
            <button
              type="button"
              data-testid="restart-banner-confirm"
              onClick={restart}
              className="inline-flex shrink-0 items-center gap-1 rounded bg-status-error px-2 py-1 text-xs text-background transition-colors duration-[120ms] ease-out hover:bg-status-error/90"
            >
              <RotateCw className="h-3.5 w-3.5" />
              Restart anyway
            </button>
          </>
        ) : (
          <button
            type="button"
            data-testid="restart-banner-restart"
            onClick={() => (midTurn > 0 ? setConfirming(true) : restart())}
            className="inline-flex shrink-0 items-center gap-1 rounded bg-primary px-2 py-1 text-xs text-primary-foreground transition-colors duration-[120ms] ease-out hover:bg-primary/90"
          >
            <RotateCw className="h-3.5 w-3.5" />
            Restart
          </button>
        )}
      </div>
    </div>
  );
}
