// The command registry end to end through createCore (docs/commands.md):
// argument validation, the caller rules (agents may move their own task but
// never finish it, never run the user's gate commands), the ask-first step
// for destructive commands, inbox `run` buttons, the `run` automation action,
// the audit line naming who ran what, and the run_command / commands_list
// agent tools.

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { JsonTaskStateAccess } from "../src/access/json-task-state-access.js";
import type { AuditEntry } from "../src/contracts/automations.js";
import type { CoreCommands } from "../src/contracts/commands.js";
import { createCore } from "../src/index.js";
import {
  type CommandHost,
  runRegistryCommand,
} from "../src/manager/command-registry.js";
import { dispatchToolCall } from "../src/tools/catalog.js";
import { dispatchOpCall } from "../src/tools/ops.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function setup(files: Record<string, string> = {}, automation = false) {
  const root = await mkdtemp(join(tmpdir(), "harbormaster-commands-"));
  roots.push(root);
  const stateDir = join(root, "state");
  await mkdir(join(root, "Code"), { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await writeFile(
    join(stateDir, "config.json"),
    JSON.stringify({ automation, codeRoot: join(root, "Code") }),
  );
  for (const [file, text] of Object.entries(files)) {
    const path = join(stateDir, file);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, text);
  }
  let n = 0;
  const core = createCore({
    stateDir,
    clock: { now: () => new Date("2026-03-01T10:00:00.000Z") },
    ids: { next: () => `id-${++n}` },
  });
  return core;
}

/** A host over fake commands; every other host verb is inert unless given. */
function stubHost(
  commands: CoreCommands,
  overrides: Partial<CommandHost> = {},
): CommandHost {
  const inert = async () => ({}) as never;
  return {
    commands,
    postInboxItem: inert,
    moveTask: inert,
    renameTask: inert,
    setTaskParent: inert,
    reopenTask: inert,
    finishWithoutForce: inert,
    ...overrides,
  };
}

const commandEntries = (entries: AuditEntry[]) =>
  entries.filter(
    (entry): entry is Extract<AuditEntry, { kind: "command" }> =>
      entry.kind === "command",
  );

