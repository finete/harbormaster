import type { MenuItemConstructorOptions } from "electron";
import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ Menu: {} }));

import { spellingMenuTemplate } from "../src/main/spelling-menu";

function actions() {
  return { replace: vi.fn(), addToDictionary: vi.fn() };
}

function click(item: MenuItemConstructorOptions | undefined): void {
  (item?.click as (() => void) | undefined)?.();
}

describe("spellingMenuTemplate", () => {
  it("offers each suggestion, then Add to Dictionary, for a misspelled word", () => {
    const spy = actions();
    const template = spellingMenuTemplate(
      {
        isEditable: true,
        misspelledWord: "teh",
        dictionarySuggestions: ["the", "tech"],
      },
      spy,
    );
    expect(template?.map((item) => item.label ?? item.type)).toEqual([
      "the",
      "tech",
      "separator",
      "Add to Dictionary",
    ]);
    click(template?.[1]);
    expect(spy.replace).toHaveBeenCalledWith("tech");
    click(template?.[3]);
    expect(spy.addToDictionary).toHaveBeenCalledWith("teh");
  });

  it("shows a disabled No Guesses Found when there are no suggestions", () => {
    const template = spellingMenuTemplate(
      { isEditable: true, misspelledWord: "zxqv", dictionarySuggestions: [] },
      actions(),
    );
    expect(template?.[0]).toEqual({
      label: "No Guesses Found",
      enabled: false,
    });
    expect(template?.at(-1)?.label).toBe("Add to Dictionary");
  });

  it("shows nothing off a misspelled word or outside a text field", () => {
    expect(
      spellingMenuTemplate(
        { isEditable: true, misspelledWord: "", dictionarySuggestions: [] },
        actions(),
      ),
    ).toBeNull();
    expect(
      spellingMenuTemplate(
        {
          isEditable: false,
          misspelledWord: "teh",
          dictionarySuggestions: ["the"],
        },
        actions(),
      ),
    ).toBeNull();
  });
});
