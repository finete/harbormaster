// Resume… (docs/import.md R4) and Move here (R3): "+ New task ▾" → Resume…
// over the recorded agent-session fixtures (temp copies: HARBORMASTER_IMPORT_HOME).
// Two plain folders: gamma (a Pi session) and delta (a Claude Code session a
// fake herdr pane holds, HARBORMASTER_IMPORT_PANES_FILE: idle, so Move here is
// offered). Search narrows; picking a session creates a Chat task whose
// workspace opens and is focused; picking it again opens the same task. Move
// here asks first: Cancel closes nothing, confirming records exactly that
// pane. The pane-close sequence itself is covered by core's manager tests.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type ElectronApplication,
  _electron as electron,
  expect,
  type Page,
  test,
} from "@playwright/test";
import { writeShellPi } from "./fake-pi";
import { materializeFixture } from "./import-fixtures";

const mainEntry = path.join(__dirname, "..", "out", "main", "index.js");

let root: string;
let panesFile: string;
let app: ElectronApplication;
let window: Page;
const mainProcessErrors: string[] = [];

test.beforeAll(async () => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "hm-e2e-resume-")));
  const home = path.join(root, "home");
  const gamma = path.join(root, "gamma");
  const delta = path.join(root, "delta");
  for (const dir of [home, path.join(gamma, "wt"), path.join(delta, "wt")]) {
    mkdirSync(dir, { recursive: true });
  }
  materializeFixture("pi", home, gamma);
  materializeFixture("claude-code", home, delta);

  // The fake herdr pane holds the Claude Code session (idle: Move here is offered).
  const projects = path.join(home, ".claude", "projects");
  const slug = readdirSync(projects)[0] as string;
  const claudeSession = (
    readdirSync(path.join(projects, slug)).find((name) =>
      name.endsWith(".jsonl"),
    ) as string
  ).replace(/\.jsonl$/, "");
  const ref = {
    harness: "claude-code",
    agent: "claude",
    sessionId: claudeSession,
  };
  panesFile = path.join(root, "panes.json");
  writeFileSync(
    panesFile,
    JSON.stringify({
      orchestration: {
        source: "herdr",
        orchestratorSession: "default",
        workspaceId: "w1",
        workspaceName: "Delta work",
        cwd: path.join(delta, "wt"),
        sessions: [ref],
        running: true,
        serverRunning: true,
        panes: [
          {
            paneId: "w1:p1",
            agent: "claude",
            harness: "claude-code",
            session: ref,
            live: true,
            agentStatus: "idle",
            lastInWorkspace: false,
          },
        ],
      },
      pane: {
        agent: "claude",
        agentStatus: "idle",
        session: ref,
        pids: [],
      },
    }),
  );
  const processes = path.join(root, "processes.json");
  writeFileSync(processes, "[]");
  const fakeGh = path.join(root, "fake-gh");
  writeFileSync(fakeGh, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  app = await electron.launch({
    args: [mainEntry],
    env: {
      ...process.env,
      HARBORMASTER_STATE_DIR: path.join(root, "state"),
      HARBORMASTER_USER_DATA_DIR: path.join(root, "electron-profile"),
      HARBORMASTER_WINDOW_OFFSCREEN: "1",
      HARBORMASTER_IMPORT_HOME: home,
      HARBORMASTER_IMPORT_PROCESSES_FILE: processes,
      HARBORMASTER_IMPORT_PANES_FILE: panesFile,
      // A task opened here gets a shell, never the real agent.
      HARBORMASTER_PI_COMMAND: writeShellPi(root),
      HARBORMASTER_GH_COMMAND: fakeGh,
    },
  });
  const onChunk = (chunk: Buffer): void => {
    const text = chunk.toString();
    if (/\[main] uncaughtException/i.test(text)) mainProcessErrors.push(text);
  };
  app.process().stdout?.on("data", onChunk);
  app.process().stderr?.on("data", onChunk);
  window = await app.firstWindow();
  await window.getByTestId("sidebar").waitFor();
});

