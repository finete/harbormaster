// New-task flow e2e lane (pi-home parity): the New Task dialog's
// destination choice ("Start now" vs "Park in Backlog"), worktree timing
// (parked tasks get no branch/worktree until started), starting a parked
// card via its Start button or a Backlog -> In progress drag, the initial prompt
// reaching the first pi pane as its launch argument, and the manual refresh
// buttons. Real @harbormaster/core + a real git fixture repo; `pi` and `gh`
// are tiny fakes (HARBORMASTER_PI_COMMAND / HARBORMASTER_GH_COMMAND), so
// nothing ever touches the network or a real GitHub account.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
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
  type Locator,
  type Page,
  test,
} from "@playwright/test";
import { selectCard } from "./board-gestures";
import { chooseParent, chooseWhere, openOptions, submitAs } from "./composer";
import { ghGraphqlShimLine } from "./fake-gh";
import { writeListModelsPi } from "./fake-pi";
import {
  readTestClipboardText,
  writeTestClipboardImage,
} from "./test-clipboard";

const mainEntry = path.join(__dirname, "..", "out", "main", "index.js");
const REPO_ID = "github.com/test/fixture";
// The Review type's repository: its origin is a relative local path shaped like
// a GitHub URL (a bare repo inside the checkout), so its identity is
// `github.com/test/review` and `git fetch origin pull/7/head` stays offline.
const REVIEW_REPO_ID = "github.com/test/review";
const REVIEW_PR_URL = "https://github.com/test/review/pull/7";

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd }).toString();
}

let app: ElectronApplication;
let window: Page;
let root: string;
let repoCheckout: string;
let piAgentDir: string;
let notesFolder: string;
let reviewCheckout: string;
let reviewHead: string;

// 1x1 PNG for seeding the clipboard (same fixture as terminal-paste.spec.ts).
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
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

function cardLocator(title: string): Locator {
  return window.locator('[data-testid^="card-"]').filter({ hasText: title });
}

async function cardTaskId(card: Locator): Promise<string> {
  const testId = await card.getAttribute("data-testid");
  if (!testId) throw new Error("card missing data-testid");
  return testId.replace("card-", "");
}

/** Task worktrees registered with the fixture repo (excludes the main checkout). */
function taskWorktrees(): string[] {
  return git(["worktree", "list", "--porcelain"], repoCheckout)
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length))
    .filter((dir) => dir.includes(`${path.sep}worktrees${path.sep}`));
}

/** The fake gh answers `pr list` with whatever PR json the test last wrote (none = `[]`). */
function writePr(number: number, overrides: object = {}): void {
  writeFileSync(
    path.join(root, "pr.json"),
    JSON.stringify([
      {
        number,
        url: `https://example.invalid/fixture/pull/${number}`,
        state: "OPEN",
        isDraft: false,
        author: { login: "e2e" },
        reviewRequests: [],
        reviews: [],
        headRefOid: "abc1234",
        mergeCommit: null,
        baseRefName: "main",
        ...overrides,
      },
    ]),
  );
}

async function openNewTaskComposer(): Promise<void> {
  await window.getByTestId("board-new-task-button").click();
  await expect(window.getByTestId("new-task-composer")).toBeVisible();
}

/** Creates through the composer, then returns to the board (creating lands in the workspace view). */
async function submitNewTask(options: {
  title: string;
  destination: "start" | "backlog";
  prompt?: string;
}): Promise<void> {
  await openNewTaskComposer();
  await window.getByTestId("new-task-title-input").fill(options.title);
  await chooseWhere(window, REPO_ID);
  if (options.prompt !== undefined) {
    await window.getByTestId("new-task-prompt-input").fill(options.prompt);
  }
  if (options.destination === "start") {
    await window.getByTestId("new-task-submit").click();
  } else {
    await submitAs(window, "park");
  }
  await expect(window.getByTestId("new-task-composer")).toHaveCount(0);
  await window.getByTestId("board-button").click();
  await expect(window.getByTestId("board-view")).toBeVisible();
}

