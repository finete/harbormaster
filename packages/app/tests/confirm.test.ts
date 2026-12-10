import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type ConfirmRequest,
  requestConfirm,
  requestConfirmWithOption,
  subscribeConfirm,
} from "../src/renderer/src/confirm";
import {
  rememberSkippedAnswer,
  skippedAnswer,
} from "../src/renderer/src/lib/skipped-confirms";

function memoryStorage(): Storage {
  const items = new Map<string, string>();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
    clear: () => items.clear(),
    key: (index) => [...items.keys()][index] ?? null,
    get length() {
      return items.size;
    },
  };
}

const option = { label: "Also stop", warning: "w", testId: "t" };
let storage: Storage;
let shown: ConfirmRequest | undefined;
let unsubscribe: () => void;

beforeEach(() => {
  storage = memoryStorage();
  (globalThis as { window?: unknown }).window = { localStorage: storage };
  shown = undefined;
  unsubscribe = subscribeConfirm((request) => {
    shown = request;
  });
});

afterEach(() => {
  unsubscribe();
  delete (globalThis as { window?: unknown }).window;
});

describe("confirm bus: Don't ask again", () => {
  it("answers a skipped question at once with the remembered checkbox, showing nothing", async () => {
    rememberSkippedAnswer(storage, "done.active-below", { checked: true });
    rememberSkippedAnswer(storage, "done", { checked: false });
    await expect(
      requestConfirmWithOption(
        { key: "done.active-below", title: "q", message: "" },
        option,
      ),
    ).resolves.toEqual({ confirmed: true, checked: true });
    await expect(
      requestConfirm({ key: "done", title: "q", message: "" }),
    ).resolves.toBe(true);
    expect(shown).toBeUndefined();
  });

  it("remembers a confirm with the box ticked, with the question's own checkbox", async () => {
    const answer = requestConfirmWithOption(
      { key: "archive.active-below", title: "q", message: "" },
      option,
    );
    shown?.resolve(true, true, true);
    await expect(answer).resolves.toEqual({ confirmed: true, checked: true });
    expect(skippedAnswer(storage, "archive.active-below")).toEqual({
      checked: true,
    });
  });

  it("never remembers a cancel or a confirm without the box", async () => {
    const cancelled = requestConfirm({ key: "drop", title: "q", message: "" });
    shown?.resolve(false, false, true);
    await expect(cancelled).resolves.toBe(false);
    const confirmed = requestConfirm({ key: "drop", title: "q", message: "" });
    shown?.resolve(true, false, false);
    await expect(confirmed).resolves.toBe(true);
    expect(skippedAnswer(storage, "drop")).toBeUndefined();
  });

  it("always asks a question without a key, and never remembers it", async () => {
    const answer = requestConfirm({ key: null, title: "Merge?", message: "" });
    expect(shown?.title).toBe("Merge?");
    expect(shown?.skippable).toBe(false);
    shown?.resolve(true, false, true);
    await expect(answer).resolves.toBe(true);
    expect(storage.length).toBe(0);
  });

  it("keeps asking a question that loses more than the skipped one", async () => {
    rememberSkippedAnswer(storage, "done.deletes-branch", { checked: false });
    const answer = requestConfirm({
      key: "done.discards-changes.deletes-branch",
      title: "q",
      message: "",
    });
    expect(shown?.title).toBe("q");
    shown?.resolve(false);
    await expect(answer).resolves.toBe(false);
  });
});
