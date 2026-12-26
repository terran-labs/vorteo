import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "../../../../test-utils/test-logger.js";
import { getProviderProbeCwd } from "../../../../utils/provider-probe-cwd.js";
import { ClaudeAgentClient } from "./agent.js";
import {
  type ClaudeAdvertisedModel,
  recordObservedClaudeContextWindow,
  resetClaudeDiscoveryCache,
} from "./discovery-cache.js";
import { claudeModelSupportsFastMode } from "./feature-definitions.js";
import {
  claudeRenewalDue,
  discoverClaudeModels,
  forgetClaudeModelDiscoveries,
  settleClaudeIdleRenewals,
} from "./model-discovery.js";
import {
  formatClaudeModelLabel,
  normalizeClaudeManifestModelId,
  parseClaudeCodeVersion,
  resolveClaudeDisabledThinkingForModel,
} from "./model-manifest.js";
import {
  findClaudeModel,
  getClaudeContextWindowMaxTokens,
  getClaudeModelsWithSettings,
  getDiscoveredClaudeModels,
  normalizeClaudeRuntimeModelId,
  resolveConfiguredClaudeModel,
  resolveObservedClaudeModelId,
} from "./models.js";
import { claudeModelFamily } from "../../account-pool/model-windows.js";

const logger = createTestLogger();
const createdDirs: string[] = [];

async function makeTempDir(prefix = "claude-models-test-"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
}

const SAMPLE_ADVERTISED_MODELS: ClaudeAdvertisedModel[] = [
  {
    value: "default",
    resolvedModel: "claude-opus-5-6",
    displayName: "Default (recommended)",
    description: "Opus 5.6 · Best for everyday, complex tasks",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
    supportsAdaptiveThinking: true,
    supportsFastMode: true,
    supportsAutoMode: true,
    supportsThinkingOff: false,
  },
  {
    value: "opus",
    resolvedModel: "claude-opus-5-6",
    displayName: "Opus 5.6",
    description: "Most capable for complex work",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
    supportsAdaptiveThinking: true,
    supportsFastMode: true,
    supportsAutoMode: true,
    supportsThinkingOff: false,
  },
  {
    value: "sonnet",
    resolvedModel: "claude-sonnet-5-6",
    displayName: "Sonnet 5.6",
    description: "Balanced for everyday tasks",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
    supportsAdaptiveThinking: true,
    supportsFastMode: false,
    supportsAutoMode: true,
    supportsThinkingOff: false,
  },
  {
    value: "claude-fable-5-2",
    resolvedModel: "claude-fable-5-2",
    displayName: "Fable 5.2",
    description: "For your toughest challenges",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
    supportsAdaptiveThinking: true,
    supportsFastMode: true,
    supportsThinkingOff: false,
  },
  {
    value: "claude-fable-5",
    resolvedModel: "claude-fable-5",
    displayName: "Fable 5",
    description: "Previous release",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
    supportsThinkingOff: false,
  },
  {
    value: "claude-opus-5",
    resolvedModel: "claude-opus-5",
    displayName: "Opus 5",
    description: "Previous release",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
    supportsFastMode: true,
    supportsThinkingOff: true,
  },
  {
    value: "claude-haiku-4-5-20251001",
    resolvedModel: "claude-haiku-4-5-20251001",
    displayName: "Haiku 4.5",
    description: "Fastest for quick answers",
    supportsThinkingOff: true,
  },
];

