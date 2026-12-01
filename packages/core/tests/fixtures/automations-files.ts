// An in-memory, inert AutomationsFileAccess for hand-built managers that need
// the automations runtime to exist but have no automations folder: it holds no
// files, writes nothing and has no legacy `rules/` folder to migrate.

import type {
  AutomationFileText,
  AutomationsFileAccess,
} from "../../src/contracts/automations.js";

export function inertAutomationsFiles(
  files: AutomationFileText[] = [],
): AutomationsFileAccess {
  return {
    dir: "/state/automations",
    existing: async () => [],
    writeDefaults: async () => [],
    writeManaged: async () => {},
    readFiles: async () => files,
    importModule: async () => {
      throw new Error("no modules");
    },
    readLegacyFolder: async () => undefined,
    migrateLegacyFolder: async () => undefined,
  };
}