test.beforeAll(async () => {
  root = mkdtempSync(path.join(tmpdir(), "harbormaster-e2e-new-task-"));
  const stateDir = path.join(root, "state");
  const codeRoot = path.join(root, "Code");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(codeRoot, { recursive: true });

  repoCheckout = path.join(codeRoot, "fixture-repo");
  git(["init", "-q", "-b", "main", repoCheckout], root);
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
    repoCheckout,
  );
  git(
    ["remote", "add", "origin", "https://github.com/test/fixture.git"],
    repoCheckout,
  );

  // The Review-mode repository, with someone else's PR #7 published only as
  // GitHub's `refs/pull/7/head`.
  reviewCheckout = path.join(codeRoot, "review-repo");
  const commitIn = (cwd: string, message: string): void => {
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
        message,
      ],
      cwd,
    );
  };
  git(["init", "-q", "-b", "main", reviewCheckout], root);
  commitIn(reviewCheckout, "init");
  const upstream = path.join(
    reviewCheckout,
    "github.com",
    "test",
    "review.git",
  );
  mkdirSync(upstream, { recursive: true });
  git(["init", "-q", "--bare", "-b", "main", upstream], root);
  writeFileSync(
    path.join(reviewCheckout, ".git", "info", "exclude"),
    "github.com/\n",
  );
  git(
    ["remote", "add", "origin", "github.com/test/review.git"],
    reviewCheckout,
  );
  git(["push", "-q", "origin", "main"], reviewCheckout);
  git(["checkout", "-q", "-b", "scratch"], reviewCheckout);
  commitIn(reviewCheckout, "octo's change");
  reviewHead = git(["rev-parse", "HEAD"], reviewCheckout).trim();
  git(["push", "-q", "origin", "HEAD:refs/pull/7/head"], reviewCheckout);
  git(["checkout", "-q", "main"], reviewCheckout);
  git(["branch", "-q", "-D", "scratch"], reviewCheckout);

  writeFileSync(
    path.join(stateDir, "config.json"),
    JSON.stringify({
      automation: true,
      codeRoot,
      branchPrefix: "",
    }),
  );

  // Fake pi: prints its argv one arg per line (so the test can see exactly
  // what the launch spec passed), then idles so the pty stays alive.
  const fakePi = path.join(root, "fake-pi");
  writeFileSync(
    fakePi,
    [
      "#!/bin/sh",
      'echo "PI-ARGC:$#"',
      'echo "PI-CWD:$(pwd -P)"',
      'for a in "$@"; do printf "PI-ARG:%s\\n" "$a"; done',
      "while true; do sleep 3600; done",
      "",
    ].join("\n"),
  );
  chmodSync(fakePi, 0o755);

  // Fake gh: the PR lookup by number (`api graphql ... number=7`, Review
  // mode's card and the reviewer task) answers review-pr.json; `pr list`
  // echoes pr.json when present (see writePr), else [].
  writeFileSync(
    path.join(root, "review-pr.json"),
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            number: 7,
            url: REVIEW_PR_URL,
            title: "Tighten the parser",
            state: "OPEN",
            isDraft: false,
            author: { login: "octo" },
            headRefName: "octo/parser",
            headRefOid: reviewHead,
            baseRefName: "main",
            viewerDidAuthor: false,
            viewerLatestReview: { state: "COMMENTED" },
            viewerLatestReviewRequest: { id: "RR_7" },
          },
        },
      },
    }),
  );
  const fakeGh = path.join(root, "fake-gh");
  writeFileSync(
    fakeGh,
    [
      "#!/bin/sh",
      'case "$*" in *number=7*) cat "$(dirname "$0")/review-pr.json"; exit 0 ;; esac',
      ghGraphqlShimLine(root),
      'pr_file="$(dirname "$0")/pr.json"',
      'if [ "$1 $2" = "pr list" ] && [ -f "$pr_file" ]; then',
      '  cat "$pr_file"',
      "else",
      "  printf '[]'",
      "fi",
      "",
    ].join("\n"),
  );
  chmodSync(fakeGh, 0o755);

  // `pi --list-models` stand-in for the Agent · Model picker (contract row
  // pi.command.list-models).
  const fakeListModels = writeListModelsPi(root, [
    {
      provider: "anthropic",
      model: "claude-opus-4-8",
      context: "1M",
      maxOut: "128K",
      thinking: "yes",
      images: "yes",
    },
    {
      provider: "anthropic",
      model: "claude-haiku-4-5",
      context: "200K",
      maxOut: "64K",
      thinking: "yes",
      images: "yes",
    },
  ]);
  piAgentDir = path.join(root, "pi-agent");
  mkdirSync(piAgentDir);
  writeFileSync(
    path.join(piAgentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: "anthropic",
      defaultModel: "claude-opus-4-8",
      defaultThinkingLevel: "medium",
    }),
  );
  notesFolder = path.join(root, "notes");
  mkdirSync(notesFolder);

  // The composer's `/` menu reads Pi's own files: a prompt template and a
  // skill in the agent dir, and the repository's own template (untracked,
  // kept out of `git status`). `hm-e2e-` names keep the developer's real
  // `~/.agents/skills` (Pi reads it too) out of the assertions.
  mkdirSync(path.join(piAgentDir, "prompts"));
  writeFileSync(
    path.join(piAgentDir, "prompts", "hm-e2e-review.md"),
    "---\ndescription: Review the staged changes\n---\nReview them.\n",
  );
  mkdirSync(path.join(piAgentDir, "skills", "hm-e2e-pdf"), {
    recursive: true,
  });
  writeFileSync(
    path.join(piAgentDir, "skills", "hm-e2e-pdf", "SKILL.md"),
    "---\nname: hm-e2e-pdf\ndescription: Extract text from PDFs\n---\nUse pdftotext.\n",
  );
  mkdirSync(path.join(repoCheckout, ".pi", "prompts"), { recursive: true });
  writeFileSync(
    path.join(repoCheckout, ".pi", "prompts", "hm-e2e-ship.md"),
    "Ship the fixture\n",
  );
  writeFileSync(path.join(repoCheckout, ".git", "info", "exclude"), ".pi/\n");

  app = await electron.launch({
    args: [mainEntry],
    env: {
      ...process.env,
      HARBORMASTER_STATE_DIR: stateDir,
      HARBORMASTER_USER_DATA_DIR: path.join(stateDir, "electron-profile"),
      HARBORMASTER_WINDOW_OFFSCREEN: "1",
      HARBORMASTER_PI_COMMAND: fakePi,
      HARBORMASTER_GH_COMMAND: fakeGh,
      HARBORMASTER_PI_LIST_MODELS_COMMAND: fakeListModels,
      HARBORMASTER_E2E_PICK_FOLDER: notesFolder,
      PI_CODING_AGENT_DIR: piAgentDir,
    },
  });
  watchForMainProcessErrors(app);
  window = await app.firstWindow();
  await window.waitForLoadState("domcontentloaded");
  await window.getByTestId("board-button").click();
  await expect(window.getByTestId("board-view")).toBeVisible();
});

test.afterEach(() => {
  expect(mainProcessErrors, mainProcessErrors.join("\n---\n")).toEqual([]);
});