afterEach(async () => {
  vi.unstubAllEnvs();
  forgetClaudeModelDiscoveries();
  resetClaudeDiscoveryCache();
  await Promise.all(
    createdDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe("structural Claude model parsing", () => {
  it("normalizes unknown future Claude releases structurally without a static manifest", () => {
    expect(normalizeClaudeManifestModelId("claude-opus-5-6")).toBe("claude-opus-5-6");
    expect(normalizeClaudeManifestModelId("claude-sonnet-5-6-20261221")).toBe("claude-sonnet-5-6");
    expect(normalizeClaudeManifestModelId("claude-nova-6-1")).toBe("claude-nova-6-1");
    expect(normalizeClaudeManifestModelId("Opus 5.6")).toBe("claude-opus-5-6");
    expect(normalizeClaudeManifestModelId("claude-fable-5[1m]")).toBe("claude-fable-5");
    expect(normalizeClaudeManifestModelId("claude-opus-4-8[1m]")).toBe("claude-opus-4-8[1m]");
    expect(normalizeClaudeManifestModelId("claude-haiku-4-5-20251001")).toBe("claude-haiku-4-5");
  });

  it("rejects bare aliases and provider-prefixed IDs in first-party normalization", () => {
    expect(normalizeClaudeManifestModelId("opus")).toBeNull();
    expect(normalizeClaudeManifestModelId("default")).toBeNull();
    expect(normalizeClaudeManifestModelId("us.anthropic.claude-opus-5-6-v1:0")).toBeNull();
    expect(normalizeClaudeManifestModelId("openrouter/anthropic/claude-opus-5-6")).toBeNull();
    expect(normalizeClaudeManifestModelId("glm-4.7")).toBeNull();
  });

  it("normalizes Bedrock and gateway runtime IDs without collapsing minor releases onto major", () => {
    expect(normalizeClaudeRuntimeModelId("us.anthropic.claude-opus-5-6-20261221-v1:0")).toBe(
      "claude-opus-5-6",
    );
    expect(normalizeClaudeRuntimeModelId("global.anthropic.claude-sonnet-5-5-20260701-v1:0")).toBe(
      "claude-sonnet-5-5",
    );
    expect(normalizeClaudeRuntimeModelId("us.anthropic.claude-opus-5-20260301-v1:0")).toBe(
      "claude-opus-5",
    );
    expect(normalizeClaudeRuntimeModelId("us.anthropic.claude-opus-4-8-20260501-v1:0[1m]")).toBe(
      "claude-opus-4-8[1m]",
    );
    expect(normalizeClaudeRuntimeModelId("")).toBeNull();
    expect(normalizeClaudeRuntimeModelId("gpt-5")).toBeNull();
  });

  it("maps newly discovered Claude models to their quota family", () => {
    expect(claudeModelFamily("claude-opus-5-6")).toBe("opus");
    expect(claudeModelFamily("claude-sonnet-5-6")).toBe("sonnet");
    expect(claudeModelFamily("claude-fable-5-3")).toBe("fable");
    expect(claudeModelFamily("claude-mythos-5-2")).toBe("mythos");
    expect(claudeModelFamily("claude-haiku-5-6")).toBe("haiku");
    expect(claudeModelFamily("glm-4.7")).toBeNull();
  });

  it("formats readable labels structurally", () => {
    expect(formatClaudeModelLabel("claude-opus-5-6")).toBe("Opus 5.6");
    expect(formatClaudeModelLabel("claude-opus-4-8[1m]")).toBe("Opus 4.8 1M");
    expect(formatClaudeModelLabel("claude-opus-5")).toBe("Opus 5");
  });

  it("resolves observed frame model IDs and drops placeholders", () => {
    expect(resolveObservedClaudeModelId("<synthetic>")).toBeNull();
    expect(resolveObservedClaudeModelId("claude-opus-5-6-20261221")).toBe("claude-opus-5-6");
    expect(resolveObservedClaudeModelId("glm-4.7")).toBe("glm-4.7");
  });
});

describe("getDiscoveredClaudeModels and SDK-driven capabilities", () => {
  it("builds the catalog directly from live discovery with default, capabilities, and legacy aliases", () => {
    const models = getDiscoveredClaudeModels(SAMPLE_ADVERTISED_MODELS);
    const opus56 = models.find((model) => model.id === "claude-opus-5-6");
    const sonnet56 = models.find((model) => model.id === "claude-sonnet-5-6");
    const opus5 = models.find((model) => model.id === "claude-opus-5");
    const fable5 = models.find((model) => model.id === "claude-fable-5");
    const fable5Compat = models.find((model) => model.id === "claude-fable-5[1m]");
    const haiku45 = models.find((model) => model.id === "claude-haiku-4-5");

    expect(opus56?.isDefault).toBe(true);
    expect(models.filter((model) => model.isDefault)).toHaveLength(1);
    expect(opus56?.thinkingOptions?.map((option) => option.id)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultracode",
    ]);
    expect(opus5?.thinkingOptions?.map((option) => option.id)).toEqual([
      "off",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultracode",
    ]);
    expect(haiku45?.aliases).toEqual(["claude-haiku-4-5-20251001"]);
    expect(fable5?.aliases).toEqual(["claude-fable-5[1m]"]);
    expect(fable5Compat?.isSelectable).toBe(false);

    // SDK capability flags drive fast mode and disabled thinking directly.
    expect(claudeModelSupportsFastMode("claude-opus-5-6")).toBe(true);
    expect(claudeModelSupportsFastMode("claude-fable-5-2")).toBe(true);
    expect(claudeModelSupportsFastMode("claude-sonnet-5-6")).toBe(false);
    expect(claudeModelSupportsFastMode("us.anthropic.claude-opus-5-6-v1:0")).toBe(false);
    expect(resolveClaudeDisabledThinkingForModel("claude-opus-5-6")).toEqual({
      supported: false,
      fallbackThinkingOptionId: "high",
    });
    expect(resolveClaudeDisabledThinkingForModel("claude-opus-5")).toEqual({
      supported: true,
      fallbackThinkingOptionId: "high",
    });
    expect(sonnet56?.label).toBe("Sonnet 5.6");
  });

  it("enriches settings-configured models with discovered thinking options when available", () => {
    getDiscoveredClaudeModels(SAMPLE_ADVERTISED_MODELS);
    const resolved = resolveConfiguredClaudeModel({
      provider: "claude",
      id: "claude-opus-5-6",
      label: "Opus 5.6",
    });
    expect(resolved.thinkingOptions?.map((option) => option.id)).toContain("ultracode");
  });

  it("appends concrete models from Claude settings.json and unhides overridden compat entries", async () => {
    const configDir = await makeTempDir();
    await fs.writeFile(
      path.join(configDir, "settings.json"),
      JSON.stringify({
        model: "claude-fable-5[1m]",
        env: { ANTHROPIC_DEFAULT_OPUS_MODEL: "custom-gateway-model" },
      }),
    );

    const models = await getClaudeModelsWithSettings(logger, configDir, SAMPLE_ADVERTISED_MODELS);
    expect(models.find((model) => model.id === "claude-fable-5[1m]")?.isSelectable).toBe(true);
    expect(models.find((model) => model.id === "custom-gateway-model")?.description).toBe(
      "From Claude settings.json env.ANTHROPIC_DEFAULT_OPUS_MODEL",
    );
  });

  it("finds discovered or structurally formatted Claude models", () => {
    getDiscoveredClaudeModels(SAMPLE_ADVERTISED_MODELS);
    expect(findClaudeModel("claude-opus-5-6-20261221")?.label).toBe("Opus 5.6");
    expect(findClaudeModel("claude-opus-6-0")?.label).toBe("Opus 6.0");
  });
});

describe("persisted discovery cache and observed context windows", () => {
  it("persists discovered models across cache resets and serves them when discovery fails", async () => {
    const paseoHome = await makeTempDir("claude-cache-home-");
    const configDir = await makeTempDir("claude-cache-cfg-");

    const client1 = new ClaudeAgentClient({
      logger,
      paseoHome,
      runtimeSettings: { env: { CLAUDE_CONFIG_DIR: configDir } },
      resolveVersion: async () => "2.1.356",
      resolveBinary: async () => "/claude",
      discoverModels: async (options) =>
        discoverClaudeModels(options, () => ({
          supportedModels: async () => SAMPLE_ADVERTISED_MODELS,
          close: () => {},
        })),
    });

    const initialCatalog = await client1.fetchCatalog({});
    expect(initialCatalog.models.map((model) => model.id)).toContain("claude-opus-5-6");

    // Simulate a daemon restart by clearing in-memory discovery caches.
    forgetClaudeModelDiscoveries();
    resetClaudeDiscoveryCache();

    const client2 = new ClaudeAgentClient({
      logger,
      paseoHome,
      runtimeSettings: { env: { CLAUDE_CONFIG_DIR: configDir } },
      resolveVersion: async () => "2.1.356",
      resolveBinary: async () => "/claude",
      discoverModels: async () => {
        throw new Error("temporary probe failure");
      },
    });

    const fallbackCatalog = await client2.fetchCatalog({});
    expect(fallbackCatalog.models.map((model) => model.id)).toContain("claude-opus-5-6");
    expect(fallbackCatalog.models.find((model) => model.id === "claude-opus-5-6")?.isDefault).toBe(
      true,
    );
  });

  it("persists observed context window sizes across cache resets", async () => {
    const paseoHome = await makeTempDir("claude-ctx-home-");
    expect(getClaudeContextWindowMaxTokens("claude-opus-5-6")).toBeUndefined();
    expect(getClaudeContextWindowMaxTokens("claude-opus-4-8[1m]")).toBe(1_000_000);

    recordObservedClaudeContextWindow("claude-opus-5-6-20261221", 1_000_000, paseoHome);
    expect(getClaudeContextWindowMaxTokens("claude-opus-5-6")).toBe(1_000_000);

    // Give the async disk write a moment to flush, then reload from disk.
    await new Promise((resolve) => setTimeout(resolve, 50));
    resetClaudeDiscoveryCache();
    const { loadClaudeDiscoveryCache } = await import("./discovery-cache.js");
    await loadClaudeDiscoveryCache(paseoHome);
    expect(getClaudeContextWindowMaxTokens("claude-opus-5-6")).toBe(1_000_000);
  });
});

describe("parseClaudeCodeVersion", () => {
  it("prefers the Claude Code version over a wrapper banner", () => {
    expect(parseClaudeCodeVersion("wrapper 9.9.9\n2.1.356 (Claude Code)")).toEqual([2, 1, 356]);
  });
});

describe("Claude model discovery process", () => {
  it("does not send a prompt or persist a session and closes after discovery", async () => {
    let closed = false;
    let promptEnded: Promise<IteratorResult<unknown>> | undefined;
    const advertised: ModelInfo[] = [
      {
        value: "mythos",
        resolvedModel: "claude-mythos-5-1",
        displayName: "Mythos",
        description: "",
      },
    ];
    const probeRoot = await makeTempDir("claude-discovery-");
    vi.stubEnv("TMPDIR", probeRoot);
    vi.stubEnv("TEMP", probeRoot);
    vi.stubEnv("TMP", probeRoot);
    const probeCwd = await getProviderProbeCwd();
    await fs.writeFile(path.join(probeCwd, "retained-state"), "another helper's state");
    const models = await discoverClaudeModels(
      { resolveBinary: async () => "/claude", env: { CLAUDE_CONFIG_DIR: "/provider-config" } },
      (input) => {
        expect(input.options).toMatchObject({
          cwd: probeCwd,
          pathToClaudeCodeExecutable: "/claude",
          env: { CLAUDE_CONFIG_DIR: "/provider-config" },
          persistSession: false,
          tools: [],
          mcpServers: {},
          strictMcpConfig: true,
          settingSources: ["user"],
          settings: { disableAllHooks: true },
        });
        if (typeof input.prompt === "string") throw new Error("unexpected inference prompt");
        promptEnded = input.prompt[Symbol.asyncIterator]().next();
        return {
          supportedModels: async () => advertised,
          close: () => {
            closed = true;
          },
        };
      },
    );
    expect(await fs.readFile(path.join(probeCwd, "retained-state"), "utf8")).toBe(
      "another helper's state",
    );
    expect(await getProviderProbeCwd()).not.toBe(os.homedir());
    expect(models).toEqual(advertised);
    expect(closed).toBe(true);
    await expect(promptEnded).resolves.toEqual({ done: true, value: undefined });
  });

  it("times out and closes an unresponsive discovery process", async () => {
    let closed = false;
    await expect(
      discoverClaudeModels({ resolveBinary: async () => "/claude", env: {} }, () => ({
        supportedModels: () => new Promise(() => {}),
        close: () => {
          closed = true;
        },
      })),
    ).rejects.toThrow("Claude model discovery timed out");
    expect(closed).toBe(true);
  }, 10_000);

  it("closes a stalled probe when its refresh is canceled", async () => {
    const controller = new AbortController();
    const failure = new Error("refresh canceled");
    let assertCanSpawn: (() => void) | undefined;
    let closed = false;
    const result = discoverClaudeModels(
      { resolveBinary: async () => "/claude", env: {}, signal: controller.signal },
      (_input, context) => {
        assertCanSpawn = context.assertCanSpawn;
        return {
          supportedModels: () => {
            controller.abort(failure);
            return new Promise(() => {});
          },
          close: () => {
            closed = true;
          },
        };
      },
    );
    await expect(result).rejects.toBe(failure);
    expect(closed).toBe(true);
    expect(assertCanSpawn).toBeTypeOf("function");
    expect(() => assertCanSpawn?.()).toThrow(failure);
  });

  it("lists an upgraded CLI's models at once and starts an unchanged one once a minute", async () => {
    const advertised: Record<string, ClaudeAdvertisedModel[]> = {
      "2.1.267": SAMPLE_ADVERTISED_MODELS.filter((model) => model.value === "sonnet"),
      "2.1.293": SAMPLE_ADVERTISED_MODELS,
    };
    let installed = "2.1.267";
    let versionReadable = false;
    let now = 0;
    let probes = 0;
    const client = new ClaudeAgentClient({
      logger,
      runtimeSettings: { env: { CLAUDE_CONFIG_DIR: await makeTempDir("claude-upgrade-") } },
      resolveVersion: async () => {
        if (!versionReadable) throw new Error("no version");
        return installed;
      },
      resolveBinary: async () => "/claude",
      discoverModels: (options) =>
        discoverClaudeModels({ ...options, now: () => now }, () => {
          probes += 1;
          return { supportedModels: async () => advertised[installed], close: () => {} };
        }),
    });
    const refresh = async () => {
      const catalog = await client.fetchCatalog({ scope: "global", force: true });
      return catalog.models.map((model) => model.id);
    };

    expect(await refresh()).not.toContain("claude-opus-5-6");
    expect(probes).toBe(1);
    versionReadable = true;
    now = 5_000;
    expect(await refresh()).not.toContain("claude-opus-5-6");
    now = 10_000;
    await refresh();
    expect(probes).toBe(2);

    installed = "2.1.293";
    now = 15_000;
    expect(await refresh()).toContain("claude-opus-5-6");
    expect(probes).toBe(3);
    now = 20_000;
    expect(await refresh()).toContain("claude-opus-5-6");
    // A version that cannot be read again must not bring back the list from before the upgrade.
    versionReadable = false;
    now = 25_000;
    expect(await refresh()).toContain("claude-opus-5-6");
    expect(probes).toBe(3);
  });

  it("holds a failed probe back for a minute, but not a canceled one", async () => {
    let now = 0;
    let probes = 0;
    const failing = () => {
      probes += 1;
      return {
        supportedModels: async () => {
          throw new Error("probe failed");
        },
        close: () => {},
      };
    };
    const options = {
      resolveBinary: async () => "/claude",
      env: { CLAUDE_CONFIG_DIR: "/failing-account" },
      now: () => now,
    };
    await expect(discoverClaudeModels(options, failing)).rejects.toThrow("probe failed");
    now = 30_000;
    await expect(discoverClaudeModels(options, failing)).rejects.toThrow("probe failed");
    expect(probes).toBe(1);
    now = 2 * 60_000;
    await expect(discoverClaudeModels(options, failing)).rejects.toThrow("probe failed");
    expect(probes).toBe(2);
    // An upgrade may be what fixes the CLI, so another version is tried at once.
    const upgraded = { ...options, cliVersion: "2.1.293" };
    await expect(discoverClaudeModels(upgraded, failing)).rejects.toThrow("probe failed");
    expect(probes).toBe(3);
    forgetClaudeModelDiscoveries();
    const controller = new AbortController();
    const canceled = () => {
      probes += 1;
      return {
        supportedModels: () => {
          controller.abort(new Error("client left"));
          return new Promise<never>(() => {});
        },
        close: () => {},
      };
    };
    await expect(
      discoverClaudeModels({ ...options, signal: controller.signal }, canceled),
    ).rejects.toThrow("client left");
    await expect(discoverClaudeModels(options, failing)).rejects.toThrow("probe failed");
    expect(probes).toBe(5);
  });

  it("starts no probe while a full sign-in is about to renew, and reuses the last answer", async () => {
    const advertised = [
      { value: "fable", resolvedModel: "claude-fable-5-2", displayName: "Fable", description: "" },
    ];
    let now = 0;
    let probes = 0;
    const open = () => {
      probes += 1;
      return { supportedModels: async () => advertised, close: () => {} };
    };
    const options = {
      resolveBinary: async () => "/claude",
      env: { CLAUDE_CONFIG_DIR: "/renewing-account", VORTEO_CLAUDE_SIGN_IN: "full" },
      now: () => now,
      readGrant: async () => ({
        accessToken: "synthetic",
        hasRefreshToken: true,
        expiresAt: 60 * 60_000,
        scopes: [],
      }),
    };
    now = 55 * 60_000;
    expect(await discoverClaudeModels(options, open)).toEqual([]);
    expect(probes).toBe(0);
    now = 0;
    expect(await discoverClaudeModels(options, open)).toEqual(advertised);
    expect(probes).toBe(1);
    now = 30_000;
    expect(await discoverClaudeModels({ ...options, force: true }, open)).toEqual(advertised);
    expect(probes).toBe(1);
    now = 2 * 60_000;
    expect(await discoverClaudeModels({ ...options, force: true }, open)).toEqual(advertised);
    expect(probes).toBe(2);
    expect(await claudeRenewalDue(options.env, { readGrant: options.readGrant, now })).toBe(false);
    now = 55 * 60_000;
    expect(await claudeRenewalDue(options.env, { readGrant: options.readGrant, now })).toBe(true);
    expect(await discoverClaudeModels({ ...options, force: true }, open)).toEqual(advertised);
    // An upgrade does not lift the guard, and the account keeps its last list meanwhile.
    const upgraded = { ...options, force: true, cliVersion: "2.1.293" };
    expect(await discoverClaudeModels(upgraded, open)).toEqual(advertised);
    expect(probes).toBe(2);
  });

  it("renews a sign-in that expired with nothing using it, once, apart from the refresh", async () => {
    const advertised = [
      { value: "fable", resolvedModel: "claude-fable-5-2", displayName: "Fable", description: "" },
    ];
    let now = 0;
    let probes = 0;
    let expiresAt = 60 * 60_000;
    const outcomes: string[] = [];
    const open = () => {
      probes += 1;
      expiresAt = now + 8 * 60 * 60_000;
      return { supportedModels: async () => advertised, close: () => {} };
    };
    const refresh = new AbortController();
    const options = {
      resolveBinary: async () => "/claude",
      env: { CLAUDE_CONFIG_DIR: "/idle-account", VORTEO_CLAUDE_SIGN_IN: "full" },
      now: () => now,
      signal: refresh.signal,
      onIdleRenewal: (outcome: string) => void outcomes.push(outcome),
      readGrant: async () => ({
        accessToken: "synthetic",
        hasRefreshToken: true,
        expiresAt,
        scopes: [],
      }),
    };
    now = 60 * 60_000 + 30_000;
    expect(await discoverClaudeModels(options, open)).toEqual([]);
    expect(probes).toBe(0);
    now = 60 * 60_000 + 2 * 60_000;
    expect(await discoverClaudeModels(options, open)).toEqual([]);
    expect(await discoverClaudeModels(options, open)).toEqual([]);
    refresh.abort(new Error("client left"));
    await settleClaudeIdleRenewals();
    expect(probes).toBe(1);
    expect(outcomes).toEqual(["renewed"]);
    expect(await discoverClaudeModels({ ...options, signal: undefined }, open)).toEqual(advertised);
    expect(probes).toBe(1);
  });

  it("leaves the renewing CLI alone while it holds the renewal lock, then lets it exit by itself", async () => {
    const configDir = await makeTempDir("claude-idle-renewal-");
    const lock = path.join(configDir, ".oauth_refresh.lock");
    const child = Object.assign(new EventEmitter(), {
      exitCode: null as number | null,
      signalCode: null,
      kill: vi.fn(() => true),
    });
    let expiresAt = 0;
    let inputEnded = false;
    const closed = vi.fn();
    const outcomes: string[] = [];
    await fs.mkdir(lock);
    const open = ((
      input: { prompt: AsyncIterable<unknown> },
      context: { onChildProcess?: (process: unknown) => void },
    ) => {
      context.onChildProcess?.(child);
      void (async () => {
        for await (const message of input.prompt) void message;
        inputEnded = true;
        child.exitCode = 0;
        child.emit("exit", 0, null);
      })();
      expiresAt = Date.now() + 8 * 60 * 60_000;
      return { supportedModels: async () => [], close: closed };
    }) as unknown as Parameters<typeof discoverClaudeModels>[1];
    const options = {
      resolveBinary: async () => "/claude",
      env: { CLAUDE_CONFIG_DIR: configDir, VORTEO_CLAUDE_SIGN_IN: "full" },
      onIdleRenewal: (outcome: string) => void outcomes.push(outcome),
      readGrant: async () => ({
        accessToken: "synthetic",
        hasRefreshToken: true,
        expiresAt,
        scopes: [],
      }),
    };
    expect(await discoverClaudeModels(options, open)).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(inputEnded).toBe(false);
    expect(closed).not.toHaveBeenCalled();
    await fs.rm(lock, { recursive: true });
    await settleClaudeIdleRenewals();
    expect(inputEnded).toBe(true);
    expect(child.kill).not.toHaveBeenCalled();
    expect(outcomes).toEqual(["renewed"]);
  });
});
