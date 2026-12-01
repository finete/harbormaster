// Resource Access: the automations directory, `<stateDir>/automations/`
// (docs/automations.md A1). Reads `general.yaml`, every `types/<id>.yaml`
// and the moved-aside `legacy-repos/**` (repository ids contain slashes, so
// `legacy-repos/github.com/acme/api.yaml`), writes the first-run defaults and
// the managed agent guide (`AGENTS.md`, `CLAUDE.md`), imports the JS
// escape-hatch modules automations point at (`js:./checks.mjs#fn`) — only
// from inside the automations dir, re-imported after an edit — and runs the
// one-time `rules/` → `automations/` folder migration (A10).

import {
  cp,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  AutomationFileText,
  AutomationsFileAccess,
  AutomationsMigrationPlan,
  AutomationsMigrationResult,
  LegacyRulesFolder,
} from "../contracts/automations.js";

const GENERAL_FILE = "general.yaml";
/** Rules the migration could not translate (listed, never loaded). */
const UNTRANSLATED_FILE = "untranslated.yaml";
const TYPES_DIR = "types";
const LEGACY_REPOS_DIR = "legacy-repos";

/** What the old `rules/` folder held that the migration regenerates (never copied across). */
const NOT_COPIED = new Set(["rules.yaml", "repos", "AGENTS.md", "CLAUDE.md"]);

export class LocalAutomationsFileAccess implements AutomationsFileAccess {
  /**
   * @param dir the automations directory
   * @param legacyDir the pre-rename `rules/` directory the migration reads
   *   (absent: no migration)
   */
  constructor(
    readonly dir: string,
    private readonly legacyDir?: string,
  ) {}

  async existing(files: readonly string[]): Promise<string[]> {
    const present: string[] = [];
    for (const file of files) {
      if (await exists(this.inside(file))) present.push(file);
    }
    return present;
  }