test.afterAll(async () => {
  await app.close();
  expect(mainProcessErrors, mainProcessErrors.join("\n---\n")).toEqual([]);
  rmSync(root, { recursive: true, force: true });
});

test("the composer gates submit on a title/prompt and a Where; Start is primary, Park sits in the split menu, and the branch preview follows; closing a non-empty draft asks to discard", async () => {
  await openNewTaskComposer();
  const start = window.getByTestId("new-task-submit");
  await expect(start).toContainText("Start");
  await expect(start).toHaveAttribute("data-action", "start");
  // Fresh app, nothing focused, nothing used yet: Where starts unset.
  await expect(window.getByTestId("new-task-where")).toHaveAttribute(
    "data-where",
    "",
  );
  await expect(start).toBeDisabled();
  const prompt = window.getByTestId("new-task-prompt-input");
  await expect(prompt).toBeFocused();
  // Blocked actions still explain themselves, plus what's missing.
  await expect(window.getByTestId("new-task-blocker")).toHaveText(
    "Add a title or a prompt to start",
  );
  await window.getByTestId("new-task-submit-menu").click();
  await expect(window.getByTestId("new-task-submit-backlog")).toContainText(
    "Save it to the backlog",
  );
  await expect(
    window.getByTestId("new-task-submit-blocker").first(),
  ).toHaveText("Add a title or a prompt");
  await window.keyboard.press("Escape");

  await prompt.fill("Throwaway idea");
  // The empty title previews the derived one.
  await expect(window.getByTestId("new-task-title-input")).toHaveAttribute(
    "placeholder",
    "Throwaway idea",
  );
  // A prompt alone is not enough: nowhere to run yet.
  await expect(start).toBeDisabled();
  await chooseWhere(window, REPO_ID);
  await expect(start).toBeEnabled();
  await expect(window.getByTestId("new-task-branch-preview")).toContainText(
    "throwaway-idea-",
  );
  await expect(window.getByTestId("new-task-base-ref")).toHaveText("main");

  await window.getByTestId("new-task-submit-menu").click();
  await expect(window.getByTestId("new-task-submit-backlog")).toBeVisible();
  await expect(
    window.getByTestId("new-task-submit-backlog"),
  ).not.toHaveAttribute("data-disabled", /.*/);
  await window.keyboard.press("Escape");

  // No folder: no branch, a scratch directory.
  await chooseWhere(window, "none");
  await expect(window.getByTestId("new-task-where-hint")).toContainText(
    "empty scratch directory",
  );
  await expect(window.getByTestId("new-task-branch-preview")).toHaveCount(0);
  // The Chat type only changes the prompt's framing here.
  await window.getByTestId("new-task-type-chat").click();
  await expect(prompt).toHaveAttribute("placeholder", "Ask anything\u2026");
  await window.getByTestId("new-task-type-development").click();
  await expect(start).toBeEnabled();

  await window.getByTestId("sidebar-draft-close").click();
  await window.getByTestId("confirm-dialog-confirm").click();
  await expect(window.getByTestId("new-task-composer")).toHaveCount(0);
  await expect(window.getByTestId("sidebar-draft-row")).toHaveCount(0);
  await window.getByTestId("board-button").click();
  await expect(window.getByTestId("board-view")).toBeVisible();
});

test("typing / at the start of the prompt offers the agent's skills and commands, the repository's own included; arrows + Enter insert one, Escape closes the menu", async () => {
  await openNewTaskComposer();
  await chooseWhere(window, REPO_ID);
  const prompt = window.getByTestId("new-task-prompt-input");
  await prompt.click();
  const menu = window.getByTestId("slash-command-menu");
  const commands = (): Promise<(string | null)[]> =>
    menu
      .getByTestId("slash-command-option")
      .evaluateAll((nodes) =>
        nodes.map((node) => node.getAttribute("data-command")),
      );

  await window.keyboard.type("/");
  await expect(menu).toBeVisible();
  await window.keyboard.type("hm-e2e");
  // Pi's names: templates as /name (the repository's first), skills as
  // /skill:name; a name prefix ranks above a namespace segment's.
  await expect
    .poll(commands)
    .toEqual(["/hm-e2e-ship", "/hm-e2e-review", "/skill:hm-e2e-pdf"]);
  await expect(menu).toContainText("Review the staged changes");
  await expect(
    menu.locator('[data-testid="slash-command-option"][data-selected="true"]'),
  ).toHaveAttribute("data-command", "/hm-e2e-ship");

  await window.keyboard.press("ArrowDown");
  await window.keyboard.press("ArrowDown");
  await window.keyboard.press("Enter");
  await expect(prompt).toHaveValue("/skill:hm-e2e-pdf ");
  await expect(menu).toHaveCount(0);
  // Past the first word the menu stays shut.
  await window.keyboard.type("report.pdf");
  await expect(prompt).toHaveValue("/skill:hm-e2e-pdf report.pdf");
  await expect(menu).toHaveCount(0);

  // Escape closes the menu, not the draft; typing reopens it.
  await prompt.fill("");
  await window.keyboard.type("/hm-e2e-r");
  await expect.poll(commands).toEqual(["/hm-e2e-review"]);
  await window.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(window.getByTestId("new-task-composer")).toBeVisible();
  await window.keyboard.type("e");
  await expect.poll(commands).toEqual(["/hm-e2e-review"]);
  await window.keyboard.press("Tab");
  await expect(prompt).toHaveValue("/hm-e2e-review ");

  // A leading path is not a command: nothing matches, no menu.
  await prompt.fill("/tmp/screenshot.png");
  await expect(menu).toHaveCount(0);

  await window.getByTestId("sidebar-draft-close").click();
  await window.getByTestId("confirm-dialog-confirm").click();
  await expect(window.getByTestId("new-task-composer")).toHaveCount(0);
  await window.getByTestId("board-button").click();
  await expect(window.getByTestId("board-view")).toBeVisible();
});

