import { describe, expect, it } from "vitest";
import {
  clearSkippedConfirms,
  rememberSkippedAnswer,
  SKIPPED_CONFIRMS_KEY,
  skippedAnswer,
  skippedConfirmCount,
} from "../src/renderer/src/lib/skipped-confirms";

function memoryStorage(): Pick<Storage, "getItem" | "setItem" | "removeItem"> {
  const items = new Map<string, string>();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
  };
}

describe("skipped confirm questions", () => {
  it("remembers each question's answer by key until cleared", () => {
    const storage = memoryStorage();
    expect(skippedAnswer(storage, "done")).toBeUndefined();
    rememberSkippedAnswer(storage, "done", { checked: false });
    rememberSkippedAnswer(storage, "archive.active-below", { checked: true });
    expect(skippedAnswer(storage, "done")).toEqual({ checked: false });
    expect(skippedAnswer(storage, "archive.active-below")).toEqual({
      checked: true,
    });
    expect(skippedAnswer(storage, "done.loses-work")).toBeUndefined();
    expect(skippedConfirmCount(storage)).toBe(2);
    clearSkippedConfirms(storage);
    expect(skippedAnswer(storage, "done")).toBeUndefined();
    expect(skippedConfirmCount(storage)).toBe(0);
  });

  it("treats unreadable storage as nothing skipped", () => {
    const storage = memoryStorage();
    storage.setItem(SKIPPED_CONFIRMS_KEY, "{not json");
    expect(skippedAnswer(storage, "done")).toBeUndefined();
    storage.setItem(SKIPPED_CONFIRMS_KEY, JSON.stringify(["done"]));
    expect(skippedConfirmCount(storage)).toBe(0);
    rememberSkippedAnswer(storage, "done", { checked: false });
    expect(skippedConfirmCount(storage)).toBe(1);
  });
});
