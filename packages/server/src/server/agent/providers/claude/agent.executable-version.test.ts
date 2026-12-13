import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { expect, onTestFinished, test, vi } from "vitest";

import type { ProviderRuntimeSettings } from "../../provider-launch-config.js";
import { claudeExecutableVersion, resolveClaudeCodeVersion } from "./agent.js";

test.skipIf(process.platform === "win32")(
  "refreshes catalog and launch versions after an upgrade behind an unchanged shim",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "paseo-claude-shim-"));
    onTestFinished(() => {
      vi.restoreAllMocks();
      rmSync(dir, { recursive: true, force: true });
    });
    const selected = join(dir, "version");
    const shim = join(dir, "claude");
    writeFileSync(selected, "2.1.0 (Claude Code)\n");
    writeFileSync(shim, '#!/bin/sh\n[ "$1" = "--version" ] || exit 2\ncat "' + selected + '"\n', {
      mode: 0o755,
    });
    const settings = {
      command: { mode: "replace", argv: [shim] },
    } satisfies ProviderRuntimeSettings;

    await expect(resolveClaudeCodeVersion(settings)).resolves.toBe("2.1.0");
    await expect(claudeExecutableVersion(shim, settings)).resolves.toBe("2.1.0");

    writeFileSync(selected, "2.2.0 (Claude Code)\n");
    const afterExpiry = performance.now() + 61_000;
    vi.spyOn(performance, "now").mockReturnValue(afterExpiry);

    await expect(resolveClaudeCodeVersion(settings)).resolves.toBe("2.2.0");
    await expect(claudeExecutableVersion(shim, settings)).resolves.toBe("2.2.0");
  },
);