test("the Base picker on a repository with thousands of branches renders only the newest few, counts the rest, and search reaches any of them", async () => {
  // 3,000 remote branches, far more than the picker renders.
  const head = git(["rev-parse", "HEAD"], repoCheckout).trim();
  const bulk = Array.from(
    { length: 3000 },
    (_, i) => `origin/bulk-${String(i).padStart(4, "0")}`,
  );
  execFileSync("git", ["update-ref", "--stdin"], {
    cwd: repoCheckout,
    input: bulk.map((ref) => `create refs/remotes/${ref} ${head}\n`).join(""),
  });
  try {
    await openNewTaskComposer();
    await window.getByTestId("new-task-title-input").fill("Bulk branches");
    await chooseWhere(window, REPO_ID);
    await window.getByTestId("new-task-base").click();
    const menu = window.getByTestId("new-task-base-ref-menu");
    const options = menu.getByTestId("new-task-base-ref-option");
    await expect(options.first()).toHaveAttribute("data-ref", "main");
    await expect(menu.getByTestId("new-task-base-ref-more")).toContainText(
      "2950 more",
    );
    // The default branch plus the first 50: never one item per branch.
    await expect(options).toHaveCount(51);

    // A middle one is never among the first 50, whichever way git breaks
    // ties; pick it by search and the keyboard.
    await expect(menu.locator('[data-ref="origin/bulk-1500"]')).toHaveCount(0);
    await menu.getByPlaceholder("Search branches…").fill("bulk-1500");
    await expect(options).toHaveCount(1);
    await expect(menu.getByTestId("new-task-base-ref-more")).toHaveCount(0);
    await window.keyboard.press("Enter");
    await expect(menu).toHaveCount(0);
    await expect(window.getByTestId("new-task-base-ref")).toHaveText(
      "origin/bulk-1500",
    );

    await window.getByTestId("sidebar-draft-close").click();
    await window.getByTestId("confirm-dialog-confirm").click();
    await expect(window.getByTestId("new-task-composer")).toHaveCount(0);
    await window.getByTestId("board-button").click();
    await expect(window.getByTestId("board-view")).toBeVisible();
  } finally {
    execFileSync("git", ["update-ref", "--stdin"], {
      cwd: repoCheckout,
      input: bulk.map((ref) => `delete refs/remotes/${ref}\n`).join(""),
    });
  }
});

test("parking a repo task lands in Backlog and creates no branch or worktree", async () => {
  await submitNewTask({
    title: "Parked Work",
    destination: "backlog",
    prompt: "Look into it later",
  });

  const card = cardLocator("Parked Work");
  await expect(
    window.getByTestId("column-backlog-cards").filter({ has: card }),
  ).toBeVisible();
  // No derived-branch subline (TaskCard renders "<branch> → <target>").
  await expect(card).not.toContainText("parked-work-");
  expect(taskWorktrees()).toEqual([]);
  expect(
    git(["branch", "--format=%(refname:short)"], repoCheckout).trim(),
  ).toBe("main");
});

