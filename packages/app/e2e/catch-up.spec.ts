// The catch-up card (docs/catch-me-up.md) through the real app: a mark from
// three days ago and Claude Code's own recap on disk become a card over the
// task's panes. Esc closes it without reaching the agent, typing closes it
// and does, and its link leads to the settings that turn it off.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createCore } from "@harbormaster/core";
import {
  type ElectronApplication,
  _electron as electron,
  expect,
  type Page,
  test,
} from "@playwright/test";
import {
  readFakeClaude,
  waitForFakeClaude,
  writeFakeClaude,
} from "./fake-claude";

const mainEntry = path.join(__dirname, "..", "out", "main", "index.js");
const DAY_MS = 24 * 60 * 60_000;

let app: ElectronApplication;
let window: Page;
let root: string;
let stateDir: string;
let taskId: string;
let markFile: string;

test.beforeAll(async () => {
  root = mkdtempSync(path.join(tmpdir(), "harbormaster-e2e-catch-up-"));
  stateDir = path.join(root, "state");
  const claudeConfig = path.join(root, "claude-config");
  const codeRoot = path.join(root, "Code");
  for (const dir of [stateDir, claudeConfig, codeRoot]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(
    path.join(stateDir, "config.json"),
    JSON.stringify({ automation: false, codeRoot }),
  );

  const core = createCore({ stateDir });
  const task = await core.commands.createTask({
    title: "Lock timeout on relaunch",
    initialPrompt: "Fix the lock timeout",
    harness: "claude-code",
    start: true,
  });
  taskId = task.id;
  await core.commands.claimSessionLaunch(taskId);
  const binding = await core.commands.getTaskWorkspace(taskId);
  core.close();
  const cwd = realpathSync(binding?.worktreePath ?? "");
  const project = path.join(
    claudeConfig,
    "projects",
    cwd.replace(/[^A-Za-z0-9]/g, "-"),
  );
  mkdirSync(project, { recursive: true });
  const at = new Date(Date.now() - 3 * DAY_MS).toISOString();
  writeFileSync(
    path.join(project, `${binding?.sessionId}.jsonl`),
    `${JSON.stringify({ type: "user", message: { role: "user", content: "Fix the lock timeout" }, timestamp: at })}\n${JSON.stringify(
      {
        type: "system",
        subtype: "away_summary",
        content:
          "Fixed the launch poll that held the lock. Next, merge the pull request. (turn off recaps in /config)",
        timestamp: at,
      },
    )}\n`,
  );
  markFile = path.join(stateDir, "catch-up", `${taskId}.json`);
  mkdirSync(path.dirname(markFile), { recursive: true });
  writeFileSync(markFile, JSON.stringify({ viewedAt: at }));

  app = await electron.launch({
    args: [mainEntry],
    env: {
      ...process.env,
      HARBORMASTER_STATE_DIR: stateDir,
      HARBORMASTER_USER_DATA_DIR: path.join(stateDir, "electron-profile"),
      HARBORMASTER_WINDOW_OFFSCREEN: "1",
      HARBORMASTER_CLAUDE_COMMAND: writeFakeClaude(root),
      CLAUDE_CONFIG_DIR: claudeConfig,
    },
  });
  window = await app.firstWindow();
  await window.waitForLoadState("domcontentloaded");
});

test.afterAll(async () => {
  await app?.close().catch(() => {});
  rmSync(root, { recursive: true, force: true });
});

test("returning after three days shows the card; Esc stays out of the terminal, typing reaches it, settings turn it off", async () => {
  await window.getByTestId("board-button").click();
  await window.getByTestId(`card-${taskId}`).click();
  await window.getByTestId("board-button").click();
  await window.getByTestId(`sidebar-task-row-${taskId}`).click();
  await window.evaluate(() => window.dispatchEvent(new Event("focus")));

  const card = window.getByTestId("catch-up-card");
  await expect(card).toBeVisible();
  await expect(window.getByTestId("catch-up-subtitle")).toContainText(
    "Away 3 days",
  );
  await expect(window.getByTestId("catch-up-about")).toHaveText(
    "Fixed the launch poll that held the lock.",
  );
  await expect(window.getByTestId("catch-up-next")).toHaveText(
    "Merge the pull request.",
  );

  await waitForFakeClaude(stateDir, taskId);
  await window.keyboard.press("Escape");
  await expect(card).toHaveCount(0);
  await expect
    .poll(() => {
      const { viewedAt } = JSON.parse(readFileSync(markFile, "utf8"));
      return Date.now() - Date.parse(viewedAt);
    })
    .toBeLessThan(DAY_MS);

  const reopen = window.getByTestId("catch-up-button");
  await reopen.click();
  await expect(card).toBeVisible();
  await window.keyboard.type("hello");
  await expect(card).toHaveCount(0);
  await window.keyboard.press("Enter");
  // A leaked Esc would sit in front of the typed line.
  await expect
    .poll(() => readFakeClaude(stateDir, taskId)?.typed)
    .toEqual(["hello"]);

  await reopen.click();
  await window.getByTestId("catch-up-settings").click();
  await expect(window.getByTestId("settings-view")).toHaveAttribute(
    "data-section",
    "general",
  );
  await expect(
    window.getByTestId("setting-input-catchUp.afterMinutes"),
  ).toHaveValue("120");
  await window.getByTestId("setting-input-catchUp.enabled").click();
  await expect(
    window.getByTestId("setting-input-catchUp.afterMinutes"),
  ).toHaveCount(0);
  await expect.poll(() => existsSync(markFile)).toBe(false);
  await window.getByTestId("settings-back").click();
  await expect(window.getByTestId(`task-workspace-${taskId}`)).toBeVisible();
  await expect(card).toHaveCount(0);
  await expect(reopen).toHaveCount(0);
});
