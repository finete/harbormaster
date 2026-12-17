import { accessSync, constants, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

function executable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function executableOnPath(
  binary: string,
  env: NodeJS.ProcessEnv,
  skip?: (path: string) => boolean,
): string | undefined {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, binary);
    if (!skip?.(candidate) && executable(candidate)) return candidate;
  }
  return undefined;
}

function newestExecutable(root: string, pattern: RegExp, ...parts: string[]) {
  try {
    return readdirSync(root)
      .filter((name) => pattern.test(name))
      .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))
      .map((name) => join(root, name, ...parts))
      .find(executable);
  } catch {
    return undefined;
  }
}

const VERSION = /^\d+\.\d+\.\d+$/;

export class AgentInstallAccess {
  constructor(
    private readonly env: NodeJS.ProcessEnv,
    private readonly platform: "darwin" | "linux",
    private readonly home = homedir(),
    private readonly systemRoot = "/",
  ) {}

  claude(): string | undefined {
    const native = newestExecutable(
      join(this.home, ".local/share/claude/versions"),
      VERSION,
    );
    if (native) return native;
    if (this.platform === "darwin") {
      return newestExecutable(
        join(this.home, "Library/Application Support/Claude/claude-code"),
        VERSION,
        "claude.app/Contents/MacOS/claude",
      );
    }
    const config = this.env.XDG_CONFIG_HOME;
    return newestExecutable(
      join(
        config && isAbsolute(config) ? config : join(this.home, ".config"),
        "Claude/claude-code",
      ),
      VERSION,
      "claude",
    );
  }

  codex(): string | undefined {
    if (this.platform === "linux") {
      const path = join(this.systemRoot, "usr/lib/chatgpt/resources/codex");
      return executable(path) ? path : undefined;
    }
    for (const base of [this.systemRoot, this.home]) {
      const root = join(base, "Applications");
      const found = [
        join(
          root,
          "ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
        ),
        join(root, "Codex.app/Contents/Resources/codex"),
      ].find(executable);
      if (found) return found;
    }
    return undefined;
  }

  cursor(): string | undefined {
    return newestExecutable(
      join(this.home, ".local/share/cursor-agent/versions"),
      /^\d{4}\.\d{2}\.\d{2}-[a-z0-9]+$/,
      "cursor-agent",
    );
  }

  pi(): string | undefined {
    const dir = this.env.PI_CODING_AGENT_DIR || join(this.home, ".pi/agent");
    if (!isAbsolute(dir)) return undefined;
    const path = join(dir, "bin/pi");
    return executable(path) ? path : undefined;
  }
}
