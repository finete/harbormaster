import type {
  ContextMenuParams,
  MenuItemConstructorOptions,
  WebContents,
} from "electron";
import { Menu } from "electron";

export interface SpellingActions {
  replace(word: string): void;
  addToDictionary(word: string): void;
}

export function spellingMenuTemplate(
  params: Pick<
    ContextMenuParams,
    "isEditable" | "misspelledWord" | "dictionarySuggestions"
  >,
  actions: SpellingActions,
): MenuItemConstructorOptions[] | null {
  const word = params.misspelledWord;
  if (!params.isEditable || !word) return null;
  const suggestions: MenuItemConstructorOptions[] =
    params.dictionarySuggestions.length > 0
      ? params.dictionarySuggestions.map((suggestion) => ({
          label: suggestion,
          click: () => actions.replace(suggestion),
        }))
      : [{ label: "No Guesses Found", enabled: false }];
  return [
    ...suggestions,
    { type: "separator" },
    {
      label: "Add to Dictionary",
      click: () => actions.addToDictionary(word),
    },
  ];
}

export function installSpellingMenu(webContents: WebContents): void {
  webContents.on("context-menu", (_event, params) => {
    const template = spellingMenuTemplate(params, {
      replace: (word) => webContents.replaceMisspelling(word),
      addToDictionary: (word) =>
        webContents.session.addWordToSpellCheckerDictionary(word),
    });
    if (template) Menu.buildFromTemplate(template).popup();
  });
}
