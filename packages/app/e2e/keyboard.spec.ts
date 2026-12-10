// Keyboard-layer e2e lane: board navigation (arrow keys + Enter), the
// TUI-style single-key shortcuts (n/x/d/r/s/g/a/Escape; r opens the Move to…
// picker with the suggested next stage preselected), the pi-home-style key
// legend, kbd hint chips on the Board/New task buttons, and the guard that
// keeps every shortcut out of the way while a dialog is open, the
// terminal is focused or focus sits in the sidebar beside the board (see
// lib/keyboard-guard.ts, lib/board-selection.ts).
// Real @harbormaster/core against a scratch (repository-less) state dir —
// same no-fixture pattern as e2e/smoke.spec.ts — since every scenario here
// only needs repository-less tasks (Start on a repo-less backlog task
// degrades to a plain move, same as a drag; see core-manager.ts's
// the Start path).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type ElectronApplication,
  _electron as electron,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";
import { chooseWhere, submitAs } from "./composer";

const mainEntry = path.join(__dirname, "..", "out", "main", "index.js");

let app: ElectronApplication;
let window: Page;
let stateDir: string;

const mainProcessErrors: string[] = [];

function watchForMainProcessErrors(electronApp: ElectronApplication): void {
  const child = electronApp.process();
  const onChunk = (chunk: Buffer): void => {
    const text = chunk.toString();
    if (/\[main] uncaughtException/i.test(text)) {
      mainProcessErrors.push(text.trim());
    }
  };
  child.stdout?.on("data", onChunk);
  child.stderr?.on("data", onChunk);
}

function assertNoMainProcessErrors(): void {
  expect(
    mainProcessErrors,
    `main process reported uncaught exception(s):\n${mainProcessErrors.join("\n---\n")}`,
  ).toEqual([]);
}

function cardLocator(title: string): Locator {
  return window.locator('[data-testid^="card-"]').filter({ hasText: title });
}

async function createBacklogTask(title: string): Promise<void> {
  await window.getByTestId("board-new-task-button").click();
  await expect(window.getByTestId("new-task-composer")).toBeVisible();
  await window.getByTestId("new-task-title-input").fill(title);
  await chooseWhere(window, "none");
  await submitAs(window, "park");
  await expect(window.getByTestId("new-task-composer")).toHaveCount(0);
  // Creating leaves the board for the workspace view (one create path);
  // come back so the next card / the tests find the board on screen.
  await window.getByTestId("board-button").click();
  await expect(window.getByTestId("board-view")).toBeVisible();
}

async function selectedCard(): Promise<Locator> {
  return window.locator('[data-testid^="card-"][data-selected="true"]');
}

test.beforeAll(async () => {
  stateDir = mkdtempSync(path.join(tmpdir(), "harbormaster-e2e-keyboard-"));
  app = await electron.launch({
    args: [mainEntry],
    env: {
      ...process.env,
      HARBORMASTER_STATE_DIR: stateDir,
      HARBORMASTER_USER_DATA_DIR: path.join(stateDir, "electron-profile"),
      HARBORMASTER_WINDOW_OFFSCREEN: "1",
    },
  });
  watchForMainProcessErrors(app);
  window = await app.firstWindow();
  await window.waitForLoadState("domcontentloaded");
  await window.getByTestId("board-button").click();
  await expect(window.getByTestId("board-view")).toBeVisible();

  // Three backlog cards, in creation order (board-grouping keeps a single
  // repo-less "scratch" group, task order preserved), so navigation/row
  // movement has more than one card to move across.
  await createBacklogTask("Keyboard Alpha");
  await createBacklogTask("Keyboard Beta");
  await createBacklogTask("Keyboard Gamma");
});

test.afterAll(async () => {
  await app.close();
  assertNoMainProcessErrors();
  rmSync(stateDir, { recursive: true, force: true });
});

test.afterEach(() => {
  assertNoMainProcessErrors();
});

