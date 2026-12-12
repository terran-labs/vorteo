import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, vi } from "vitest";

// These tests may start installed provider binaries. A normal test run, including CI,
// must never opt in just because a CLI happens to be on PATH.
export function nativeQA(name: string, suite: () => void): void {
  const enabled = process.env.CI === "true" && process.env.PASEO_NATIVE_SESSION_QA === "1";
  describe.runIf(enabled)(name, () => {
    beforeEach(() => {
      const home = mkdtempSync(path.join(tmpdir(), "native-session-home-"));
      // Leave the runner and CLI search path intact, but inherit no provider credentials,
      // account directories or installation settings. Each test supplies its own fixtures.
      for (const key of Object.keys(process.env)) {
        if (
          !/^(PATH|PATHEXT|SYSTEMROOT|COMSPEC|TEMP|TMP|TMPDIR|LANG|CI|NODE_ENV|VITEST.*)$/i.test(
            key,
          )
        ) {
          vi.stubEnv(key, undefined);
        }
      }
      vi.stubEnv("HOME", home);
      vi.stubEnv("USERPROFILE", home);
      vi.stubEnv("PASEO_HOME", path.join(home, "paseo"));
      vi.stubEnv("CODEX_HOME", path.join(home, "codex"));
      vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(home, "claude"));
      return () => {
        vi.unstubAllEnvs();
        rmSync(home, { recursive: true, force: true });
      };
    });
    suite();
  });
}
