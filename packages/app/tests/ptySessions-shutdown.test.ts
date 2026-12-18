// Quitting (main/ptySessions.ts `shutDownSessions`): a launcher pass still
// under way must not start an agent after the quit disposed every session.
// Nothing would end it, and Electron hangs at exit waiting for it. Own file:
// the shutdown is final for the module.
import { afterEach, expect, it } from "vitest";
import {
  activeSessionPids,
  createBackgroundPrimarySession,
  createSession,
  disposeAllSessions,
  shutDownSessions,
} from "../src/main/ptySessions";

const spec = {
  command: "/bin/sh",
  args: ["-c", "sleep 30"],
  cwd: process.cwd(),
  env: {},
};
const background = () => createBackgroundPrimarySession("t1", spec, () => {});
const pane = () =>
  createSession(80, 24, { onData: () => {}, onExit: () => {} }, { spec });

afterEach(() => disposeAllSessions());

it("starts sessions after a plain dispose, but none once shut down", () => {
  background();
  disposeAllSessions();
  background();
  expect(activeSessionPids().size).toBe(1);

  shutDownSessions();
  expect(background).toThrow("quitting");
  expect(pane).toThrow("quitting");
  expect(activeSessionPids().size).toBe(0);
});