test("the composer layout at 1200px: the prompt box footer holds only the type switch and Start, the Where / How chips show full values, Options toggles bypass and sets a parent in its label, and Attach a PR\u2026 reveals the PR field", async () => {
  const originalSize = await app.evaluate(
    ({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.getSize() ?? [1280, 800],
  );
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setSize(1200, 800);
  });
  await expect.poll(() => window.evaluate(() => window.outerWidth)).toBe(1200);
  await openNewTaskComposer();
  await chooseWhere(window, REPO_ID);

  // Inside the prompt box: the type switch and the Start group, nothing else.
  const footer = window.getByTestId("new-task-prompt-footer");
  expect(
    await footer.evaluate((el) =>
      Array.from(el.children).map((child) => child.getAttribute("data-testid")),
    ),
  ).toEqual(["new-task-type", "new-task-submit-group"]);
  await expect(
    footer.getByTestId("new-task-type").getByRole("radio"),
  ).toHaveText(["Development", "Review", "Chat"]);
  const group = footer.getByTestId("new-task-submit-group");
  await expect(group.locator("button")).toHaveCount(2);
  await expect(group.getByTestId("new-task-submit")).toBeVisible();
  await expect(group.getByTestId("new-task-submit-menu")).toBeVisible();
  // What Start still needs: its tooltip, its description, a muted note.
  const start = window.getByTestId("new-task-submit");
  await expect(group.getByTestId("new-task-blocker")).toHaveText(
    "Add a title or a prompt to start",
  );
  await expect(start).toHaveAttribute(
    "title",
    "Add a title or a prompt to start",
  );
  await expect(start).toHaveAttribute("aria-describedby", "new-task-blocker");

  // The Where / How row: labelled chips with full values, never clipped.
  const details = window.getByTestId("new-task-details");
  await expect(details.getByTestId("new-task-where")).toHaveText(
    /Repository\s*fixture/,
  );
  await expect(details.getByTestId("new-task-base")).toHaveText(/Base\s*main/);
  await expect(details.getByTestId("new-task-agent")).toHaveText(/Agent\s*Pi/);
  await expect(details.getByTestId("new-task-model")).toHaveText(
    /Model\s*claude-opus-4-8/,
  );
  await expect(details.getByTestId("new-task-thinking")).toHaveText(
    /Thinking\s*Medium/,
  );
  await window
    .getByTestId("new-task-prompt-input")
    .fill("A fairly long prompt so the derived branch name gets long too");
  const clipped = () =>
    window.evaluate(() => {
      const nodes = [
        ...document.querySelectorAll(
          '[data-testid="new-task-details"] [data-chip-value]',
        ),
        ...document.querySelectorAll('[data-testid="new-task-details"] > *'),
        ...document.querySelectorAll('[data-testid="new-task-branch-preview"]'),
      ];
      return {
        values: document.querySelectorAll(
          '[data-testid="new-task-details"] [data-chip-value]',
        ).length,
        clipped: nodes
          .filter((node) => node.scrollWidth > node.clientWidth)
          .map((node) => node.textContent),
      };
    });
  expect(await clipped()).toEqual({ values: 5, clipped: [] });
  await expect(window.getByTestId("new-task-branch-preview")).toContainText(
    "a-fairly-long-prompt-so-the-derived-branch-name-",
  );

  // Options: a plain switch for permission prompts (default on, from
  // config); the chip names what differs from the default.
  const optionsChip = window.getByTestId("new-task-options");
  await expect(optionsChip).toHaveText("Options");
  await openOptions(window);
  const bypass = window.getByTestId("new-task-bypass");
  await expect(bypass).toHaveAttribute("aria-checked", "true");
  await bypass.click();
  await expect(bypass).toHaveAttribute("aria-checked", "false");
  await expect(optionsChip).toHaveText(/Options\s*· skip prompts: off/);
  await expect(optionsChip).toHaveAttribute("data-bypass", "false");
  await window.keyboard.press("Escape");
  await expect(window.getByTestId("new-task-options-menu")).toHaveCount(0);
  await chooseParent(window, "Parked Work");
  await expect(optionsChip).toContainText("parent: Parked Work");
  // A parent makes Run in background the default.
  await expect(start).toHaveAttribute("data-action", "background");
  expect((await clipped()).clipped).toEqual([]);

  // A Development draft hides the PR field until "Attach a PR…".
  await expect(window.getByTestId("new-task-pr-url-input")).toHaveCount(0);
  await window.getByTestId("new-task-attach-pr").click();
  await expect(window.getByTestId("new-task-pr-url-input")).toBeFocused();
  await expect(window.getByTestId("new-task-attach-pr")).toHaveCount(0);
  await window.getByTestId("new-task-pr-remove").click();
  await expect(window.getByTestId("new-task-pr-url-input")).toHaveCount(0);

  await window.getByTestId("sidebar-draft-close").click();
  await window.getByTestId("confirm-dialog-confirm").click();
  await expect(window.getByTestId("new-task-composer")).toHaveCount(0);
  await app.evaluate(({ BrowserWindow }, [width, height]) => {
    BrowserWindow.getAllWindows()[0]?.setSize(width ?? 1280, height ?? 800);
  }, originalSize);
  await window.getByTestId("board-button").click();
  await expect(window.getByTestId("board-view")).toBeVisible();
});

test("s on a selected parked card (cards carry no workflow buttons) creates its worktree and moves it to In progress", async () => {
  const card = cardLocator("Parked Work");
  const taskId = await cardTaskId(card);
  await expect(
    card.locator('button:not([data-testid="card-archive-button"])'),
  ).toHaveCount(0);
  await selectCard(window, taskId);
  await window.keyboard.press("s");

  await expect(
    window
      .getByTestId("column-in-progress-cards")
      .locator(`[data-testid="card-${taskId}"]`),
  ).toBeVisible();
  await expect(card).toContainText(/parked-work-[a-z0-9]{6}/);
  expect(taskWorktrees()).toHaveLength(1);
  expect(taskWorktrees()[0]).toContain("parked-work-");
});

test("Start now lands in In progress with a worktree, and the prompt reaches the first pi pane as its argument", async () => {
  const prompt = "Fix the 'flaky' test\nthen report $HOME";
  await submitNewTask({ title: "Started Work", destination: "start", prompt });

  const card = cardLocator("Started Work");
  await expect(
    window.getByTestId("column-in-progress-cards").filter({ has: card }),
  ).toBeVisible();
  await expect(card).toContainText(/started-work-[a-z0-9]{6}/);
  expect(
    taskWorktrees().filter((dir) => dir.includes("started-work-")),
  ).toHaveLength(1);

  const taskId = await cardTaskId(card);
  await card.click();
  await expect(window.getByTestId("workspace-view")).toBeVisible();
  const panel = window
    .getByTestId(`task-workspace-${taskId}`)
    .getByTestId("terminal-panel")
    .first();
  // argv reached pi verbatim: the task's pre-assigned session id first
  // (`--session-id <id>`), then the `--` guard, multiline intact, nothing
  // shell-expanded ($HOME stays literal).
  await expect(panel).toContainText("PI-ARGC:4", { timeout: 20_000 });
  await expect(panel).toContainText("PI-ARG:--session-id");
  await expect(panel).toContainText("PI-ARG:--");
  await expect(panel).toContainText("PI-ARG:Fix the 'flaky' test");
  await expect(panel).toContainText("then report $HOME");
});

test("the workspace header's refresh icon triggers a refresh that updates the board", async () => {
  // Still focused on "Started Work" from the previous test.
  const card = cardLocator("Started Work");
  const taskId = await cardTaskId(card);
  await expect(card.getByTestId("badge-pr")).toHaveCount(0);

  writePr(42);
  const button = window
    .getByTestId(`task-workspace-${taskId}`)
    .getByTestId("workspace-refresh-button");
  await button.click();

  // The refresh's board-changed push lands while the workspace is showing;
  // the (still-mounted) board reflects it.
  await window.getByTestId("board-button").click();
  await expect(card.getByTestId("badge-pr")).toContainText("PR #42", {
    timeout: 10_000,
  });
});

