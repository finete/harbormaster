// Board views, Move to… and Drop (docs/automations.md "UI" > Board, Task
// actions; docs/language.md C4, C7, N8, N10, N12). One real-core launch on a
// scratch (repository-less) state dir with one Development and one Chat
// task (the Development one runs in a fixture repository: it needs a git
// branch): the header view switch (All tasks = phase columns with stage groups
// and a type tag; a type's view = its stages as columns; the choice
// persists), a drag onto a stage column and the Move to… picker (`r`,
// suggested stage preselected), and Done / Drop through the Done question
// (a dropped task shows the "Dropped" chip, a completed one does not).
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
import { dragTo } from "./board-gestures";
import { writeShellPi } from "./fake-pi";

const mainEntry = path.join(__dirname, "..", "out", "main", "index.js");

let app: ElectronApplication;
let window: Page;
let stateDir: string;
let devId = "";
let chatId = "";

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

function card(taskId: string): Locator {
  return window.getByTestId(`card-${taskId}`);
}

function column(id: string): Locator {
  return window.getByTestId(`column-${id}`);
}

function cards(id: string): Locator {
  return window.getByTestId(`column-${id}-cards`);
}

async function viewSwitchTo(key: string): Promise<void> {
  await window.getByTestId(`board-view-${key}`).click();
  await expect(window.getByTestId("board-view-switch")).toHaveAttribute(
    "data-selected",
    key,
  );
}

async function taskOf(taskId: string) {
  return window.evaluate((id) => window.harbormaster.core.getTask(id), taskId);
}

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  stateDir = mkdtempSync(path.join(tmpdir(), "harbormaster-e2e-board-views-"));
  // A Development task needs a git branch: a fixture repository with a local
  // bare origin, found through codeRoot.
  const codeRoot = path.join(stateDir, "Code");
  mkdirSync(codeRoot, { recursive: true });
  const barePath = path.join(stateDir, "bare-origin.git");
  const checkout = path.join(codeRoot, "fixture-repo");
  const git = (args: string[], cwd?: string): void => {
    execFileSync("git", args, { ...(cwd ? { cwd } : {}), stdio: "ignore" });
  };
  git(["init", "-q", "--bare", "-b", "main", barePath]);
  git(["init", "-q", "-b", "main", checkout]);
  git(
    [
      "-c",
      "user.name=Harbormaster E2E",
      "-c",
      "user.email=harbormaster-e2e@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "init",
    ],
    checkout,
  );
  git(["remote", "add", "origin", barePath], checkout);
  git(["push", "-q", "origin", "main"], checkout);
  writeFileSync(
    path.join(stateDir, "config.json"),
    JSON.stringify({ automation: false, codeRoot, branchPrefix: "" }),
  );
  app = await electron.launch({
    args: [mainEntry],
    env: {
      ...process.env,
      HARBORMASTER_STATE_DIR: stateDir,
      HARBORMASTER_USER_DATA_DIR: path.join(stateDir, "electron-profile"),
      HARBORMASTER_WINDOW_OFFSCREEN: "1",
      HARBORMASTER_PI_COMMAND: writeShellPi(stateDir),
    },
  });
  watchForMainProcessErrors(app);
  window = await app.firstWindow();
  await window.waitForLoadState("domcontentloaded");
  [devId, chatId] = await window.evaluate(async () => {
    const core = window.harbormaster.core;
    const repositories = await core.listRepositories();
    const dev = await core.createTask({
      title: "View Dev",
      initialPrompt: "",
      type: "development",
      repositoryId: repositories[0]?.id ?? "",
    });
    const chat = await core.createTask({
      title: "View Chat",
      initialPrompt: "",
      type: "chat",
    });
    return [dev.id, chat.id];
  });
  // Wide enough for all seven of Development's stage columns, so a drag
  // between any two never needs the row scrolled.
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setSize(2200, 900);
  });
  await window.getByTestId("board-button").click();
  await expect(window.getByTestId("board-view")).toBeVisible();
});

test.afterAll(async () => {
  await app.close();
  expect(mainProcessErrors, mainProcessErrors.join("\n---\n")).toEqual([]);
  rmSync(stateDir, { recursive: true, force: true });
});

test("the view switch: All tasks shows phase columns with type-tagged stage groups; a type's view shows its stages; the choice persists", async () => {
  const switcher = window.getByTestId("board-view-switch");
  await expect(switcher).toBeVisible();
  await expect(switcher).toHaveAttribute("data-selected", "all");
  for (const key of ["all", "type:development", "type:review", "type:chat"]) {
    await expect(window.getByTestId(`board-view-${key}`)).toBeVisible();
  }

  // All tasks: the four phase columns, both tasks in Backlog (a plain
  // stage: grouped by repository only, no stage heading).
  for (const id of ["backlog", "in-progress", "waiting", "done"]) {
    await expect(column(id)).toBeVisible();
  }
  await expect(cards("backlog")).toContainText("View Dev");
  await expect(cards("backlog")).toContainText("View Chat");

  // Chat: its own stages as columns, only its own task.
  await viewSwitchTo("type:chat");
  await expect(column("waiting-on-reply")).toBeVisible();
  await expect(column("in-review")).toHaveCount(0);
  await expect(card(chatId)).toBeVisible();
  await expect(card(devId)).toHaveCount(0);
  expect(
    await window.evaluate(() =>
      window.localStorage.getItem("harbormaster.board.view"),
    ),
  ).toBe(JSON.stringify({ kind: "type", typeId: "chat" }));

  // Development: In review / Approved / Deploying are columns.
  await viewSwitchTo("type:development");
  for (const id of ["in-review", "approved", "deploying"]) {
    await expect(column(id)).toBeVisible();
  }
  await expect(card(devId)).toBeVisible();
  await expect(card(chatId)).toHaveCount(0);
});