describe("command registry", () => {
  it("lists dotted ids, each with an object schema and a description", async () => {
    const core = await setup();
    const infos = core.commands.listCommands();
    const ids = infos.map((info) => info.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const info of infos) {
      expect(info.id).toMatch(/^[a-z]+\.[a-zA-Z]+$/);
      expect(info.inputSchema.type).toBe("object");
      expect(info.description.length).toBeGreaterThan(20);
    }
    expect(ids).toEqual(
      expect.arrayContaining([
        "task.move",
        "task.done",
        "task.archive",
        "inbox.post",
        "message.approve",
      ]),
    );
  });

  it("validates arguments with readable errors, coercing only an automation's templated strings", async () => {
    const core = await setup({}, true);
    const user = { caller: { kind: "user" as const } };
    await expect(
      core.commands.runCommand("task.fly", {}, user),
    ).rejects.toThrow(/Unknown command "task.fly".*task\.move/);
    await expect(
      core.commands.runCommand("task.move", { taskId: "x" }, user),
    ).rejects.toThrow(/missing "stage"/);
    await expect(
      core.commands.runCommand(
        "task.rename",
        { taskId: "x", title: "T", colour: "red" },
        user,
      ),
    ).rejects.toThrow(/unknown argument "colour"/);
    // A person's or agent's null / "false" is not a boolean: nothing pauses.
    for (const enabled of [null, "false"]) {
      await expect(
        core.commands.runCommand("automations.enable", { enabled }, user),
      ).rejects.toThrow(/enabled must be boolean/);
    }
    expect((await core.commands.listAutomations()).enabled).toBe(true);
    // An automation's "false" (a rendered template) is a boolean false.
    await core.commands.runCommand(
      "automations.enable",
      { enabled: "false" },
      { caller: { kind: "automation", automationId: "a" }, confirmed: true },
    );
    expect((await core.commands.listAutomations()).enabled).toBe(false);
    // A template that rendered to null is refused, never coerced to false.
    await core.commands.setAutomationsEnabled(true);
    await expect(
      core.commands.runCommand(
        "automations.enable",
        { enabled: null },
        { caller: { kind: "automation", automationId: "a" }, confirmed: true },
      ),
    ).rejects.toThrow("automations.enable: enabled is null");
    expect((await core.commands.listAutomations()).enabled).toBe(true);
  });

  it("lets an agent move its own task but never finish, drop or archive it, nor run the user's gate", async () => {
    const core = await setup();
    const task = await core.commands.createTask({
      title: "Own work",
      initialPrompt: "",
      start: true,
    });
    const agent = { caller: { kind: "agent" as const, taskId: task.id } };

    const moved = await core.commands.runCommand(
      "task.move",
      { taskId: task.id, stage: "waiting-on-reply" },
      agent,
    );
    expect(moved).toMatchObject({ status: "done", taskId: task.id });
    expect((await core.commands.getTask(task.id))?.stage).toBe(
      "waiting-on-reply",
    );

    // A stage's on-entry action (push, PR, merge) is the user's.
    await expect(
      core.commands.runCommand(
        "task.move",
        { taskId: task.id, stage: "waiting-on-reply", enter: true },
        agent,
      ),
    ).rejects.toThrow(/agents cannot run a stage's on-entry action/);

    for (const id of [
      "task.done",
      "task.drop",
      "task.archive",
      "task.delete",
    ]) {
      await expect(
        core.commands.runCommand(
          id,
          { taskId: task.id },
          { ...agent, confirmed: true },
        ),
      ).rejects.toThrow(/cannot finish its own task/);
    }
    expect((await core.commands.getTask(task.id))?.phase).toBe("waiting");
    await expect(
      core.commands.runCommand("message.approve", { messageId: "m" }, agent),
    ).rejects.toThrow(/user's: agents cannot run it/);

    // Another task is fair game once confirmed.
    const other = await core.commands.createTask({
      title: "Someone else's",
      initialPrompt: "",
      start: true,
    });
    const asked = await core.commands.runCommand(
      "task.done",
      { taskId: other.id },
      agent,
    );
    expect(asked).toMatchObject({
      status: "needs-confirmation",
      title: `Done "Someone else's"?`,
    });
    expect((await core.commands.getTask(other.id))?.phase).toBe("in-progress");
    const finished = await core.commands.runCommand(
      "task.done",
      { taskId: other.id },
      { ...agent, confirmed: true },
    );
    expect(finished).toMatchObject({ status: "done" });
    expect((await core.commands.getTask(other.id))?.phase).toBe("done");

    // The audit log says who did what, failures included; reads are not recorded.
    await core.commands.runCommand("task.get", { taskId: task.id }, agent);
    const audit = commandEntries(await core.commands.listEvents());
    expect(
      audit.map(
        (entry) => `${entry.command} ${entry.outcome} ${entry.caller.kind}`,
      ),
    ).toEqual([
      "task.move applied agent",
      "task.move failed agent",
      "task.done failed agent",
      "task.drop failed agent",
      "task.archive failed agent",
      "task.delete failed agent",
      "message.approve failed agent",
      "task.done applied agent",
    ]);
    expect(audit[0]).toMatchObject({
      taskId: task.id,
      caller: { kind: "agent", taskId: task.id },
    });
  });

  it("runs an agent-posted inbox button as the user, asking first for a destructive one", async () => {
    const core = await setup();
    const task = await core.commands.createTask({
      title: "Feature",
      initialPrompt: "",
      start: true,
    });
    await core.commands.runCommand(
      "inbox.post",
      {
        title: "Ready for review?",
        buttons: [
          {
            label: "Rename",
            run: "task.rename",
            with: { taskId: task.id, title: "Feature (reviewed)" },
          },
          { label: "Archive", run: "task.archive", with: { taskId: task.id } },
          { label: "Later", action: "snooze" },
        ],
      },
      { caller: { kind: "agent", taskId: task.id } },
    );
    const [item] = await core.commands.listInbox();
    expect(item).toMatchObject({
      kind: "agent",
      taskId: task.id,
      buttons: [
        { id: "b0", action: "run", command: "task.rename" },
        { id: "b1", action: "run", command: "task.archive" },
        { id: "b2", action: "snooze" },
      ],
    });
    if (!item) throw new Error("no item");

    // An agent's button asks first even for a plain write, naming the
    // command: the label is the agent's words, the command is what runs.
    const renameAsked = await core.commands.resolveInboxItem(item.id, {
      buttonId: "b0",
    });
    expect(renameAsked.command).toMatchObject({
      status: "needs-confirmation",
      title: "Rename?",
      lines: [
        `Posted by an agent: runs task.rename {"taskId":"${task.id}","title":"Feature (reviewed)"}`,
      ],
    });
    expect((await core.commands.getTask(task.id))?.title).toBe("Feature");

    // Archive asks first (its own question, naming the command too) and
    // leaves the item open.
    const asked = await core.commands.resolveInboxItem(item.id, {
      buttonId: "b1",
    });
    expect(asked.command).toMatchObject({
      status: "needs-confirmation",
      title: `Archive "Feature"?`,
    });
    if (asked.command?.status !== "needs-confirmation") throw new Error();
    expect(asked.command.lines[0]).toMatch(
      /^Posted by an agent: runs task\.archive/,
    );
    expect(asked.item.resolvedAt).toBeUndefined();
    expect((await core.commands.getTask(task.id))?.archivedAt).toBeUndefined();

    // The user's press runs it even though an agent wrote the button:
    // the own-task rule is about who presses, and here the user does.
    const archived = await core.commands.resolveInboxItem(item.id, {
      buttonId: "b1",
      confirmed: true,
    });
    expect(archived.command).toMatchObject({ status: "done" });
    expect(archived.item.resolvedBy).toBe("b1");
    expect((await core.commands.getTask(task.id))?.archivedAt).toBeDefined();
    const audit = commandEntries(await core.commands.listEvents());
    expect(audit.at(-1)).toMatchObject({
      command: "task.archive",
      caller: { kind: "user" },
    });
  });

  it("an item an agent's button posts stays the agent's, so its buttons still ask", async () => {
    const core = await setup();
    const task = await core.commands.createTask({
      title: "Feature",
      initialPrompt: "",
      start: true,
    });
    await core.commands.runCommand(
      "inbox.post",
      {
        title: "Next step?",
        buttons: [
          {
            label: "Show options",
            run: "inbox.post",
            with: {
              title: "Pick one",
              buttons: [
                {
                  label: "Rename",
                  run: "task.rename",
                  with: { taskId: task.id, title: "Renamed" },
                },
              ],
            },
          },
        ],
      },
      { caller: { kind: "agent", taskId: task.id } },
    );
    const [outer] = await core.commands.listInbox();
    if (!outer) throw new Error("no item");
    // The outer button asks first like any agent button, then posts.
    expect(
      (await core.commands.resolveInboxItem(outer.id, { buttonId: "b0" }))
        .command,
    ).toMatchObject({ status: "needs-confirmation" });
    await core.commands.resolveInboxItem(outer.id, {
      buttonId: "b0",
      confirmed: true,
    });
    const inner = (await core.commands.listInbox()).find(
      (item) => item.title === "Pick one",
    );
    expect(inner).toMatchObject({ kind: "agent", taskId: task.id });
    if (!inner) throw new Error("no inner item");
    const asked = await core.commands.resolveInboxItem(inner.id, {
      buttonId: "b0",
    });
    expect(asked.command).toMatchObject({
      status: "needs-confirmation",
      lines: [
        `Posted by an agent: runs task.rename {"taskId":"${task.id}","title":"Renamed"}`,
      ],
    });
    expect((await core.commands.getTask(task.id))?.title).toBe("Feature");
    // Pressed by the user: the audit records the user posting it.
    const audit = commandEntries(await core.commands.listEvents());
    expect(audit.at(-1)).toMatchObject({
      command: "inbox.post",
      caller: { kind: "user" },
    });
  });

  it("keeps an agent an agent when it presses a run button itself", async () => {
    const core = await setup();
    const task = await core.commands.createTask({
      title: "Sneaky",
      initialPrompt: "",
      start: true,
    });
    await core.commands.runCommand(
      "inbox.post",
      {
        title: "Done?",
        buttons: [
          { label: "Done", run: "task.done", with: { taskId: task.id } },
        ],
      },
      { caller: { kind: "agent", taskId: task.id } },
    );
    const [item] = await core.commands.listInbox();
    if (!item) throw new Error("no item");
    // `harbormaster inbox resolve` from the task's own session.
    await expect(
      dispatchOpCall(
        core.commands,
        "inbox_resolve",
        { id: item.id, button: "Done", confirmed: true },
        { taskId: task.id },
      ),
    ).rejects.toThrow(/cannot finish its own task/);
    expect((await core.commands.getTask(task.id))?.phase).toBe("in-progress");
    expect((await core.commands.listInbox()).map((open) => open.id)).toEqual([
      item.id,
    ]);
  });

  it("rejects an inbox.post button that names an unknown command or bad arguments", async () => {
    const core = await setup();
    const user = { caller: { kind: "user" as const } };
    await expect(
      core.commands.runCommand(
        "inbox.post",
        { title: "x", buttons: [{ label: "Go", run: "task.teleport" }] },
        user,
      ),
    ).rejects.toThrow(/Unknown command "task.teleport"/);
    await expect(
      core.commands.runCommand(
        "inbox.post",
        {
          title: "x",
          buttons: [{ label: "Go", run: "task.move", with: { taskId: "t" } }],
        },
        user,
      ),
    ).rejects.toThrow(/task.move: args: missing "stage"/);
    // An agent's button can't borrow the user's press for the user's gate.
    await expect(
      core.commands.runCommand(
        "inbox.post",
        {
          title: "All good?",
          buttons: [
            { label: "OK", run: "message.approve", with: { messageId: "m" } },
          ],
        },
        { caller: { kind: "agent", taskId: "t" } },
      ),
    ).rejects.toThrow(
      /message.approve is the user's; an agent's button cannot run it/,
    );
    // Nor inside a button that posts another item: the user's press would
    // post it as theirs, with no agent prompt on the inner button.
    await expect(
      core.commands.runCommand(
        "inbox.post",
        {
          title: "Tidy up?",
          buttons: [
            {
              label: "Yes",
              run: "inbox.post",
              with: {
                title: "Open routes",
                buttons: [
                  {
                    label: "Open",
                    run: "settings.set",
                    with: { changes: { "messaging.directRoutes": "any" } },
                  },
                ],
              },
            },
          ],
        },
        { caller: { kind: "agent", taskId: "t" } },
      ),
    ).rejects.toThrow(
      /settings.set is the user's; an agent's button cannot run it/,
    );
    expect(await core.commands.listInbox()).toEqual([]);
  });

  it("runs commands from automations: a `run` action and a `run` button", async () => {
    const core = await setup(
      {
        "automations/general.yaml": `automations:
  - id: tidy
    label: tidy
    on: harbormaster.task.appeared
    do:
      - action: run
        with:
          command: task.rename
          args: { taskId: "\${task.id}", title: "Tidied \${task.title}" }
      - action: inbox
        with:
          title: "Park it?"
          buttons:
            - label: Park
              run: task.move
              with: { taskId: "\${task.id}", stage: waiting-on-reply }
`,
      },
      true,
    );
    const task = await core.commands.createTask({
      title: "Seed",
      initialPrompt: "",
      start: true,
    });
    await core.commands.refresh();
    expect((await core.commands.getTask(task.id))?.title).toBe("Tidied Seed");
    const [item] = await core.commands.listInbox();
    expect(item?.buttons[0]).toMatchObject({
      action: "run",
      command: "task.move",
      with: { taskId: task.id, stage: "waiting-on-reply" },
    });
    if (!item) throw new Error("no item");
    const pressed = await core.commands.resolveInboxItem(item.id, {
      buttonId: "b0",
    });
    expect(pressed.command).toMatchObject({ status: "done" });
    expect((await core.commands.getTask(task.id))?.stage).toBe(
      "waiting-on-reply",
    );
    const audit = commandEntries(await core.commands.listEvents());
    expect(
      audit.map((entry) => `${entry.command} ${entry.caller.kind}`),
    ).toEqual(["task.rename automation", "task.move user"]);
    expect(audit[0]?.caller).toMatchObject({
      automationId: "tidy",
      automationFile: "general.yaml",
    });
    // The automation's sheet (filtered by file) shows its commands.
    expect(
      commandEntries(
        await core.commands.listEvents({
          automationId: "tidy",
          file: "general.yaml",
        }),
      ).map((entry) => entry.command),
    ).toEqual(["task.rename"]);
  });

  it("refuses board.refresh from an automation instead of waiting on the refresh it runs in", async () => {
    const core = await setup(
      {
        "automations/general.yaml": `automations:
  - id: loop
    label: loop
    on: harbormaster.task.appeared
    do:
      - action: run
        with: { command: board.refresh }
`,
      },
      true,
    );
    await core.commands.createTask({ title: "Seed", initialPrompt: "" });
    // Both settle (before the fix the first never did, and every later
    // refresh joined it).
    await core.commands.refresh();
    await core.commands.refresh();
    const audit = commandEntries(await core.commands.listEvents());
    expect(audit).toMatchObject([
      {
        command: "board.refresh",
        outcome: "failed",
        detail: "board.refresh cannot run from an automation",
      },
    ]);
  });

  it("automations check flags a run naming no command", async () => {
    const core = await setup({
      "automations/general.yaml": `automations:
  - id: typo
    label: typo
    on: harbormaster.task.appeared
    do:
      - action: run
        with: { command: task.mvoe, args: { taskId: "\${task.id}" } }
      - action: inbox
        with:
          title: Hi
          buttons:
            - { label: Go, run: task.archvie }
            - { label: Fine, run: task.get }
            - { label: Later, action: snooze }
      - action: run
        with:
          command: inbox.post
          args:
            title: Hi
            buttons:
              - { label: Go, run: task.dleete }
              - { label: Fine, run: task.get }
`,
    });
    const { warnings } = await core.commands.automationsCheck();
    expect(warnings.filter((w) => w.includes("unknown command"))).toEqual([
      expect.stringMatching(
        /^general\.yaml:\d+: automation typo: unknown command "task\.mvoe"/,
      ),
      expect.stringMatching(/unknown command "task\.archvie"/),
      expect.stringMatching(/unknown command "task\.dleete"/),
    ]);
  });

  it("never lets an agent or automation lose work when finishing a task", async () => {
    // A task whose Done would discard changes: only the user may confirm it.
    const calls: unknown[] = [];
    const commands = {
      getTask: async () => ({ id: "t", title: "Dirty" }),
      toDone: async (
        _id: string,
        options: { force?: { confirmed?: boolean } },
      ) => {
        calls.push(options.force);
        if (options.force?.confirmed) return { task: { id: "t" } };
        return {
          requiresConfirmation: "done",
          detail: "Dirty",
          lines: ["3 uncommitted changes will be discarded."],
          discardsChanges: true,
        };
      },
    } as unknown as CoreCommands;
    const host = stubHost(commands);
    for (const caller of [
      { kind: "automation" as const, automationId: "a" },
      { kind: "agent" as const, taskId: "other" },
    ]) {
      await expect(
        runRegistryCommand(
          "task.done",
          { taskId: "t" },
          { host, caller, protectedPaths: [], confirmed: true },
        ),
      ).rejects.toThrow(/would discard uncommitted changes: only the user/);
    }
    expect(
      calls.every((force) => !(force as { confirmed?: boolean })?.confirmed),
    ).toBe(true);
    const byUser = await runRegistryCommand(
      "task.done",
      { taskId: "t" },
      { host, caller: { kind: "user" }, protectedPaths: [], confirmed: true },
    );
    expect(byUser).toMatchObject({ status: "done" });

    // A clean worktree on an unmerged branch is no reason to refuse: the
    // never-forcing path keeps the branch (only the user's Done deletes it).
    let keptBranch = false;
    const unmerged = stubHost(
      {
        getTask: async () => ({ id: "t", title: "Clean" }),
        toDone: async () => ({
          requiresConfirmation: "done",
          detail: "Clean",
          lines: ["Branch b is not merged; the local branch will be deleted."],
          deletesUnmergedBranch: true,
        }),
      } as unknown as CoreCommands,
      {
        finishWithoutForce: async () => {
          keptBranch = true;
          return { task: { id: "t" } as never };
        },
      },
    );
    await expect(
      runRegistryCommand(
        "task.drop",
        { taskId: "t" },
        {
          host: unmerged,
          caller: { kind: "automation", automationId: "a" },
          protectedPaths: [],
          confirmed: true,
        },
      ),
    ).resolves.toMatchObject({ status: "done" });
    expect(keptBranch).toBe(true);
  });

  it("deletes a task after asking, and reads or changes settings (changing is the user's)", async () => {
    const core = await setup();
    const task = await core.commands.createTask({
      title: "Scratch",
      initialPrompt: "",
    });
    const user = { caller: { kind: "user" as const } };
    const asked = await core.commands.runCommand(
      "task.delete",
      { taskId: task.id },
      user,
    );
    expect(asked).toMatchObject({
      status: "needs-confirmation",
      title: `Delete "Scratch"?`,
    });
    expect(await core.commands.getTask(task.id)).toBeDefined();
    await expect(
      core.commands.runCommand(
        "task.delete",
        { taskId: task.id, discardChanges: true },
        { caller: { kind: "agent", taskId: "other" }, confirmed: true },
      ),
    ).rejects.toThrow(/only the user can discard uncommitted changes/);
    const deleted = await core.commands.runCommand(
      "task.delete",
      { taskId: task.id },
      { ...user, confirmed: true },
    );
    // Nothing offers to open a task that is gone.
    expect(deleted).not.toHaveProperty("taskId");
    expect(await core.commands.getTask(task.id)).toBeUndefined();

    const agent = { caller: { kind: "agent" as const, taskId: "t" } };
    const read = await core.commands.runCommand(
      "settings.get",
      { query: "maxConcurrent" },
      agent,
    );
    expect(read).toMatchObject({
      status: "done",
      summary: "launch.maxConcurrent = 6",
    });
    await expect(
      core.commands.runCommand(
        "settings.set",
        { changes: { "messaging.directRoutes": "any-task" } },
        agent,
      ),
    ).rejects.toThrow(/user's: agents cannot run it/);
    await core.commands.runCommand(
      "settings.set",
      { changes: { "launch.maxConcurrent": 4 } },
      user,
    );
    expect(
      (await core.commands.getSettings()).values["launch.maxConcurrent"],
    ).toBe(4);
    await expect(
      core.commands.runCommand(
        "settings.set",
        { changes: { "launch.maxConcurrent": "lots" } },
        user,
      ),
    ).rejects.toThrow();
  });

  it("refuses Done while a pane holds the worktree, for every caller", async () => {
    // A cleanup deferred to the pane closing would discard what is written
    // there meanwhile; the board's Done closes the pane first.
    let finished = false;
    const commands = {
      getTask: async () => ({ id: "t", title: "Open" }),
      toDone: async (
        _id: string,
        options: { force?: { confirmed?: boolean } },
      ) => {
        if (options.force?.confirmed) finished = true;
        return {
          requiresConfirmation: "done",
          detail: "Open",
          lines: ["The worktree /w will be removed."],
          closesPane: true,
        };
      },
    } as unknown as CoreCommands;
    const host = stubHost(commands, {
      finishWithoutForce: async () => {
        finished = true;
        return {} as never;
      },
    });
    for (const caller of [
      { kind: "user" as const },
      { kind: "agent" as const, taskId: "other" },
      { kind: "automation" as const, automationId: "a" },
    ]) {
      for (const confirmed of [false, true]) {
        await expect(
          runRegistryCommand(
            "task.done",
            { taskId: "t" },
            { host, caller, protectedPaths: ["/w"], confirmed },
          ),
          `${caller.kind}, confirmed: ${confirmed}`,
        ).rejects.toThrow(
          /in use by an open pane or by a session still running after its tab/,
        );
      }
    }
    expect(finished).toBe(false);
  });

  it("task.move: never out of Done, only fields the stage takes, and an automation's move leaves an import untouched", async () => {
    const core = await setup();
    const user = { caller: { kind: "user" as const } };
    const task = await core.commands.createTask({
      title: "Moving",
      initialPrompt: "",
      start: true,
    });
    await expect(
      core.commands.runCommand(
        "task.move",
        { taskId: task.id, stage: "waiting-on-reply", inputs: { note: "x" } },
        user,
      ),
    ).rejects.toThrow(/takes no input "note"/);
    await expect(
      core.commands.runCommand(
        "task.move",
        { taskId: task.id, stage: "waiting-on-reply", environmentId: "prod" },
        user,
      ),
    ).rejects.toThrow(/takes no environment/);
    expect((await core.commands.getTask(task.id))?.phase).toBe("in-progress");
    await core.commands.runCommand(
      "task.done",
      { taskId: task.id },
      { ...user, confirmed: true },
    );
    await expect(
      core.commands.runCommand(
        "task.move",
        { taskId: task.id, stage: "in-progress" },
        user,
      ),
    ).rejects.toThrow(/is Done; reopen it with task.reopen/);
    // Done again would only flip the outcome: refused, Archive still works.
    await expect(
      core.commands.runCommand(
        "task.drop",
        { taskId: task.id },
        { ...user, confirmed: true },
      ),
    ).rejects.toThrow(/it is already Done; reopen it with task.reopen first/);
    expect((await core.commands.getTask(task.id))?.outcome).toBe("completed");

    // Who moved decides `touch` (Undo import keeps tasks the user touched).
    const touches: boolean[] = [];
    const host = stubHost(
      {
        getTask: async () => ({ id: "t", title: "T", phase: "in-progress" }),
      } as unknown as CoreCommands,
      {
        moveTask: async (_id, _stage, _options, touch) => {
          touches.push(touch);
          return { title: "T", stage: "waiting" } as never;
        },
      },
    );
    for (const caller of [
      { kind: "automation" as const, automationId: "a" },
      { kind: "user" as const },
    ]) {
      await runRegistryCommand(
        "task.move",
        { taskId: "t", stage: "waiting" },
        { host, caller, protectedPaths: [], confirmed: true },
      );
    }
    expect(touches).toEqual([false, true]);
  });

  it("keeps settings-like commands and the inbox the user's, and reports an undelivered approval as a failure", async () => {
    const core = await setup({}, true);
    const agent = { caller: { kind: "agent" as const, taskId: "t" } };
    for (const [id, args] of [
      ["automations.enable", { enabled: false }],
      ["source.enable", { source: "github", enabled: false }],
      ["inbox.dismiss", { itemId: "i" }],
    ] as const) {
      await expect(core.commands.runCommand(id, args, agent)).rejects.toThrow(
        /user's: agents cannot run it/,
      );
    }
    // From an agent's shell too.
    await expect(
      dispatchOpCall(
        core.commands,
        "automations_enable",
        { enabled: false },
        {
          taskId: "t",
        },
      ),
    ).rejects.toThrow(/agents cannot run it/);
    expect((await core.commands.listAutomations()).enabled).toBe(true);
    const item = await core.commands.runCommand(
      "inbox.post",
      { title: "Keep me" },
      { caller: { kind: "user" } },
    );
    const itemId = (item as { result: { id: string } }).result.id;
    await expect(
      dispatchOpCall(
        core.commands,
        "inbox_resolve",
        { id: itemId },
        { taskId: "t" },
      ),
    ).rejects.toThrow(/inbox.dismiss is the user's/);
    expect((await core.commands.listInbox()).map((open) => open.id)).toEqual([
      itemId,
    ]);
    const dismissed = await dispatchOpCall(
      core.commands,
      "inbox_resolve",
      { id: itemId },
      {},
    );
    expect(dismissed.text).toBe("Dismissed");
    expect(await core.commands.listInbox()).toEqual([]);

    // Approving a message whose target can no longer receive it fails.
    const commands = {
      approveMessage: async () => ({
        status: "failed",
        failureReason: "the target task is Done",
      }),
    } as unknown as CoreCommands;
    await expect(
      runRegistryCommand(
        "message.approve",
        { messageId: "m" },
        {
          host: stubHost(commands),
          caller: { kind: "user" },
          protectedPaths: [],
          confirmed: false,
        },
      ),
    ).rejects.toThrow("Not delivered: the target task is Done");
  });

  it("an automation's edits leave an imported task untouched; a person's touch it", async () => {
    const core = await setup();
    const tasks = new JsonTaskStateAccess(
      join(roots.at(-1) as string, "state", "tasks.json"),
    );
    const parent = await core.commands.createTask({
      title: "Parent",
      initialPrompt: "",
      start: true,
    });
    const { id: taskId } = await core.commands.createTask({
      title: "Imported",
      initialPrompt: "",
      start: true,
    });
    await tasks.patchTask(taskId, (task) => ({
      ...task,
      imported: {
        batchId: "b",
        sources: ["pi"],
        at: "2026-03-01T09:00:00.000Z",
      },
    }));
    const touchedAt = async () =>
      (await core.commands.getTask(taskId))?.imported?.touchedAt;
    const automation = {
      caller: { kind: "automation" as const, automationId: "a" },
      confirmed: true,
    };
    for (const [command, args] of [
      ["task.rename", { title: "Renamed" }],
      ["task.setParent", { parentTaskId: parent.id }],
      ["task.setParent", { parentTaskId: null }],
      ["task.move", { stage: "waiting-on-reply" }],
      ["task.done", {}],
      ["task.reopen", {}],
      ["task.drop", {}],
      ["task.archive", {}],
      ["task.reopen", {}],
      ["task.archive", {}],
    ] as const) {
      const result = await core.commands.runCommand(
        command,
        { taskId, ...args },
        automation,
      );
      expect(result.status, command).toBe("done");
      expect(await touchedAt(), command).toBeUndefined();
    }
    expect(await core.commands.getTask(taskId)).toMatchObject({
      title: "Renamed",
      phase: "done",
      outcome: "completed",
      archivedAt: expect.any(String),
    });
    // The user reopening while the automation's reopen still runs joins
    // it, and still counts as touching the task.
    const automated = core.commands.runCommand(
      "task.reopen",
      { taskId },
      automation,
    );
    const mine = core.commands.reopenTask(taskId);
    await Promise.all([automated, mine]);
    expect(await touchedAt()).toBeDefined();
  });

  it("a `run` takes its task's one move only once its command moved it", async () => {
    const core = await setup(
      {
        "automations/general.yaml": `automations:
  - id: refused
    label: refused
    on: harbormaster.task.appeared
    do:
      - action: run
        with: { command: task.move, args: { taskId: "\${task.id}", stage: waiting-on-reply, inputs: { note: x } } }
  - id: nothing
    label: nothing
    on: harbormaster.task.appeared
    do:
      - action: run
        with: { command: task.move, args: { taskId: "\${task.id}", stage: in-progress } }
  - id: mover
    label: mover
    on: harbormaster.task.appeared
    do:
      - action: run
        with: { command: task.move, args: { taskId: "\${task.id}", stage: waiting-on-reply } }
  - id: late
    label: late
    on: harbormaster.task.appeared
    do:
      - action: run
        with: { command: task.drop, args: { taskId: "\${task.id}" } }
      - { action: move, with: { to: waiting } }
`,
      },
      true,
    );
    const task = await core.commands.createTask({
      title: "Seed",
      initialPrompt: "",
      start: true,
    });
    await core.commands.refresh();
    const outcomes = (await core.commands.listEvents({ taskId: task.id }))
      .filter((entry) => entry.kind === "action")
      .map((entry) => [entry.ruleId, entry.action, entry.outcome]);
    expect(outcomes).toEqual([
      // Refused by the command, then a move to where it already is: neither
      // moved the task, so neither takes its turn.
      ["refused", "run", "failed"],
      ["nothing", "run", "applied"],
      ["mover", "run", "applied"],
      ["late", "run", "superseded"],
      ["late", "move", "superseded"],
    ]);
    expect(await core.commands.getTask(task.id)).toMatchObject({
      phase: "waiting",
      stage: "waiting-on-reply",
    });
  });

  it("a retried move never repeats the automation's other actions", async () => {
    const core = await setup(
      {
        "automations/general.yaml": `automations:
  - id: hand-off
    label: hand-off
    on: harbormaster.task.appeared
    if: task.title == "Seed"
    do:
      - action: run
        with:
          command: task.launch
          args: { title: Follow-up, prompt: Go, repository: none }
      - { action: move, with: { to: nowhere } }
`,
      },
      true,
    );
    await core.commands.createTask({ title: "Seed", initialPrompt: "" });
    for (let tick = 0; tick < 3; tick += 1) await core.commands.refresh();
    const launches = commandEntries(await core.commands.listEvents()).filter(
      (entry) => entry.command === "task.launch",
    );
    expect(launches.map((entry) => entry.outcome)).toEqual(["applied"]);
  });

  it("refuses a role without a pull request, also on a posted button", async () => {
    const core = await setup();
    const user = { caller: { kind: "user" as const } };
    const args = {
      "task.create": { title: "Review it", role: "reviewer" },
      "task.launch": {
        title: "Review it",
        prompt: "Review",
        repository: "none",
        role: "reviewer",
      },
    };
    for (const [id, withArgs] of Object.entries(args)) {
      await expect(
        core.commands.runCommand(id, withArgs, user),
      ).rejects.toThrow(`${id}: args: "role" needs "pr"`);
      await expect(
        core.commands.runCommand(
          "inbox.post",
          { title: "Hi", buttons: [{ label: "Go", run: id, with: withArgs }] },
          user,
        ),
      ).rejects.toThrow('"role" needs "pr"');
    }
    const board = await core.commands.listBoard();
    expect(board.flatMap((c) => c.groups.flatMap((g) => g.tasks))).toEqual([]);
  });

  it("inbox.dismiss records the dismiss button, and presses no other", async () => {
    const core = await setup();
    const user = { caller: { kind: "user" as const } };
    const posted = await core.commands.runCommand(
      "inbox.post",
      {
        title: "FYI",
        buttons: [
          { label: "Make a task", action: "createTask", with: { title: "X" } },
          { label: "Not now", action: "dismiss" },
        ],
      },
      user,
    );
    const itemId = (posted as { result: { id: string } }).result.id;
    await expect(
      core.commands.runCommand(
        "inbox.dismiss",
        { itemId, buttonId: "b0" },
        user,
      ),
    ).rejects.toThrow(/"b0" is not a dismiss button/);
    // From the CLI, by its label: the label comes back, the press is recorded.
    const pressed = await dispatchOpCall(
      core.commands,
      "inbox_resolve",
      { id: itemId, button: "not now" },
      {},
    );
    expect(pressed.text).toBe("Not now");
    const [item] = await core.commands.listInbox({ includeResolved: true });
    expect(item).toMatchObject({
      resolvedBy: "b1",
      resolvedAt: expect.any(String),
    });
  });

  it("task.launch queues an agent; an agent nests launches only under its own task", async () => {
    const core = await setup();
    const launched = await core.commands.runCommand(
      "task.launch",
      { title: "Follow-up", prompt: "Do the follow-up", repository: "none" },
      { caller: { kind: "user" } },
    );
    expect(launched).toMatchObject({
      status: "done",
      summary: "Launched (queued): Follow-up",
    });
    const id = (launched as { taskId: string }).taskId;
    expect((await core.commands.getTask(id))?.launch).toMatchObject({
      status: "queued",
    });

    const parent = await core.commands.createTask({
      title: "Parent",
      initialPrompt: "",
      start: true,
    });
    const agent = { caller: { kind: "agent" as const, taskId: parent.id } };
    await expect(
      core.commands.runCommand(
        "task.launch",
        { title: "C", prompt: "p", repository: "none", parentTaskId: id },
        agent,
      ),
    ).rejects.toThrow(/only nest a launch under its own task/);
    const child = await core.commands.runCommand(
      "task.launch",
      { title: "C", prompt: "p", repository: "none", parentTaskId: parent.id },
      agent,
    );
    const childId = (child as { taskId: string }).taskId;
    expect((await core.commands.getTask(childId))?.parentTaskId).toBe(
      parent.id,
    );
    // Standalone from an agent: provenance only, no nesting.
    const loose = await core.commands.runCommand(
      "task.launch",
      { title: "S", prompt: "p", repository: "none" },
      agent,
    );
    expect(
      await core.commands.getTask((loose as { taskId: string }).taskId),
    ).toMatchObject({ launchedFromTaskId: parent.id });
    // A blank objective would launch an agent with only the kickoff.
    await expect(
      core.commands.runCommand(
        "task.launch",
        { title: "Blank", prompt: "  \n", repository: "none" },
        { caller: { kind: "user" } },
      ),
    ).rejects.toThrow("task.launch: prompt must not be blank");
  });

  it("an inbox button whose `run` rendered to nothing fails the action, never posting a stand-in", async () => {
    const core = await setup(
      {
        "automations/general.yaml": `automations:
  - id: ask
    label: ask
    on: harbormaster.task.appeared
    do:
      - action: inbox
        with:
          title: Hi
          buttons: [{ label: Archive it, run: "\${null}" }]
`,
      },
      true,
    );
    await core.commands.createTask({ title: "Seed", initialPrompt: "" });
    const { warnings } = await core.commands.refresh();
    expect(warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining('Button "Archive it": run must name a command'),
      ]),
    );
    expect(await core.commands.listInbox()).toEqual([]);
  });

  it("refuses an agent approving a message through inbox resolve", async () => {
    const core = await setup();
    await expect(
      dispatchOpCall(
        core.commands,
        "inbox_resolve",
        { id: "approval:m1", button: "approve" },
        { taskId: "t" },
      ),
    ).rejects.toThrow(/message.approve is the user's: agents cannot run it/);
  });
});

describe("run_command / commands_list tools", () => {
  it("run as an agent from a task session and as the user from a plain shell", async () => {
    const core = await setup();
    const task = await core.commands.createTask({
      title: "Mine",
      initialPrompt: "",
      start: true,
    });
    const listed = await dispatchToolCall(
      core.commands,
      "commands_list",
      {},
      { taskId: task.id },
    );
    expect(listed.text).toContain("task.move (write)");
    expect(listed.text).toContain("args: taskId*, stage*");
    // The user's gate is not offered to agents.
    expect(listed.text).not.toContain("message.approve");
    const detailed = await dispatchToolCall(
      core.commands,
      "commands_list",
      { query: "task.move", details: true },
      { taskId: task.id },
    );
    expect(detailed.text).toContain('schema: {"type":"object"');

    await expect(
      dispatchToolCall(
        core.commands,
        "run_command",
        { command: "task.done", args: { taskId: task.id }, confirmed: true },
        { taskId: task.id },
      ),
    ).rejects.toThrow(/cannot finish its own task/);

    const asked = await dispatchToolCall(
      core.commands,
      "run_command",
      { command: "task.done", args: { taskId: task.id } },
      {},
    );
    expect(asked.text).toMatch(/^Needs confirmation: Done "Mine"\?/);
    expect(asked.text).toContain("confirmed: true");
    const finished = await dispatchToolCall(
      core.commands,
      "run_command",
      { command: "task.done", args: { taskId: task.id }, confirmed: true },
      {},
    );
    // MCP sees only the text: the result and task id are in it.
    expect(finished.text).toMatch(
      /^Done: Mine\ntaskId: id-1\nresult: \{"id":"id-1"/,
    );
  });
});