test.afterAll(async () => {
  await app?.close();
  expect(mainProcessErrors, mainProcessErrors.join("\n---\n")).toEqual([]);
  rmSync(root, { recursive: true, force: true });
});

async function openResume(): Promise<void> {
  if (!(await window.getByTestId("board-new-menu-trigger").isVisible())) {
    await window.getByTestId("board-button").click();
  }
  await window.getByTestId("board-new-menu-trigger").click();
  await window.getByTestId("board-new-resume").click();
  await expect(window.getByTestId("resume-dialog")).toBeVisible();
  await expect(window.getByTestId("resume-row").first()).toBeVisible();
}

const taskRows = () => window.locator('[data-testid^="sidebar-task-row-"]');

test("Resume… searches, creates a Chat task and opens it; picking it again opens the same task", async () => {
  await openResume();
  await expect(window.getByTestId("resume-row")).toHaveCount(2);

  await window.getByTestId("resume-search").fill("zzz-nothing");
  await expect(window.getByTestId("resume-empty")).toHaveText(
    "No recent conversations found",
  );
  await window.getByTestId("resume-search").fill("GAMMA");
  await expect(window.getByTestId("resume-row")).toHaveCount(1);
  await expect(
    window.getByTestId("resume-row").getByTestId("resume-agent-icon"),
  ).toHaveAttribute("data-harness", "pi");

  // Enter picks the highlighted row: a task is created and its workspace is focused.
  await expect(taskRows()).toHaveCount(0);
  await window.getByTestId("resume-search").press("Enter");
  await expect(window.getByTestId("resume-dialog")).toHaveCount(0);
  await expect(window.getByTestId("workspace-view")).toBeVisible();
  await expect(taskRows()).toHaveCount(1);
  const testId = await taskRows().first().getAttribute("data-testid");
  const taskId = (testId as string).replace("sidebar-task-row-", "");
  await expect(window.getByTestId(`task-workspace-${taskId}`)).toBeVisible();

  // Again: the row reads "Open task" and opens the same task (no duplicate).
  await openResume();
  await window.getByTestId("resume-search").fill("GAMMA");
  const again = window.getByTestId("resume-row");
  await expect(again).toHaveAttribute("data-state", "on-board");
  await expect(again.getByTestId("resume-open-task")).toBeVisible();
  await again.click();
  await expect(window.getByTestId("resume-dialog")).toHaveCount(0);
  await expect(taskRows()).toHaveCount(1);
  await expect(window.getByTestId(`task-workspace-${taskId}`)).toBeVisible();
});

test("Move here asks first; Cancel closes nothing, confirming closes exactly that pane", async () => {
  const closed = `${panesFile}.closed`;
  await openResume();
  await window.getByTestId("resume-search").fill("delta");
  const held = window.getByTestId("resume-row");
  await expect(held).toHaveAttribute("data-state", "running");
  await expect(held.getByTestId("resume-running-message")).toBeVisible();

  await held.getByTestId("resume-move").click();
  const confirm = window.getByTestId("confirm-dialog");
  await expect(confirm).toContainText("Move this conversation here?");
  await expect(confirm).toContainText("w1:p1");
  await expect(confirm).toContainText(
    "The conversation is kept and continues in Harbormaster.",
  );
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(confirm).toHaveCount(0);
  expect(existsSync(closed)).toBe(false);
  await expect(taskRows()).toHaveCount(1);

  await held.getByTestId("resume-move").click();
  await confirm.getByRole("button", { name: "Move here" }).click();
  await expect(window.getByTestId("resume-dialog")).toHaveCount(0, {
    timeout: 20_000,
  });
  expect(readFileSync(closed, "utf8").trim()).toBe("w1:p1");
  await expect(taskRows()).toHaveCount(2);
});