test("a drop on a stage column starts the task and moves it between stages; All tasks shows it under its stage heading", async () => {
  // Still in Development's view. Backlog -> In progress is Start.
  await dragTo(window, card(devId), column("in-progress"));
  await expect(cards("in-progress")).toContainText("View Dev");
  await expect
    .poll(async () => (await taskOf(devId))?.stage)
    .toBe("in-progress");

  // Approved has no on-entry action: a drop moves straight there (the Move
  // to… picker itself is covered by keyboard.spec's `r` and smoke.spec).
  await dragTo(window, card(devId), column("approved"));
  await expect(cards("approved")).toContainText("View Dev");
  await expect.poll(async () => (await taskOf(devId))?.stage).toBe("approved");

  // All tasks: the card sits in the Waiting phase column under a stage
  // heading with its type tag.
  await viewSwitchTo("all");
  await expect(cards("waiting")).toContainText("View Dev");
  await expect(
    cards("waiting").getByTestId("group-type-tag").first(),
  ).toHaveText("Dev");
  await expect(
    cards("waiting").getByTestId("group-primary-label").first(),
  ).toHaveText("Approved");

  // Back in Development's view, a drag from one stage column to another is
  // the same move.
  await viewSwitchTo("type:development");
  await dragTo(window, card(devId), column("in-progress"));
  await expect(cards("in-progress")).toContainText("View Dev");
  await expect
    .poll(async () => (await taskOf(devId))?.phase)
    .toBe("in-progress");
});

test("Done and Drop close their workspaces without a live worktree terminal; only Drop shows the Dropped chip", async () => {
  const devRow = window.getByTestId(`sidebar-task-row-${devId}`);
  const chatRow = window.getByTestId(`sidebar-task-row-${chatId}`);
  await card(devId).click();
  await expect(devRow).toBeVisible();
  const panel = window.getByTestId("terminal-panel");
  await expect(panel).toHaveAttribute("data-received-output", "true");
  await panel.click();
  await window.keyboard.type("exit");
  await window.keyboard.press("Enter");
  await expect(panel).toContainText("process exited with code 0");
  await window.getByTestId("board-button").click();

  // Drop: a Chat card, from the Chat view (its only card is selected). The
  // dialog is a drop, the ending is `dropped`.
  await viewSwitchTo("type:chat");
  await card(chatId).click();
  await expect(chatRow).toBeVisible();
  const chat = window.getByTestId(`task-workspace-${chatId}`);
  await expect(chat.getByTestId("terminal-panel")).toHaveAttribute(
    "data-received-output",
    "true",
  );
  await window.getByTestId("board-button").click();
  await expect(card(chatId)).toHaveAttribute("data-selected", "true");
  await window.keyboard.press("d");
  const confirm = window.getByTestId("confirm-dialog");
  await expect(confirm).toBeVisible();
  await expect(confirm.getByRole("heading")).toHaveText("Drop task?");
  await expect(confirm).toContainText(
    "Running agents and shells in this workspace will stop.",
  );
  await expect(window.getByTestId("confirm-dialog-confirm")).toHaveText("Drop");
  await window.getByTestId("confirm-dialog-cancel").click();
  await expect(confirm).toHaveCount(0);
  await expect(chatRow).toBeVisible();
  await chatRow.click();
  await chat.getByTestId("split-right-button").first().click();
  await expect(chat.getByTestId("terminal-panel").nth(1)).toHaveAttribute(
    "data-received-output",
    "true",
  );
  await window.getByTestId("board-button").click();
  await window.keyboard.press("d");
  await expect(confirm).toContainText(
    "Running agents and shells in this workspace will stop.",
  );
  await window.getByTestId("confirm-dialog-confirm").click();
  await expect(confirm).toHaveCount(0);
  await expect(cards("done")).toContainText("View Chat");
  await expect(chatRow).toHaveCount(0);
  await expect(devRow).toBeVisible();
  await expect(cards("done").getByTestId("badge-dropped")).toHaveText(
    "Dropped",
  );
  await expect
    .poll(async () => (await taskOf(chatId))?.outcome)
    .toBe("dropped");

  // Done: a drop of the Development card on All tasks' Done column.
  await viewSwitchTo("all");
  await dragTo(window, card(devId), column("done"));
  await expect(confirm.getByRole("heading")).toHaveText("Mark done?");
  await expect(confirm).not.toContainText("Running agents and shells");
  await window.getByTestId("confirm-dialog-confirm").click();
  await expect(confirm).toHaveCount(0);
  await expect(cards("done")).toContainText("View Dev");
  await expect(devRow).toHaveCount(0);
  await expect
    .poll(async () => (await taskOf(devId))?.outcome)
    .toBe("completed");

  // Both are Done; only the dropped one carries the chip.
  await expect(cards("done").getByTestId("badge-dropped")).toHaveCount(1);
  await expect(card(chatId).getByTestId("badge-dropped")).toHaveText("Dropped");
  await expect(card(devId).getByTestId("badge-dropped")).toHaveCount(0);
});