test("the board header's Refresh button shows a busy state and triggers a board update", async () => {
  const card = cardLocator("Started Work");
  writePr(43);
  const button = window.getByTestId("board-refresh-button");
  await button.click();
  await expect(button).toHaveAttribute("aria-busy", "true");
  await expect(card.getByTestId("badge-pr")).toContainText("PR #43", {
    timeout: 10_000,
  });
  await expect(button).toHaveAttribute("aria-busy", "false");
});

test("Cmd/Ctrl+N from the board opens the draft at the top of the sidebar; a prompt-only Start turns it into the focused task with a derived title", async () => {
  await expect(window.getByTestId("board-view")).toBeVisible();
  await window.keyboard.press("ControlOrMeta+N");

  // Leaves the board for the workspace view: draft row pinned first + composer.
  await expect(window.getByTestId("workspace-view")).toBeVisible();
  await expect(window.getByTestId("board-view")).toBeHidden();
  const draftRow = window.getByTestId("sidebar-draft-row");
  await expect(draftRow).toBeVisible();
  await expect(
    window.getByTestId("sidebar-list").locator("> :first-child"),
  ).toHaveAttribute("data-testid", "sidebar-draft-row");
  await expect(draftRow).toContainText("New task");
  await expect(window.getByTestId("new-task-composer")).toBeVisible();

  // Prompt only, no title: the derived title labels the draft live.
  await window
    .getByTestId("new-task-prompt-input")
    .fill("Derive my title from this line\nand ignore the rest");
  await expect(draftRow).toContainText("Derive my title from this line");
  // From a page (Inbox, Costs), the draft row brings the composer back.
  for (const page of ["inbox", "costs"] as const) {
    await window.getByTestId(`${page}-button`).click();
    await expect(window.getByTestId(`${page}-view`)).toBeVisible();
    await draftRow.click();
    await expect(window.getByTestId(`${page}-view`)).toBeHidden();
    await expect(window.getByTestId("new-task-composer")).toBeVisible();
  }
  // Chat in the repository: no worktree, pi runs in the checkout itself.
  await window.getByTestId("new-task-type-chat").click();
  await chooseWhere(window, REPO_ID);
  await expect(window.getByTestId("new-task-where-hint")).toContainText(
    "no branch or worktree",
  );
  await expect(window.getByTestId("new-task-branch-preview")).toHaveCount(0);
  const worktreesBefore = taskWorktrees().length;
  await window.getByTestId("new-task-submit").click();

  // The draft row became the real task, focused, in the workspace.
  await expect(draftRow).toHaveCount(0);
  await expect(window.getByTestId("new-task-composer")).toHaveCount(0);
  const row = window
    .locator('[data-testid^="sidebar-task-row-"]')
    .filter({ hasText: "Derive my title from this line" });
  await expect(row).toHaveAttribute("data-selected", "true");
  // Top of its group (where the draft row was).
  expect(await row.evaluate((el) => el.previousElementSibling === null)).toBe(
    true,
  );
  const taskId = (await row.getAttribute("data-task-id")) ?? "";
  await expect(window.getByTestId(`task-workspace-${taskId}`)).toBeVisible();
  // The chat runs pi with the prompt in the repository's own checkout,
  // and no worktree was created.
  const panel = window
    .getByTestId(`task-workspace-${taskId}`)
    .getByTestId("terminal-panel")
    .first();
  await expect(panel).toContainText("PI-ARG:Derive my title from this line", {
    timeout: 20_000,
  });
  await expect(panel).toContainText(`PI-CWD:${realpathSync(repoCheckout)}`);
  expect(taskWorktrees()).toHaveLength(worktreesBefore);
  // Chat is never sticky: the next draft opens on the default type.
  await window.keyboard.press("ControlOrMeta+N");
  await expect(window.getByTestId("new-task-type-development")).toHaveAttribute(
    "data-selected",
    "true",
  );
  await window.getByTestId("sidebar-draft-close").click();
});

test("moving to another task while a Start is still starting keeps you there: the started task joins the rail without taking focus", async () => {
  // Holds the new worktree's checkout until the test releases it.
  const hook = path.join(repoCheckout, ".git", "hooks", "post-checkout");
  const release = path.join(root, "release-checkout");
  writeFileSync(
    hook,
    `#!/bin/sh\nwhile [ ! -e '${release}' ]; do sleep 0.1; done\n`,
  );
  chmodSync(hook, 0o755);
  try {
    await window.keyboard.press("ControlOrMeta+N");
    await window.getByTestId("new-task-title-input").fill("Slow Start");
    await chooseWhere(window, REPO_ID);
    await window.getByTestId("new-task-submit").click();

    const rows = window.locator('[data-testid^="sidebar-task-row-"]');
    const elsewhere = rows.filter({ hasText: "Started Work" });
    await elsewhere.click();
    await expect(elsewhere).toHaveAttribute("data-selected", "true");
    const draftRow = window.getByTestId("sidebar-draft-row");
    await expect(draftRow).toBeVisible();

    writeFileSync(release, "");
    await expect(draftRow).toHaveCount(0, { timeout: 20_000 });
    const started = rows.filter({ hasText: "Slow Start" });
    await expect(started).toBeVisible();
    await expect(started).not.toHaveAttribute("data-selected");
    await expect(elsewhere).toHaveAttribute("data-selected", "true");
  } finally {
    writeFileSync(release, "");
    rmSync(hook, { force: true });
  }
});

