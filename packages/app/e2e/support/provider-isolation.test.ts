import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { addEnvironmentFile, isolateProviders } from "./provider-isolation";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function ownersComputer(): { home: string; env: NodeJS.ProcessEnv } {
  const home = mkdtempSync(path.join(tmpdir(), "provider-isolation-"));
  folders.push(home);
  const bin = path.join(home, ".local/bin");
  mkdirSync(bin, { recursive: true });
  for (const program of ["agy", "claude", "codex", "node", "npm", "npx"]) {
    writeFileSync(path.join(bin, program), "#!/bin/sh\necho found\n");
    chmodSync(path.join(bin, program), 0o755);
  }
  writeFileSync(path.join(home, ".gitconfig"), "[user]\n\tname = Owner\n");
  return {
    home,
    env: {
      NODE_ENV: "test",
      HOME: home,
      PATH: `${bin}${path.delimiter}/usr/bin${path.delimiter}/bin`,
      CLAUDE_CONFIG_DIR: path.join(home, "work-account"),
      CLAUDE_CODE_OAUTH_REFRESH_TOKEN: "fixture",
      ANTHROPIC_API_KEY: "fixture",
      OPENAI_API_KEY: "fixture",
      GITHUB_TOKEN: "fixture",
      ZAI_API_KEY: "fixture",
      XDG_DATA_HOME: path.join(home, ".local/share"),
    },
  };
}

function finds(program: string, env: NodeJS.ProcessEnv): boolean {
  try {
    execFileSync("/bin/sh", ["-c", `command -v ${program}`], { env, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(process.platform === "win32")("isolateProviders", () => {
  it("hides the owner's provider programs, logins and home, and keeps the tools", () => {
    const { home, env } = ownersComputer();
    const root = isolateProviders(env);
    folders.push(root!);

    for (const program of ["agy", "claude", "codex"]) expect(finds(program, env)).toBe(false);
    for (const tool of ["node", "npm", "npx"]) expect(finds(tool, env)).toBe(true);
    for (const key of ["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME"]) {
      expect(env[key]).toMatch(root!);
    }
    expect(Object.values(env)).not.toContain("fixture");
    expect(env.XDG_DATA_HOME).toBeUndefined();
    expect(env.PLAYWRIGHT_BROWSERS_PATH).toContain(home);
    expect(env.GIT_CONFIG_GLOBAL).toBe(path.join(home, ".gitconfig"));

    // The environment file is read after the cleaning and must not bring a login back.
    addEnvironmentFile({ OPENAI_API_KEY: "fixture", E2E_SETTING: "kept" }, env);
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.E2E_SETTING).toBe("kept");

    // A worker inherits the runner's environment and must keep the same home.
    const inherited = { ...env };
    expect(isolateProviders(env)).toBeNull();
    expect(env).toEqual(inherited);
    expect(existsSync(path.join(home, ".local/bin/claude"))).toBe(true);
  });

  it.each([{ CI: "true" }, { E2E_REAL_PROVIDERS: "1" }])("leaves %o alone", (extra) => {
    const env = { ...ownersComputer().env, ...extra };
    const before = { ...env };
    expect(isolateProviders(env)).toBeNull();
    expect(env).toEqual(before);
  });
});