test("the key legend renders as a floating card on the board view", async () => {
  const legend = window.getByTestId("board-key-legend");
  await expect(legend).toBeVisible();
  await expect(legend).toContainText("Open");
  await expect(legend).toContainText("New");
  await expect(legend).toContainText("Done");
  await expect(legend).toContainText("Move to…");
  await expect(legend).toContainText("Drop");
  // The workflow keys are verbs; no stage is a key of its own.
  await expect(legend).not.toContainText("Review");
  await expect(legend).toContainText("Start");
  await expect(legend).toContainText("Refresh");
  await expect(legend).toContainText("Archive");
  await expect(legend).toContainText("Show archived");
  await expect(legend).toContainText("Navigate");
  await expect(legend).toContainText("Workspace");
});

test("kbd hint chips are visible on the Board and New task buttons", async () => {
  await expect(
    window.getByTestId("board-new-task-button").locator("kbd"),
  ).toBeVisible();
  // Sidebar nav rows reveal their shortcut on hover (Claude/Codex style).
  await window.getByTestId("board-button").hover();
  await expect(window.getByTestId("board-button").locator("kbd")).toBeVisible();
});

test("selection starts on the first card and arrow keys move it", async () => {
  await expect(cardLocator("Keyboard Alpha")).toHaveAttribute(
    "data-selected",
    "true",
  );

  await window.keyboard.press("ArrowDown");
  await expect(cardLocator("Keyboard Beta")).toHaveAttribute(
    "data-selected",
    "true",
  );

  await window.keyboard.press("ArrowDown");
  await expect(cardLocator("Keyboard Gamma")).toHaveAttribute(
    "data-selected",
    "true",
  );

  // Clamped at the bottom of the column.
  await window.keyboard.press("ArrowDown");
  await expect(cardLocator("Keyboard Gamma")).toHaveAttribute(
    "data-selected",
    "true",
  );

  await window.keyboard.press("ArrowUp");
  await expect(cardLocator("Keyboard Beta")).toHaveAttribute(
    "data-selected",
    "true",
  );
});

test('"/" filters the board: only matching cards stay, the selection follows, Esc clears then leaves', async () => {
  await window.keyboard.press("/");
  const filter = window.getByTestId("board-filter");
  await expect(filter).toBeFocused();
  // Typed letters are shortcut keys too: they land in the field only.
  await filter.pressSequentially("gamma");
  await expect(cardLocator("Keyboard Alpha")).toHaveCount(0);
  await expect(cardLocator("Keyboard Beta")).toHaveCount(0);
  await expect(cardLocator("Keyboard Gamma")).toHaveAttribute(
    "data-selected",
    "true",
  );
  await filter.fill("no such task");
  await expect(window.getByTestId("board-filter-empty")).toBeVisible();

  await window.keyboard.press("Escape");
  await expect(filter).toHaveValue("");
  await expect(filter).toBeFocused();
  await expect(cardLocator("Keyboard Alpha")).toBeVisible();
  await window.keyboard.press("Escape");
  await expect(filter).not.toBeFocused();
  await expect(window.getByTestId("board-view")).toBeVisible();

  // No card matched a moment ago, so the selection restarts at the first
  // card; step back to where the previous test left it (Beta).
  await expect(cardLocator("Keyboard Alpha")).toHaveAttribute(
    "data-selected",
    "true",
  );
  await window.keyboard.press("ArrowDown");
  await expect(cardLocator("Keyboard Beta")).toHaveAttribute(
    "data-selected",
    "true",
  );
});

test("Enter opens the selected task's workspace", async () => {
  const taskId = await cardLocator("Keyboard Beta").getAttribute("data-testid");
  if (!taskId) throw new Error("card missing data-testid");

  await window.keyboard.press("Enter");
  await expect(window.getByTestId("workspace-view")).toBeVisible();
  await expect(
    window.getByTestId(taskId.replace("card-", "task-workspace-")),
  ).toBeVisible();

  await window.getByTestId("board-button").click();
  await expect(window.getByTestId("board-view")).toBeVisible();
});