test("Open folder runs a task in place, and the picked model, thinking level and a pasted screenshot all reach the first pi launch", async () => {
  test.skip(
    process.platform !== "darwin",
    "nativeImage clipboard seeding only reliable on macOS",
  );
  await window.keyboard.press("ControlOrMeta+N");
  await expect(window.getByTestId("new-task-composer")).toBeVisible();
  await window.getByTestId("new-task-title-input").fill("Folder Work");

  // Open folder… (native dialog stubbed by HARBORMASTER_E2E_PICK_FOLDER):
  // a plain folder is registered and becomes the Where, running in place.
  await window.getByTestId("new-task-where").click();
  await window.getByTestId("new-task-where-open-folder").click();
  await expect(window.getByTestId("new-task-where")).toHaveAttribute(
    "data-where",
    /^folder:.*\/notes$/,
  );
  await expect(window.getByTestId("new-task-composer")).toContainText(
    "Runs in place",
  );

  // Agent · Model · Thinking chips: a non-default model and thinking level.
  await expect(window.getByTestId("new-task-agent")).toHaveText(/Agent\s*Pi/);
  await expect(window.getByTestId("new-task-model")).toHaveText(
    /Model\s*claude-opus-4-8/,
  );
  await window.getByTestId("new-task-model").click();
  await window
    .locator(
      '[data-testid="new-task-model-option"][data-model="anthropic/claude-haiku-4-5"]',
    )
    .click();
  await expect(window.getByTestId("new-task-thinking")).toHaveText(
    /Thinking\s*Medium/,
  );
  await window.getByTestId("new-task-thinking").click();
  await window
    .locator('[data-testid="new-task-thinking-option"][data-thinking="high"]')
    .click();
  await expect(window.getByTestId("new-task-model")).toHaveText(
    /Model\s*claude-haiku-4-5/,
  );
  await expect(window.getByTestId("new-task-thinking")).toHaveText(
    /Thinking\s*High/,
  );

  // Paste a screenshot into the prompt: the saved temp path lands inline.
  const prompt = window.getByTestId("new-task-prompt-input");
  await prompt.fill("Compare");
  await prompt.focus();
  // The image goes on the app's private test clipboard (main resolves the
  // paste from it), and the paste event carries an image like Chromium's
  // would; the system clipboard is never touched.
  await writeTestClipboardImage(app, TINY_PNG_BASE64);
  await prompt.evaluate((element, base64) => {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], "image.png", { type: "image/png" }));
    element.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData: data,
        bubbles: true,
        cancelable: true,
      }),
    );
  }, TINY_PNG_BASE64);
  await expect(prompt).toHaveValue(
    /^Compare \S*clipboard-\d{4}-\d{2}-\d{2}-\d{6}-[0-9A-F]{8}\.png$/,
  );

  await window.getByTestId("new-task-submit").click();
  await expect(window.getByTestId("new-task-composer")).toHaveCount(0);

  const row = window
    .locator('[data-testid^="sidebar-task-row-"]')
    .filter({ hasText: "Folder Work" });
  const taskId = (await row.getAttribute("data-task-id")) ?? "";
  const panel = window
    .getByTestId(`task-workspace-${taskId}`)
    .getByTestId("terminal-panel")
    .first();
  await expect(panel).toContainText("PI-ARG:--model", { timeout: 20_000 });
  await expect(panel).toContainText("PI-ARG:anthropic/claude-haiku-4-5");
  await expect(panel).toContainText("PI-ARG:--thinking");
  await expect(panel).toContainText("PI-ARG:high");
  // Ran in the folder itself, and the prompt points at the task's own copy.
  await expect(panel).toContainText(/PI-CWD:\S*\/notes/);
  await expect(panel).toContainText(/PI-ARG:Compare \S*task-attachments/);
});

