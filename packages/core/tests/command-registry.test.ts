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
import type { AuditEntry } from "../src/contracts/automations.js";
import { createCore } from "../src/index.js";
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

  it("validates arguments with readable errors and coerces templated strings", async () => {
    const core = await setup();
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
    // "false" (a rendered template) is a boolean false.
    await core.commands.runCommand(
      "automations.enable",
      { enabled: "false" },
      user,
    );
    expect((await core.commands.listAutomations()).enabled).toBe(false);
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

    for (const id of ["task.done", "task.drop", "task.archive"]) {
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
      "task.done failed agent",
      "task.drop failed agent",
      "task.archive failed agent",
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

    // Archive asks first and leaves the item open.
    const asked = await core.commands.resolveInboxItem(item.id, {
      buttonId: "b1",
    });
    expect(asked.command).toMatchObject({ status: "needs-confirmation" });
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
    expect(audit[0]?.caller.automationId).toBe("tidy");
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
    expect(finished.text).toBe("Done: Mine");
  });
});