test("keys aimed at the sidebar beside the board never drive the board", async () => {
  await window.keyboard.press("ArrowUp");
  await expect(cardLocator("Keyboard Alpha")).toHaveAttribute(
    "data-selected",
    "true",
  );

  await window.getByTestId("sidebar-resize-handle").focus();
  await window.keyboard.press("ArrowDown");
  const inboxRow = window.getByTestId("inbox-button");
  await inboxRow.focus();
  await window.keyboard.press("Enter");
  await expect(window.getByTestId("inbox-view")).toBeVisible();

  await inboxRow.click();
  await expect(window.getByTestId("board-view")).toBeVisible();
  await expect(cardLocator("Keyboard Alpha")).toHaveAttribute(
    "data-selected",
    "true",
  );
});

test('"n" opens the new-task draft composer, and typing inside it does not also trigger single-key shortcuts', async () => {
  await window.keyboard.press("n");
  // Leaves the board for the workspace view, with the draft row + composer.
  await expect(window.getByTestId("workspace-view")).toBeVisible();
  await expect(window.getByTestId("sidebar-draft-row")).toBeVisible();
  await expect(window.getByTestId("new-task-composer")).toBeVisible();

  // Typing a title full of shortcut letters (n/x/r/s/g/a) must only land in
  // the input — none of them should move selection, toggle archived, etc.
  const beforeSelected = await (await selectedCard()).getAttribute(
    "data-testid",
  );
  await window.getByTestId("new-task-title-input").fill("xrsga nav test");
  await expect(window.getByTestId("new-task-title-input")).toHaveValue(
    "xrsga nav test",
  );
  const afterSelected = await (await selectedCard()).getAttribute(
    "data-testid",
  );
  expect(afterSelected).toBe(beforeSelected);

  // Discard the (non-empty) draft: closing asks for confirmation.
  await window.getByTestId("sidebar-draft-close").click();
  await window.getByTestId("confirm-dialog-confirm").click();
  await expect(window.getByTestId("new-task-composer")).toHaveCount(0);
  await expect(window.getByTestId("sidebar-draft-row")).toHaveCount(0);

  await window.getByTestId("board-button").click();
  await expect(window.getByTestId("board-view")).toBeVisible();
});

test('"x" moves the selected card to Done', async () => {
  // Clamp to the top of the backlog column, then step down to the bottom
  // (Keyboard Gamma) regardless of whatever the previous test left selected.
  await window.keyboard.press("ArrowUp");
  await window.keyboard.press("ArrowUp");
  await window.keyboard.press("ArrowUp");
  await window.keyboard.press("ArrowDown");
  await window.keyboard.press("ArrowDown");
  await expect(cardLocator("Keyboard Gamma")).toHaveAttribute(
    "data-selected",
    "true",
  );

  await window.keyboard.press("x");
  // The one small "Mark done?"; Enter confirms.
  await expect(window.getByTestId("confirm-dialog")).toBeVisible();
  await window.keyboard.press("Enter");
  await expect(window.getByTestId("confirm-dialog")).toHaveCount(0);
  await expect(window.getByTestId("column-done-cards")).toContainText(
    "Keyboard Gamma",
  );
  await expect(window.getByTestId("column-backlog-cards")).not.toContainText(
    "Keyboard Gamma",
  );
});

