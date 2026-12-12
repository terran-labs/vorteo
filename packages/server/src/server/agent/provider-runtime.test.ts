import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

import { createTestLogger } from "../../test-utils/test-logger.js";
import { createAgentProviderRuntime } from "./provider-runtime.js";
import { claudeMemoryPoolDirectory } from "./providers/claude/memory-pool.js";
import { collectSessionTurnEvents } from "./providers/test-utils/session-stream-adapter.js";
import { OpenCodeBridge } from "./providers/opencode/bridge.js";
import type { PaseoToolCatalog } from "./tools/types.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("agent provider runtime", () => {
  test("owns bridge injection, catalog forwarding, and idempotent shutdown", async () => {
    vi.spyOn(OpenCodeBridge.prototype, "start").mockResolvedValue();
    const setManifestCatalog = vi
      .spyOn(OpenCodeBridge.prototype, "setManifestCatalog")
      .mockImplementation(() => undefined);
    const close = vi.spyOn(OpenCodeBridge.prototype, "close").mockResolvedValue();
    const runtime = await createAgentProviderRuntime({
      paseoHome: "/tmp/paseo-provider-runtime-test",
      logger: createTestLogger(),
      snapshotManager: {},
    });
    const catalog = emptyCatalog();

    expect(
      runtime.snapshotManager.getAgentManagerProviderState().clients.opencode?.capabilities
        .supportsNativePaseoTools,
    ).toBe(true);
    runtime.setPaseoToolCatalog(catalog);
    await Promise.all([runtime.shutdown(), runtime.shutdown()]);

    expect(setManifestCatalog).toHaveBeenCalledOnce();
    expect(setManifestCatalog).toHaveBeenCalledWith(catalog);
    expect(close).toHaveBeenCalledOnce();
  });

  test("closes the bridge when startup fails", async () => {
    vi.spyOn(OpenCodeBridge.prototype, "start").mockRejectedValue(new Error("startup failed"));
    const close = vi.spyOn(OpenCodeBridge.prototype, "close").mockResolvedValue();

    await expect(
      createAgentProviderRuntime({
        paseoHome: "/tmp/paseo-provider-runtime-test",
        logger: createTestLogger(),
        snapshotManager: {},
      }),
    ).rejects.toThrow("startup failed");
    expect(close).toHaveBeenCalledOnce();
  });
});

// The daemon's home enters here; a pooled Claude client built without it refuses to launch.
test("a provider definition's memory pool reaches Claude Code under the daemon's home", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-runtime-memory-pool-"));
  const paseoHome = join(root, "home");
  const cwd = join(root, "project");
  await mkdir(cwd);
  // Stands in for Claude Code: answers the version probe and records the arguments of a launch.
  const argvFile = join(root, "argv.json");
  const claude = join(root, "claude.mjs");
  await writeFile(
    claude,
    [
      "#!/usr/bin/env node",
      'import fs from "node:fs";',
      "const args = process.argv.slice(2);",
      'if (args.includes("--version")) console.log("2.1.330 (Claude Code)");',
      `else fs.writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(args));`,
    ].join("\n"),
    { mode: 0o755 },
  );
  const runtime = await createAgentProviderRuntime({
    paseoHome,
    logger: createTestLogger(),
    snapshotManager: {
      providerOverrides: {
        "claude-pooled": {
          extends: "claude",
          label: "Pooled",
          command: [claude],
          memoryPool: "team",
        },
      },
    },
  });
  try {
    const client = runtime.snapshotManager.getAgentManagerProviderState().clients["claude-pooled"];
    const session = await client!.createSession({
      provider: "claude-pooled",
      cwd,
      model: "claude-sonnet-4-6",
    });
    try {
      // The stand-in exits at once, so the turn ends; by then it has recorded its launch.
      await collectSessionTurnEvents(session, "hello");
    } finally {
      await session.close();
    }
    const argv: string[] = JSON.parse(await readFile(argvFile, "utf8"));
    expect(JSON.parse(argv[argv.indexOf("--settings") + 1]!)).toEqual({
      autoMemoryDirectory: await claudeMemoryPoolDirectory({ paseoHome, pool: "team", cwd }),
    });
  } finally {
    await runtime.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

function emptyCatalog(): PaseoToolCatalog {
  return {
    tools: new Map(),
    getTool: () => undefined,
    executeTool: async () => {
      throw new Error("Unknown tool");
    },
  };
}