test("Review type: a PR URL in a Development prompt offers Review on it; a pasted PR URL resolves into a PR card, Repository / Base / branch follow the PR, and Start creates a reviewer task on the PR head", async () => {
  await window.keyboard.press("ControlOrMeta+N");
  const composer = window.getByTestId("new-task-composer");
  await expect(composer).toHaveAttribute("data-type", "development");
  await window
    .getByTestId("new-task-prompt-input")
    .fill(`review ${REVIEW_PR_URL}`);
  await window.getByTestId("new-task-review-suggestion").click();
  await expect(composer).toHaveAttribute("data-type", "review");
  await expect(window.getByTestId("new-task-pr-card")).toContainText(
    "#7 \u00B7 Tighten the parser",
  );
  await expect(window.getByTestId("new-task-review-suggestion")).toHaveCount(0);

  await window.getByTestId("new-task-pr-remove").click();
  const url = window.getByTestId("new-task-pr-url-input");
  await expect(url).toBeFocused();
  await expect(window.getByTestId("new-task-prompt-input")).toHaveAttribute(
    "placeholder",
    "What should the review focus on?",
  );
  await expect(window.getByTestId("new-task-blocker")).toHaveText(
    "Paste a pull request URL to start",
  );

  // Not a PR: the error shows inline and the field stays editable.
  await url.fill("https://github.com/test/review/issues/7");
  await expect(window.getByTestId("new-task-pr-error")).toContainText(
    "Not a pull request URL",
  );
  await expect(url).toBeEditable();
  await url.fill(REVIEW_PR_URL);
  const card = window.getByTestId("new-task-pr-card");
  await expect(card).toContainText(
    "#7 \u00B7 Tighten the parser \u00B7 by octo \u00B7 octo/parser \u2192 main",
  );
  await expect(window.getByTestId("new-task-pr-error")).toHaveCount(0);
  // Someone else's PR: the role defaults to Reviewer.
  await expect(window.getByTestId("new-task-pr-role")).toHaveAttribute(
    "data-role",
    "reviewer",
  );
  // Repository, Base and the branch are the PR's, read-only.
  const where = window.getByTestId("new-task-where");
  await expect(where).toHaveAttribute("data-readonly", "true");
  await expect(where).toHaveAttribute("data-where", `repo:${REVIEW_REPO_ID}`);
  await expect(where).toHaveText(/Repository\s*review/);
  await expect(window.getByTestId("new-task-base")).toHaveText(/Base\s*main/);
  await expect(window.getByTestId("new-task-branch-preview")).toHaveText(
    /octo\/parser\s*\u2190\s*main/,
  );
  await expect(window.getByTestId("new-task-title-input")).toHaveAttribute(
    "placeholder",
    "Review: Tighten the parser",
  );
  await window
    .getByTestId("new-task-prompt-input")
    .fill("Focus on the error paths");
  await window.getByTestId("new-task-submit").click();
  await expect(window.getByTestId("new-task-composer")).toHaveCount(0);

  let taskId = "";
  await expect
    .poll(async () => {
      const columns = await window.evaluate(() =>
        window.harbormaster.core.listBoard(),
      );
      const task = columns
        .flatMap((column) => column.groups.flatMap((g) => g.tasks))
        .find((candidate) => candidate.title === "Review: Tighten the parser");
      taskId = task?.id ?? "";
      return task
        ? {
            repositoryId: task.repositoryId,
            branch: task.branch,
            number: task.pr?.number,
            role: task.pr?.role,
            phase: task.phase,
          }
        : null;
    })
    .toEqual({
      repositoryId: REVIEW_REPO_ID,
      branch: "octo/parser",
      number: 7,
      role: "reviewer",
      phase: "in-progress",
    });
  // Started: its worktree is on the PR head, detached (a reviewer never
  // takes the branch, which an author's worktree may hold).
  const binding = await window.evaluate(
    (id) => window.harbormaster.core.getTaskWorkspace(id),
    taskId,
  );
  const worktree = binding?.worktreePath ?? "";
  expect(git(["rev-parse", "HEAD"], worktree).trim()).toBe(reviewHead);
  expect(git(["branch", "--show-current"], worktree).trim()).toBe("");
  expect(binding?.detached).toBe(true);

  const chip = window
    .getByTestId(`sidebar-task-row-${taskId}`)
    .getByTestId("pr-chip");
  await expect(chip).toHaveText("re-review #7");
  await expect(chip).toHaveAttribute(
    "title",
    /Your review was requested again/,
  );
  await expect(chip).toHaveClass(/text-status-needsYou/);
  const resize = window.getByTestId("sidebar-resize-handle");
  await resize.press("Shift+ArrowLeft");
  await resize.press("Shift+ArrowLeft");
  await expect(window.getByTestId("sidebar")).toHaveCSS("width", "220px");
  await expect(chip).toBeInViewport({ ratio: 1 });

  await window.getByTestId("board-button").click();
  await expect(
    window.getByTestId(`card-${taskId}`).getByTestId("badge-rereview"),
  ).toHaveText("re-review requested");
  await window.getByTestId("board-button").click();
  await expect(window.getByTestId("board-view")).toBeHidden();

  writePr(7, {
    url: REVIEW_PR_URL,
    headRefOid: reviewHead,
    viewerLatestReview: { state: "COMMENTED" },
    viewerLatestReviewRequest: null,
  });
  await window.evaluate(() => window.harbormaster.core.refresh());
  await expect(chip).toHaveText("review #7");
  await expect(window.getByTestId("sidebar")).toHaveCSS("width", "220px");
  await expect(chip).toBeInViewport({ ratio: 1 });
  await resize.dblclick();

  await expect(chip).toHaveAttribute("data-pr-url", REVIEW_PR_URL);
  await chip.click({ button: "right" });
  const menu = window.getByTestId("sidebar-row-context-menu");
  await expect(menu).toBeVisible();
  await menu
    .getByTestId("sidebar-row-context-menu-item-copy-github-link")
    .click();
  await expect.poll(() => readTestClipboardText(app)).toBe(REVIEW_PR_URL);
});

// Last in this file on purpose: it walks "Started Work" through the board.
test("the refresh tick runs the default rules: a requested review moves the card to In review (Waiting), changes requested on the head sends it back to In progress, a merge parks it in Deploying", async () => {
  await window.getByTestId("board-button").click();
  await expect(window.getByTestId("board-view")).toBeVisible();
  const card = cardLocator("Started Work");
  const inColumn = (column: string) =>
    window.getByTestId(`column-${column}-cards`).filter({ has: card });
  const refresh = () =>
    window.evaluate(() => window.harbormaster.core.refresh());

  writePr(44, { reviewRequests: [{ login: "reviewer" }] });
  await refresh();
  await expect(inColumn("waiting")).toHaveCount(1);
  await expect(
    window
      .getByTestId("column-waiting-cards")
      .getByTestId("group-primary-label")
      .filter({ hasText: "In review" }),
  ).toBeVisible();

  writePr(44, {
    reviewDecision: "CHANGES_REQUESTED",
    reviews: [
      {
        state: "CHANGES_REQUESTED",
        commit: { oid: "abc1234" },
        author: { login: "reviewer" },
        authorAssociation: "MEMBER",
      },
    ],
  });
  await refresh();
  await expect(inColumn("in-progress")).toHaveCount(1);

  writePr(44, { state: "MERGED", mergeCommit: { oid: "fedcba9876543" } });
  await refresh();
  await expect(inColumn("waiting")).toHaveCount(1);
  await expect(
    window
      .getByTestId("column-waiting-cards")
      .getByTestId("group-primary-label")
      .filter({ hasText: "Deploying" }),
  ).toBeVisible();
});