// The board's scratch cards are Chat tasks (no folder: a Development task
// needs a git branch), so their next stage after In progress is Waiting on
// reply, which takes an optional Slack permalink.
test('"r" opens the Move to… picker with the next stage preselected; its permalink field is stored, and Enter (the fast path) moves the card to Waiting / Waiting on reply', async () => {
  // Keyboard Alpha sits at the top of the backlog column: s starts it.
  for (let i = 0; i < 4; i++) await window.keyboard.press("ArrowLeft");
  for (let i = 0; i < 3; i++) await window.keyboard.press("ArrowUp");
  await expect(cardLocator("Keyboard Alpha")).toHaveAttribute(
    "data-selected",
    "true",
  );
  // A backlog card can't move to a stage yet (Start first): r is inert there.
  await window.keyboard.press("r");
  await expect(window.getByTestId("move-to-picker")).toHaveCount(0);
  await window.keyboard.press("s");
  await expect(window.getByTestId("column-in-progress-cards")).toContainText(
    "Keyboard Alpha",
  );

  await window.keyboard.press("r");
  const picker = window.getByTestId("move-to-picker");
  await expect(picker).toBeVisible();
  await expect(
    window.getByTestId("move-to-picker-stage-waiting-on-reply"),
  ).toBeChecked();
  // Single keys are dead while the picker is open (no stray Done).
  await window.keyboard.press("x");
  await expect(window.getByTestId("column-done-cards")).not.toContainText(
    "Keyboard Alpha",
  );
  const permalink = window.getByTestId("move-to-picker-field-permalink");
  await expect(permalink).toBeVisible();
  await permalink.fill("https://acme.slack.com/archives/C1/p2");
  await permalink.press("Enter");
  await expect(picker).toHaveCount(0);
  await expect(window.getByTestId("column-waiting-cards")).toContainText(
    "Keyboard Alpha",
  );
  await expect(
    window
      .getByTestId("column-waiting-cards")
      .getByTestId("group-primary-label")
      .first(),
  ).toHaveText("Waiting on reply");
  await expect(
    window
      .getByTestId("column-waiting-cards")
      .getByTestId("group-type-tag")
      .first(),
  ).toHaveText("Chat");
  const id = (
    await cardLocator("Keyboard Alpha").getAttribute("data-testid")
  )?.replace("card-", "");
  const placed = await window.evaluate(async (taskId) => {
    const task = await window.harbormaster.core.getTask(taskId ?? "");
    return { stage: task?.stage, inputs: task?.stageInputs };
  }, id);
  expect(placed).toEqual({
    stage: "waiting-on-reply",
    inputs: { permalink: "https://acme.slack.com/archives/C1/p2" },
  });
});

test('"Escape" returns to the workspace view', async () => {
  await window.keyboard.press("Escape");
  await expect(window.getByTestId("workspace-view")).toBeVisible();
  await expect(window.getByTestId("board-view")).toBeHidden();
  await window.getByTestId("board-button").click();
  await expect(window.getByTestId("board-view")).toBeVisible();
});

test("shortcuts are suppressed while the terminal is focused: the board's single keys (inactive view) and the global Cmd/Ctrl+N", async () => {
  const selectedTestId = await (await selectedCard()).getAttribute(
    "data-testid",
  );
  if (!selectedTestId) throw new Error("no card selected");
  const taskId = selectedTestId.replace("card-", "");

  await window.keyboard.press("Enter"); // open the selected task's workspace
  await window.getByTestId("workspace-view").waitFor({ state: "visible" });
  // Scoped to this task's own workspace: other already-opened tasks
  // (earlier tests) stay mounted-but-hidden, and would otherwise match
  // `terminal-panel` first in DOM order.
  const panel = window
    .getByTestId(`task-workspace-${taskId}`)
    .getByTestId("terminal-panel")
    .first();
  await expect(panel).toBeVisible();
  await panel.click();

  // The board's single-key "n" is inert here anyway (the board isn't the
  // active view); the terminal must still receive it verbatim — it must
  // not, for instance, pop a dialog that'd steal focus from the pty.
  await window.keyboard.type("n");
  await expect(window.getByTestId("new-task-composer")).toHaveCount(0);

  // The global Cmd/Ctrl+N shortcut is the meaningful guard here: focus is
  // inside `.xterm`, so lib/keyboard-guard.ts's isTypingTarget() must block
  // it even though a modifier key is held.
  await window.keyboard.press("Meta+N");
  await expect(window.getByTestId("new-task-composer")).toHaveCount(0);
  await window.keyboard.press("Control+N");
  await expect(window.getByTestId("new-task-composer")).toHaveCount(0);

  await window.getByTestId("board-button").click();
  await expect(window.getByTestId("board-view")).toBeVisible();
});