  async writeDefaults(
    files: Readonly<Record<string, string>>,
  ): Promise<string[]> {
    const created: string[] = [];
    for (const [file, text] of Object.entries(files)) {
      const path = this.inside(file);
      await mkdir(dirname(path), { recursive: true });
      try {
        await writeFile(path, text, { encoding: "utf8", flag: "wx" });
        created.push(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    return created;
  }

  async writeManaged(files: Readonly<Record<string, string>>): Promise<void> {
    for (const [file, text] of Object.entries(files)) {
      const path = this.inside(file);
      if ((await readOptional(path)) === text) continue;
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, text, "utf8");
    }
  }

  async readFiles(): Promise<AutomationFileText[]> {
    const files: AutomationFileText[] = [];
    const generalPath = this.inside(GENERAL_FILE);
    const general = await readOptional(generalPath);
    if (general !== undefined) {
      files.push({
        file: GENERAL_FILE,
        path: generalPath,
        scope: { kind: "general" },
        text: general,
      });
    }
    const untranslatedPath = this.inside(UNTRANSLATED_FILE);
    const untranslated = await readOptional(untranslatedPath);
    if (untranslated !== undefined) {
      files.push({
        file: UNTRANSLATED_FILE,
        path: untranslatedPath,
        scope: { kind: "untranslated" },
        text: untranslated,
      });
    }
    const typesRoot = this.inside(TYPES_DIR);
    for (const path of await yamlFilesIn(typesRoot)) {
      const text = await readOptional(path);
      if (text === undefined) continue;
      const name = relative(typesRoot, path).split(sep).join("/");
      files.push({
        file: `${TYPES_DIR}/${name}`,
        path,
        scope: { kind: "type", typeId: name.replace(/\.ya?ml$/, "") },
        text,
      });
    }
    const legacyRoot = this.inside(LEGACY_REPOS_DIR);
    for (const path of await yamlFilesUnder(legacyRoot)) {
      const text = await readOptional(path);
      if (text === undefined) continue;
      const rel = relative(legacyRoot, path).split(sep).join("/");
      files.push({
        file: `${LEGACY_REPOS_DIR}/${rel}`,
        path,
        scope: {
          kind: "legacy-repo",
          repositoryId: rel.replace(/\.ya?ml$/, ""),
        },
        text,
      });
    }
    return files;
  }

  async importModule(relativePath: string): Promise<Record<string, unknown>> {
    const path = this.inside(relativePath);
    const { mtimeMs } = await stat(path);
    const url = `${pathToFileURL(path).href}?v=${Math.trunc(mtimeMs)}`;
    return (await import(url)) as Record<string, unknown>;
  }

  async readLegacyFolder(): Promise<LegacyRulesFolder | undefined> {
    if (!this.legacyDir) return undefined;
    if (await exists(this.dir)) return undefined;
    if (!(await exists(this.legacyDir))) return undefined;
    const rulesYaml = await readOptional(join(this.legacyDir, "rules.yaml"));
    const reposRoot = join(this.legacyDir, "repos");
    const repos: LegacyRulesFolder["repos"] = [];
    for (const path of await yamlFilesUnder(reposRoot)) {
      const text = await readOptional(path);
      if (text === undefined) continue;
      const rel = relative(reposRoot, path).split(sep).join("/");
      repos.push({
        file: `repos/${rel}`,
        repositoryId: rel.replace(/\.ya?ml$/, ""),
        text,
      });
    }
    return {
      dir: this.legacyDir,
      ...(rulesYaml !== undefined ? { rulesYaml } : {}),
      repos,
    };
  }

  async migrateLegacyFolder(
    plan: AutomationsMigrationPlan,
  ): Promise<AutomationsMigrationResult | undefined> {
    const legacyDir = this.legacyDir;
    if (!legacyDir) return undefined;
    if (await exists(this.dir)) return undefined;
    if (!(await exists(legacyDir))) return undefined;

    // The old folder is kept forever as a dated backup (the live `rules/`
    // stays too; it is just no longer read).
    const parent = dirname(legacyDir);
    let backup = `rules.bak-${plan.date}`;
    for (let n = 2; await exists(join(parent, backup)); n += 1) {
      backup = `rules.bak-${plan.date}-${n}`;
    }
    await cp(legacyDir, join(parent, backup), { recursive: true });

    // Written aside, then renamed: never a half-written automations dir.
    const staging = `${resolve(this.dir)}.migrating-${process.pid}`;
    await rm(staging, { recursive: true, force: true });
    await cp(legacyDir, staging, {
      recursive: true,
      filter: (source) => {
        const rel = relative(legacyDir, source);
        if (!rel) return true;
        const top = rel.split(sep)[0] ?? "";
        return !NOT_COPIED.has(top);
      },
    });
    for (const [file, text] of [
      ...Object.entries(plan.files),
      ...Object.entries(plan.legacyRepos),
    ]) {
      const path = resolve(staging, file);
      if (!path.startsWith(`${staging}${sep}`)) {
        throw new Error(`${file} is outside the automations directory`);
      }
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, text, "utf8");
    }
    try {
      await rename(staging, resolve(this.dir));
    } catch (error) {
      await rm(staging, { recursive: true, force: true });
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOTEMPTY" || code === "EEXIST") return undefined;
      throw error;
    }
    return { backup, legacyRepos: Object.keys(plan.legacyRepos) };
  }

  /** Resolve an automations-dir-relative path, refusing anything outside the dir. */
  private inside(relativePath: string): string {
    const root = resolve(this.dir);
    const path = resolve(root, relativePath);
    if (path !== root && !path.startsWith(`${root}${sep}`)) {
      throw new Error(`${relativePath} is outside the automations directory`);
    }
    return path;
  }
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** The YAML files directly inside `root` (no recursion), sorted by name. */
async function yamlFilesIn(root: string): Promise<string[]> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.isFile() && /\.ya?ml$/.test(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => join(root, entry.name));
}

async function yamlFilesUnder(root: string): Promise<string[]> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const files: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) files.push(...(await yamlFilesUnder(path)));
    else if (/\.ya?ml$/.test(entry.name)) files.push(path);
  }
  return files;
}
