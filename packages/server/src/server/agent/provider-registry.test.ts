import { homedir } from "node:os";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { ToolPolicy } from "@getpaseo/protocol/agent-types";
import type {
  ProviderAccountSupport,
  ProviderConnection,
  ProviderRegistration,
} from "@getpaseo/plugin/server/provider";

import { createTestLogger } from "../../test-utils/test-logger.js";
import { createHostKeyStore } from "../host-keys/host-key-store.js";
import type {
  AgentClient,
  AgentFeature,
  AgentModelDefinition,
  AgentMode,
  AgentSessionConfig,
  ProviderCatalog,
} from "./agent-sdk-types.js";

const CLAUDE_CUSTOM_THINKING_FIELDS = {
  thinkingOptions: [
    { id: "low", label: "Low" },
    { id: "medium", label: "Medium" },
    { id: "high", label: "High", isDefault: true },
    { id: "max", label: "Max" },
  ],
  defaultThinkingOptionId: "high",
} satisfies Partial<AgentModelDefinition>;

const mockState = vi.hoisted(() => {
  interface ConstructorEntry {
    runtimeSettings?: unknown;

    commandsRpcType?: unknown;
    gateway?: unknown;
  }

  return {
    constructorArgs: {
      claude: [] as ConstructorEntry[],
      codex: [] as ConstructorEntry[],
      copilot: [] as ConstructorEntry[],
      cursor: [] as Array<{
        command: string[];
        env?: Record<string, string>;
      }>,
      trae: [] as Array<{
        command: string[];
        env?: Record<string, string>;
      }>,
      kimi: [] as Array<{
        command: string[];
        env?: Record<string, string>;
      }>,
      pi: [] as ConstructorEntry[],
      genericAcp: [] as Array<{
        command: string[];
        env?: Record<string, string>;
        providerId?: string;
        label?: string;
      }>,
    },
    isCommandAvailable: vi.fn(async (_command: string) => false),
    runtimeModels: new Map<string, AgentModelDefinition[]>(),
    cursorListFeaturesConfigs: [] as AgentSessionConfig[],
    codexNativeArchiveCalls: [] as Array<{
      state: "archive" | "restore" | "copy";
      handle: unknown;
    }>,
    claudeGoalReads: [] as Array<{ provider: string; sessionId: string }>,
    reset() {
      this.constructorArgs.claude = [];
      this.constructorArgs.codex = [];
      this.constructorArgs.copilot = [];
      this.constructorArgs.cursor = [];
      this.constructorArgs.trae = [];
      this.constructorArgs.kimi = [];
      this.constructorArgs.pi = [];
      this.constructorArgs.genericAcp = [];
      this.isCommandAvailable.mockReset();
      this.isCommandAvailable.mockImplementation(async (_command: string) => false);
      this.runtimeModels.clear();
      this.cursorListFeaturesConfigs = [];
      this.codexNativeArchiveCalls = [];
      this.claudeGoalReads = [];
    },
  };
});

vi.mock("../../executable-resolution/executable-resolution.js", () => ({
  isCommandAvailable: mockState.isCommandAvailable,
}));

vi.mock("./providers/claude/agent.js", async () => {
  const { resolveConfiguredClaudeModel } = await import("./providers/claude/models.js");
  return {
    ClaudeAgentClient: class ClaudeAgentClient {
      readonly nativeGoalCommand = "/goal";
      async readNativeGoal(handle: { provider: string; sessionId: string }) {
        mockState.claudeGoalReads.push(handle);
        return "Ship the parser";
      }
      readonly capabilities = {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: true,
        supportsMcpServers: true,
        supportsReasoningStream: true,
        supportsToolInvocations: true,
      };
      readonly provider = "claude";
      readonly runtimeSettings?: unknown;

      constructor(options: { runtimeSettings?: unknown; gateway?: unknown }) {
        this.runtimeSettings = options.runtimeSettings;
        mockState.constructorArgs.claude.push({
          runtimeSettings: options.runtimeSettings,
          gateway: options.gateway,
        });
      }

      async createSession(): Promise<never> {
        throw new Error("not implemented");
      }

      async resumeSession(): Promise<never> {
        throw new Error("not implemented");
      }

      async fetchCatalog(): Promise<ProviderCatalog> {
        return {
          models: mockState.runtimeModels.get(this.provider) ?? [],
          modes: [],
        };
      }

      resolveConfiguredModel(model: AgentModelDefinition): AgentModelDefinition {
        return resolveConfiguredClaudeModel(model);
      }

      async isAvailable(): Promise<boolean> {
        const command: { mode?: string; argv?: string[] } | undefined =
          typeof this.runtimeSettings === "object" && this.runtimeSettings !== null
            ? Reflect.get(this.runtimeSettings, "command")
            : undefined;
        if (command?.mode === "replace") {
          const { isCommandAvailable } =
            await import("../../executable-resolution/executable-resolution.js");
          return await isCommandAvailable(command.argv?.[0] ?? "");
        }
        return true;
      }
    },
  };
});

vi.mock("./providers/codex-app-server-agent.js", () => ({
  CodexAppServerAgentClient: class CodexAppServerAgentClient {
    readonly capabilities = {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    };
    readonly provider = "codex";
    readonly runtimeSettings?: unknown;

    constructor(_logger: unknown, runtimeSettings?: unknown) {
      this.runtimeSettings = runtimeSettings;
      mockState.constructorArgs.codex.push({ runtimeSettings });
    }

    async createSession(): Promise<never> {
      throw new Error("not implemented");
    }

    async resumeSession(): Promise<never> {
      throw new Error("not implemented");
    }

    async fetchCatalog(): Promise<ProviderCatalog> {
      return {
        models: mockState.runtimeModels.get(this.provider) ?? [],
        modes: [],
      };
    }

    async archiveNativeSession(handle: unknown): Promise<void> {
      mockState.codexNativeArchiveCalls.push({ state: "archive", handle });
    }

    async unarchiveNativeSession(handle: unknown): Promise<void> {
      mockState.codexNativeArchiveCalls.push({ state: "restore", handle });
    }

    async forkNativeSession(handle: { sessionId: string }) {
      mockState.codexNativeArchiveCalls.push({ state: "copy", handle });
      return { provider: "codex", sessionId: `${handle.sessionId}-copy` };
    }

    async isAvailable(): Promise<boolean> {
      const command: { mode?: string; argv?: string[] } | undefined =
        typeof this.runtimeSettings === "object" && this.runtimeSettings !== null
          ? Reflect.get(this.runtimeSettings, "command")
          : undefined;
      if (command?.mode === "replace") {
        const { isCommandAvailable } =
          await import("../../executable-resolution/executable-resolution.js");
        return await isCommandAvailable(command.argv?.[0] ?? "");
      }
      return true;
    }
  },
}));

vi.mock("./providers/copilot-acp-agent.js", () => ({
  CopilotACPAgentClient: class CopilotACPAgentClient {
    readonly capabilities = {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    };
    readonly provider = "copilot";
    readonly runtimeSettings?: unknown;

    constructor(options: { runtimeSettings?: unknown }) {
      this.runtimeSettings = options.runtimeSettings;
      mockState.constructorArgs.copilot.push({
        runtimeSettings: options.runtimeSettings,
      });
    }

    async createSession(): Promise<never> {
      throw new Error("not implemented");
    }

    async resumeSession(): Promise<never> {
      throw new Error("not implemented");
    }

    async fetchCatalog(): Promise<ProviderCatalog> {
      return {
        models: mockState.runtimeModels.get(this.provider) ?? [],
        modes: [],
      };
    }

    async isAvailable(): Promise<boolean> {
      const command: { mode?: string; argv?: string[] } | undefined =
        typeof this.runtimeSettings === "object" && this.runtimeSettings !== null
          ? Reflect.get(this.runtimeSettings, "command")
          : undefined;
      if (command?.mode === "replace") {
        const { isCommandAvailable } =
          await import("../../executable-resolution/executable-resolution.js");
        return await isCommandAvailable(command.argv?.[0] ?? "");
      }
      return true;
    }
  },
}));

vi.mock("./providers/pi/agent.js", () => ({
  PiRpcAgentClient: class PiRpcAgentClient {
    readonly capabilities = {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    };
    readonly provider = "pi";
    readonly runtimeSettings?: unknown;

    constructor(options: {
      runtimeSettings?: unknown;

      commandsRpcType?: unknown;
    }) {
      this.runtimeSettings = options.runtimeSettings;
      const entry: ConstructorEntry = {
        runtimeSettings: options.runtimeSettings,
      };
      if (options.commandsRpcType !== undefined) {
        entry.commandsRpcType = options.commandsRpcType;
      }
      mockState.constructorArgs.pi.push(entry);
    }

    async createSession(): Promise<never> {
      throw new Error("not implemented");
    }

    async resumeSession(): Promise<never> {
      throw new Error("not implemented");
    }

    async fetchCatalog(): Promise<ProviderCatalog> {
      return {
        models: mockState.runtimeModels.get(this.provider) ?? [],
        modes: [],
      };
    }

    async isAvailable(): Promise<boolean> {
      return true;
    }
  },
}));

vi.mock("./providers/generic-acp-agent.js", () => ({
  GenericACPAgentClient: class GenericACPAgentClient {
    capabilities = {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    };
    readonly provider = "acp";
    readonly runtimeSettings?: unknown;

    constructor(options: {
      command: string[];
      env?: Record<string, string>;
      providerId?: string;
      label?: string;
    }) {
      this.runtimeSettings = {
        command: {
          mode: "replace",
          argv: options.command,
        },
        env: options.env,
      };
      mockState.constructorArgs.genericAcp.push({
        command: options.command,
        env: options.env,
        providerId: options.providerId,
        label: options.label,
      });
    }

    async createSession(): Promise<never> {
      throw new Error("not implemented");
    }

    async resumeSession(): Promise<never> {
      throw new Error("not implemented");
    }

    async fetchCatalog(): Promise<ProviderCatalog> {
      return {
        models: mockState.runtimeModels.get(this.provider) ?? [],
        modes: [],
      };
    }

    async isAvailable(): Promise<boolean> {
      return true;
    }
  },
}));

vi.mock("./providers/cursor-acp-agent.js", () => ({
  CursorACPAgentClient: class CursorACPAgentClient {
    readonly capabilities = {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    };
    readonly provider = "acp";
    readonly runtimeSettings?: unknown;

    constructor(options: { command: string[]; env?: Record<string, string> }) {
      this.runtimeSettings = {
        command: {
          mode: "replace",
          argv: options.command,
        },
        env: options.env,
      };
      mockState.constructorArgs.cursor.push({
        command: options.command,
        env: options.env,
      });
    }

    async createSession(): Promise<never> {
      throw new Error("not implemented");
    }

    async resumeSession(): Promise<never> {
      throw new Error("not implemented");
    }

    async fetchCatalog(): Promise<ProviderCatalog> {
      return {
        models: mockState.runtimeModels.get(this.provider) ?? [],
        modes: [],
      };
    }

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async listFeatures(config: AgentSessionConfig): Promise<AgentFeature[]> {
      mockState.cursorListFeaturesConfigs.push(config);
      return [
        {
          type: "select",
          id: "fast",
          label: "Fast",
          value: "false",
          options: [{ id: "false", label: "Off" }],
        },
      ];
    }
  },
}));

vi.mock("./providers/trae-acp-agent.js", () => ({
  TraeACPAgentClient: class TraeACPAgentClient {
    readonly capabilities = {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    };
    readonly provider = "acp";
    readonly runtimeSettings?: unknown;

    constructor(options: { command: string[]; env?: Record<string, string> }) {
      this.runtimeSettings = {
        command: {
          mode: "replace",
          argv: options.command,
        },
        env: options.env,
      };
      mockState.constructorArgs.trae.push({
        command: options.command,
        env: options.env,
      });
    }

    async createSession(): Promise<never> {
      throw new Error("not implemented");
    }

    async resumeSession(): Promise<never> {
      throw new Error("not implemented");
    }

    async fetchCatalog(): Promise<ProviderCatalog> {
      return {
        models: mockState.runtimeModels.get(this.provider) ?? [],
        modes: [],
      };
    }

    async isAvailable(): Promise<boolean> {
      return true;
    }
  },
}));

vi.mock("./providers/kimi-acp-agent.js", () => ({
  KimiACPAgentClient: class KimiACPAgentClient {
    readonly capabilities = {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    };
    readonly provider = "acp";
    readonly runtimeSettings?: unknown;

    constructor(options: { command: string[]; env?: Record<string, string> }) {
      this.runtimeSettings = {
        command: {
          mode: "replace",
          argv: options.command,
        },
        env: options.env,
      };
      mockState.constructorArgs.kimi.push({
        command: options.command,
        env: options.env,
      });
    }

    async createSession(): Promise<never> {
      throw new Error("not implemented");
    }

    async resumeSession(): Promise<never> {
      throw new Error("not implemented");
    }

    async fetchCatalog(): Promise<ProviderCatalog> {
      return {
        models: mockState.runtimeModels.get(this.provider) ?? [],
        modes: [],
      };
    }

    async isAvailable(): Promise<boolean> {
      return true;
    }
  },
}));

import {
  AGENT_PROVIDER_DEFINITIONS,
  buildProviderRegistry,
  createAllClients,
} from "./provider-registry.js";
import { PluginAgentClientRegistry } from "./plugin-provider.js";
import type { HostedSessionRouting } from "../session-host/hosted-agent-client.js";
import { FakeOmp } from "./providers/omp/test-utils/fake-omp.js";
import {
  indexDiscoveredClaudeModels,
  resetClaudeDiscoveryCache,
} from "./providers/claude/discovery-cache.js";

const logger = createTestLogger();

beforeEach(() => {
  mockState.reset();
  resetClaudeDiscoveryCache();
});

test("builds registry with no overrides — same as built-in count", () => {
  const registry = buildProviderRegistry(logger);

  expect(Object.keys(registry)).toHaveLength(AGENT_PROVIDER_DEFINITIONS.length);
});

test("registry clients forward their Session Host's private Acceptance capability", () => {
  const connector: HostedSessionRouting["connector"] = {
    connect: async () => null,
    current: () => null,
    present: async () => false,
    hostState: async () => "gone",
    knownMcpTokens: () => [],
    close: () => undefined,
  };
  const hosted = buildProviderRegistry(logger, {
    sessionHost: { connector, isEnabled: () => true, logger },
  });
  expect(hosted.claude.createClient(logger).supportsHostedPrivateAcceptance).toBe(true);
  expect(hosted.codex.createClient(logger).supportsHostedPrivateAcceptance).toBe(true);
  expect(
    buildProviderRegistry(logger).claude.createClient(logger).supportsHostedPrivateAcceptance,
  ).toBeUndefined();
});

test("includes mock provider only for development builds", () => {
  expect(buildProviderRegistry(logger).mock).toBeUndefined();
  expect(buildProviderRegistry(logger, { isDev: false }).mock).toBeUndefined();

  const registry = buildProviderRegistry(logger, { isDev: true });

  expect(registry.mock).toMatchObject({
    id: "mock",
    label: "Mock Load Test",
    defaultModeId: "load-test",
  });
});

test("built-in override applies command", () => {
  buildProviderRegistry(logger, {
    providerOverrides: {
      claude: {
        command: ["/opt/custom-claude", "--verbose"],
      },
    },
  });

  expect(mockState.constructorArgs.claude[0]).toEqual({
    runtimeSettings: {
      command: {
        mode: "replace",
        argv: ["/opt/custom-claude", "--verbose"],
      },
      env: undefined,
    },
  });
});

test("built-in override applies env", () => {
  buildProviderRegistry(logger, {
    providerOverrides: {
      claude: {
        env: {
          CLAUDE_CONFIG_DIR: "/tmp/claude",
        },
      },
    },
  });

  expect(mockState.constructorArgs.claude[0]).toEqual({
    runtimeSettings: {
      command: undefined,
      env: {
        CLAUDE_CONFIG_DIR: "/tmp/claude",
      },
    },
  });
});

test("OMP is a disabled built-in backed by the real OMP adapter", async () => {
  const omp = new FakeOmp();
  const registry = buildProviderRegistry(logger, { ompRuntime: omp });

  expect(registry.omp).toMatchObject({
    id: "omp",
    label: "Oh My Pi",
    enabled: false,
    derivedFromProviderId: null,
  });
  const client = registry.omp.createClient(logger);
  expect(client.provider).toBe("omp");
  const session = await client.createSession({ provider: "omp", cwd: "/tmp/registry-omp" });
  expect(omp.recordedLaunches).toEqual([
    expect.objectContaining({
      cwd: "/tmp/registry-omp",
      protocolMode: "rpc-ui",
      argv: ["omp", "--mode", "rpc-ui", "--approval-mode", "yolo"],
    }),
  ]);
  await session.close();
});

test("OMP can be enabled without custom provider boilerplate", () => {
  const registry = buildProviderRegistry(logger, {
    providerOverrides: {
      omp: { enabled: true },
    },
  });

  expect(registry.omp.enabled).toBe(true);
});

test("new provider extending claude appears in registry", () => {
  const registry = buildProviderRegistry(logger, {
    providerOverrides: {
      zai: {
        extends: "claude",
        label: "ZAI",
        description: "Claude with ZAI defaults",
      },
    },
  });

  expect(registry.zai).toBeDefined();
  expect(registry.zai.label).toBe("ZAI");
  expect(registry.zai.description).toBe("Claude with ZAI defaults");
  expect(registry.zai.createClient(logger).provider).toBe("zai");
});

test("new provider extending codex archives, unarchives and copies its native sessions", async () => {
  const registry = buildProviderRegistry(logger, {
    providerOverrides: { "my-codex": { extends: "codex", label: "My Codex" } },
  });
  const client = registry["my-codex"].createClient(logger);
  const handle = { provider: "my-codex", sessionId: "thread-1", nativeHandle: "thread-1" };

  await client.archiveNativeSession?.(handle);
  await client.unarchiveNativeSession?.(handle);
  // A thread another program holds continues in a copy; the wrapper must not drop the operation.
  const copy = await client.forkNativeSession?.(handle, { cwd: "/work" });

  expect(mockState.codexNativeArchiveCalls).toEqual([
    { state: "archive", handle: { ...handle, provider: "codex" } },
    { state: "restore", handle: { ...handle, provider: "codex" } },
    { state: "copy", handle: { ...handle, provider: "codex" } },
  ]);
  expect(copy).toEqual({ provider: "my-codex", sessionId: "thread-1-copy" });
});

test("new provider extending claude reads the goal kept in its native sessions", async () => {
  const registry = buildProviderRegistry(logger, {
    providerOverrides: { "my-claude": { extends: "claude", label: "My Claude" } },
  });
  const client = registry["my-claude"].createClient(logger);
  const handle = { provider: "my-claude", sessionId: "session-1" };

  expect(client.nativeGoalCommand).toBe("/goal");
  await expect(client.readNativeGoal?.(handle)).resolves.toBe("Ship the parser");
  expect(mockState.claudeGoalReads).toEqual([{ ...handle, provider: "claude" }]);
});

test("built-in OMP override keeps the real OMP adapter enabled and launchable", async () => {
  const omp = new FakeOmp(["custom-omp"]);
  const registry = buildProviderRegistry(logger, {
    ompRuntime: omp,
    providerOverrides: {
      omp: {
        label: "OMP",
        command: ["omp"],
        params: {
          sessionDir: "~/.omp/agent/sessions",
        },
      },
    },
  });

  const client = registry.omp.createClient(logger);
  const session = await client.createSession({ provider: "omp", cwd: "/tmp/registry-override" });
  expect(client.provider).toBe("omp");
  expect(omp.recordedLaunches[0]?.argv).toEqual([
    "custom-omp",
    "--mode",
    "rpc-ui",
    "--approval-mode",
    "yolo",
  ]);
  await session.close();
});

test("new provider extending acp uses GenericACPAgentClient", () => {
  const registry = buildProviderRegistry(logger, {
    providerOverrides: {
      "my-agent": {
        extends: "acp",
        label: "My Agent",
        command: ["my-agent", "--acp"],
        env: {
          ACP_TOKEN: "secret",
        },
      },
    },
  });

  expect(registry["my-agent"].createClient(logger).provider).toBe("my-agent");
  expect(mockState.constructorArgs.genericAcp).toEqual([
    {
      command: ["my-agent", "--acp"],
      env: {
        ACP_TOKEN: "secret",
      },
      providerId: "my-agent",
      label: "My Agent",
    },
    {
      command: ["my-agent", "--acp"],
      env: {
        ACP_TOKEN: "secret",
      },
      providerId: "my-agent",
      label: "My Agent",
    },
  ]);
});

test("Hub E2E ACP provider applies exact grants for its injected MCP server", () => {
  const registry = buildProviderRegistry(logger, {
    providerOverrides: {
      "hub-e2e": {
        extends: "acp",
        label: "Hub E2E",
        command: ["hub-e2e-agent"],
      },
    },
  });
  const config = {
    provider: "hub-e2e",
    cwd: "/tmp/hub-e2e",
    mcpServers: { hub: { type: "http" as const, url: "http://127.0.0.1/execution" } },
  };
  const toolPolicy = {
    preapproved: [
      { kind: "mcp" as const, server: "hub", tool: "reply" },
      { kind: "mcp" as const, server: "hub", tool: "finish_execution" },
    ],
  };

  expect(registry["hub-e2e"].applyToolPolicy(config, toolPolicy)).toEqual({
    ...config,
    toolPolicy,
  });
});

test.each([
  { kind: "mcp", server: "hub", tool: "*" },
  { kind: "mcp", server: "other", tool: "finish_execution" },
  { kind: "mcp", server: "hub", tool: "" },
  { kind: "native", server: "hub", tool: "Bash" },
])("Hub E2E ACP provider rejects unsupported grant $kind:$server:$tool", (grant) => {
  const registry = buildProviderRegistry(logger, {
    providerOverrides: {
      "hub-e2e": {
        extends: "acp",
        label: "Hub E2E",
        command: ["hub-e2e-agent"],
      },
    },
  });

  expect(() =>
    registry["hub-e2e"].applyToolPolicy({ provider: "hub-e2e", cwd: "/tmp/hub-e2e" }, {
      preapproved: [grant],
    } as unknown as ToolPolicy),
  ).toThrow(/accepts only exact MCP tool grants for the injected 'hub' server/u);
});

test("ordinary custom ACP providers remain fail-closed for exact MCP grants", () => {
  const registry = buildProviderRegistry(logger, {
    providerOverrides: {
      "my-agent": {
        extends: "acp",
        label: "My Agent",
        command: ["my-agent"],
      },
    },
  });

  expect(() =>
    registry["my-agent"].applyToolPolicy(
      { provider: "my-agent", cwd: "/tmp/my-agent" },
      { preapproved: [{ kind: "mcp", server: "hub", tool: "finish_execution" }] },
    ),
  ).toThrow(/cannot preapprove exact MCP tools for unattended execution/u);
});

test("ACP provider configuration retains opaque options", () => {
  const registry = buildProviderRegistry(logger, {
    providerOverrides: {
      "no-mcp-acp": {
        extends: "acp",
        label: "No MCP ACP",
        command: ["no-mcp-acp", "serve"],
        options: { supportsMcpServers: false },
      },
    },
  });
  expect(registry["no-mcp-acp"].configuration?.providerOptions).toEqual({
    supportsMcpServers: false,
  });
});

test("cursor provider extending acp uses CursorACPAgentClient", () => {
  const registry = buildProviderRegistry(logger, {
    providerOverrides: {
      cursor: {
        extends: "acp",
        label: "Cursor",
        command: ["cursor-agent", "acp"],
        env: {
          CURSOR_AGENT_LOG: "debug",
        },
      },
    },
  });

  expect(registry.cursor.createClient(logger).provider).toBe("cursor");
  expect(mockState.constructorArgs.cursor).toEqual([
    {
      command: ["cursor-agent", "acp"],
      env: {
        CURSOR_AGENT_LOG: "debug",
      },
    },
    {
      command: ["cursor-agent", "acp"],
      env: {
        CURSOR_AGENT_LOG: "debug",
      },
    },
  ]);
  expect(mockState.constructorArgs.genericAcp).toEqual([]);
});

test("wrapped cursor client lists ACP features through the inner provider", async () => {
  const registry = buildProviderRegistry(logger, {
    providerOverrides: {
      cursor: {
        extends: "acp",
        label: "Cursor",
        command: ["cursor-agent", "acp"],
      },
    },
  });

  const client = registry.cursor.createClient(logger);

  await expect(
    client.listFeatures?.({
      provider: "cursor",
      cwd: "/tmp/cursor",
    }),
  ).resolves.toEqual([
    {
      type: "select",
      id: "fast",
      label: "Fast",
      value: "false",
      options: [{ id: "false", label: "Off" }],
    },
  ]);
  expect(mockState.cursorListFeaturesConfigs).toEqual([
    {
      provider: "acp",
      cwd: "/tmp/cursor",
    },
  ]);
});

test("traecli provider extending acp uses TraeACPAgentClient", () => {
  const registry = buildProviderRegistry(logger, {
    providerOverrides: {
      traecli: {
        extends: "acp",
        label: "TRAE CLI",
        command: ["traecli", "acp", "serve"],
      },
    },
  });

  expect(registry.traecli.createClient(logger).provider).toBe("traecli");
  expect(mockState.constructorArgs.trae).toEqual([
    {
      command: ["traecli", "acp", "serve"],
      env: undefined,
    },
    {
      command: ["traecli", "acp", "serve"],
      env: undefined,
    },
  ]);
  expect(mockState.constructorArgs.genericAcp).toEqual([]);
});

test("kimi provider extending acp uses KimiACPAgentClient", () => {
  const registry = buildProviderRegistry(logger, {
    providerOverrides: {
      kimi: {
        extends: "acp",
        label: "Kimi Code CLI",
        command: ["kimi", "acp"],
      },
    },
  });

  expect(registry.kimi.createClient(logger).provider).toBe("kimi");
  expect(mockState.constructorArgs.kimi).toEqual([
    {
      command: ["kimi", "acp"],
      env: undefined,
    },
    {
      command: ["kimi", "acp"],
      env: undefined,
    },
  ]);
  expect(mockState.constructorArgs.genericAcp).toEqual([]);
});

test('extends: "acp" without command throws', () => {
  expect(() =>
    buildProviderRegistry(logger, {
      providerOverrides: {
        "my-agent": {
          extends: "acp",
          label: "My Agent",
        },
      },
    }),
  ).toThrowError("ACP provider 'my-agent' requires a command");
});

test("custom provider without label throws", () => {
  expect(() =>
    buildProviderRegistry(logger, {
      providerOverrides: {
        zai: {
          extends: "claude",
        },
      },
    }),
  ).toThrowError("Custom provider 'zai' requires a label");
});

test("enabled: false keeps provider metadata in registry", () => {
  const registry = buildProviderRegistry(logger, {
    providerOverrides: {
      claude: {
        enabled: false,
      },
    },
  });

  expect(registry.claude).toMatchObject({
    id: "claude",
    label: "Claude",
    description: "Anthropic's multi-tool assistant with MCP support, streaming, and deep reasoning",
    defaultModeId: "auto",
    enabled: false,
  });
  expect(registry.claude.modes).toEqual(
    AGENT_PROVIDER_DEFINITIONS.find((definition) => definition.id === "claude")?.modes,
  );
  expect(registry.codex.enabled).toBe(true);
});

test("enabled: false still produces a client (enabled gate is enforced elsewhere)", () => {
  const clients = createAllClients(logger, {
    providerOverrides: {
      claude: {
        enabled: false,
      },
    },
  });

  expect(clients.claude).toBeDefined();
  expect(mockState.constructorArgs.claude.length).toBeGreaterThan(0);
  expect(clients.codex).toBeDefined();
});

test("provider override command can be PATH-resolved and still report available", async () => {
  mockState.isCommandAvailable.mockResolvedValue(true);

  const registry = buildProviderRegistry(logger, {
    providerOverrides: {
      claude: {
        command: ["claude", "--flag"],
      },
    },
  });

  await expect(registry.claude.createClient(logger).isAvailable()).resolves.toBe(true);
  expect(mockState.isCommandAvailable).toHaveBeenCalledWith("claude");
});

test("disallowedTools flows through to runtime settings", () => {
  buildProviderRegistry(logger, {
    providerOverrides: {
      claude: {
        disallowedTools: ["WebSearch", "WebFetch"],
      },
    },
  });

  expect(mockState.constructorArgs.claude[0]).toEqual({
    runtimeSettings: {
      command: undefined,
      env: undefined,
      disallowedTools: ["WebSearch", "WebFetch"],
    },
  });
});

test("derived provider inherits and merges disallowedTools from base", () => {
  buildProviderRegistry(logger, {
    providerOverrides: {
      claude: {
        disallowedTools: ["WebSearch"],
      },
      zai: {
        extends: "claude",
        label: "ZAI",
        disallowedTools: ["ComputerUse"],
      },
    },
  });

  const zaiArgs = mockState.constructorArgs.claude.find((entry) => {
    const disallowedTools: string[] | undefined =
      typeof entry.runtimeSettings === "object" && entry.runtimeSettings !== null
        ? Reflect.get(entry.runtimeSettings, "disallowedTools")
        : undefined;
    return Array.isArray(disallowedTools) && disallowedTools.includes("ComputerUse");
  });
  expect(zaiArgs).toBeDefined();
  const zaiDisallowedTools: string[] =
    typeof zaiArgs!.runtimeSettings === "object" && zaiArgs!.runtimeSettings !== null
      ? Reflect.get(zaiArgs!.runtimeSettings, "disallowedTools")
      : [];
  expect(zaiDisallowedTools).toEqual(["WebSearch", "ComputerUse"]);
});

test("a gateway account takes no settings from the built-in Claude entry and never runs in the session host", () => {
  const keys = createHostKeyStore("/nonexistent-daemon-home");
  // The session host wrapper asks its routing logger for a child logger when it is created.
  const routingLogger = createTestLogger();
  const hostedWrappers = vi.spyOn(routingLogger, "child");
  const registry = buildProviderRegistry(logger, {
    hostKeys: keys,
    gatewayAccountsRoot: "/daemon-home/gateway-accounts",
    sessionHost: { connector: {} as never, isEnabled: () => true, logger: routingLogger },
    providerOverrides: {
      claude: {
        env: { ANTHROPIC_API_KEY: "sk-ant-api-synthetic", CLAUDE_CONFIG_DIR: "/shared" },
        options: { extraArgs: { settings: "/shared/settings-with-a-credential.json" } },
      },
      "gateway-acme": {
        extends: "claude",
        label: "Acme gateway",
        gateway: {},
        env: { ANTHROPIC_BASE_URL: "https://gw.example.test", CLAUDE_CONFIG_DIR: "/own" },
      },
    },
  });
  const wrappedBefore = hostedWrappers.mock.calls.length;
  registry["gateway-acme"].createClient(logger);
  const entry = mockState.constructorArgs.claude.find((args) => args.gateway !== undefined);
  expect(entry?.gateway).toEqual({
    accountId: "gateway-acme",
    keys,
    plainHttp: false,
    folder: "/daemon-home/gateway-accounts/gateway-acme",
  });
  // Nor the built-in entry's provider options, whose settings file could carry a credential.
  expect(registry["gateway-acme"].configuration?.providerOptions).toBeUndefined();
  expect(entry?.runtimeSettings).toMatchObject({
    env: { ANTHROPIC_BASE_URL: "https://gw.example.test", CLAUDE_CONFIG_DIR: "/own" },
  });
  expect(Reflect.get(Object(entry?.runtimeSettings), "env")).not.toHaveProperty(
    "ANTHROPIC_API_KEY",
  );
  // The gateway's client is not wrapped for the session host.
  expect(hostedWrappers.mock.calls.length).toBe(wrappedBefore);
});

test("extension inherits base override — override claude command, zai extends claude gets overridden command", () => {
  buildProviderRegistry(logger, {
    providerOverrides: {
      claude: {
        command: ["/opt/custom-claude"],
      },
      zai: {
        extends: "claude",
        label: "ZAI",
      },
    },
  });

  expect(mockState.constructorArgs.claude).toHaveLength(2);
  expect(
    mockState.constructorArgs.claude.every((entry) => {
      const command: { argv?: string[] } | undefined =
        typeof entry.runtimeSettings === "object" && entry.runtimeSettings !== null
          ? Reflect.get(entry.runtimeSettings, "command")
          : undefined;
      return command?.argv?.[0] === "/opt/custom-claude";
    }),
  ).toBe(true);
});

test("an account that extends a pooled provider inherits its settings but not its memory pool", () => {
  buildProviderRegistry(logger, {
    providerOverrides: {
      claude: { memoryPool: "team", env: { CLAUDE_CONFIG_DIR: "/tmp/claude" } },
      "claude-second": { extends: "claude", label: "Second" },
      "claude-third": { extends: "claude", label: "Third", memoryPool: "other" },
    },
  });
  const settings = mockState.constructorArgs.claude.map((entry) => {
    const runtime = entry.runtimeSettings as { env?: Record<string, string>; memoryPool?: string };
    return { home: runtime.env?.CLAUDE_CONFIG_DIR, pool: runtime.memoryPool ?? null };
  });
  expect(settings).toHaveLength(3);
  expect(settings.map((entry) => entry.home)).toEqual(Array(3).fill("/tmp/claude"));
  // Sharing memory is each account's own choice: only a definition that names a pool has one.
  expect(settings.map((entry) => entry.pool).toSorted()).toEqual(
    [null, "other", "team"].toSorted(),
  );
});

describe("model merging", () => {
  test("profile models replace runtime models", async () => {
    mockState.runtimeModels.set("codex", [
      {
        provider: "codex",
        id: "runtime-pro",
        label: "Runtime Pro",
      },
    ]);

    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        codex: {
          models: [
            {
              id: "profile-fast",
              label: "Profile Fast",
            },
          ],
        },
      },
    });

    const { models } = await registry.codex.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/registry-models",
      force: false,
    });

    expect(models.map((model) => model.id)).toEqual(["profile-fast"]);
  });

  test("profile models exclude runtime models entirely", async () => {
    mockState.runtimeModels.set("codex", [
      {
        provider: "codex",
        id: "shared-model",
        label: "Runtime Label",
      },
      {
        provider: "codex",
        id: "runtime-only",
        label: "Runtime Only",
      },
    ]);

    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        codex: {
          models: [
            {
              id: "shared-model",
              label: "Profile Label",
            },
          ],
        },
      },
    });

    const { models } = await registry.codex.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/registry-models",
      force: false,
    });

    expect(models).toEqual([
      {
        provider: "codex",
        id: "shared-model",
        label: "Profile Label",
      },
    ]);
  });

  test("profile isDefault preserved without runtime models", async () => {
    mockState.runtimeModels.set("codex", [
      {
        provider: "codex",
        id: "runtime-default",
        label: "Runtime Default",
        isDefault: true,
      },
    ]);

    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        codex: {
          models: [
            {
              id: "profile-default",
              label: "Profile Default",
              isDefault: true,
            },
          ],
        },
      },
    });

    const { models } = await registry.codex.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/registry-models",
      force: false,
    });

    expect(models).toEqual([
      {
        provider: "codex",
        id: "profile-default",
        label: "Profile Default",
        isDefault: true,
      },
    ]);
  });

  test("profile thinking option default is normalized onto the model", async () => {
    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        codex: {
          models: [
            {
              id: "profile-default",
              label: "Profile Default",
              isDefault: true,
              thinkingOptions: [
                { id: "off", label: "Off" },
                { id: "max", label: "Max", isDefault: true },
              ],
            },
          ],
        },
      },
    });

    const { models } = await registry.codex.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/registry-models",
      force: false,
    });

    expect(models).toEqual([
      {
        provider: "codex",
        id: "profile-default",
        label: "Profile Default",
        isDefault: true,
        thinkingOptions: [
          { id: "off", label: "Off" },
          { id: "max", label: "Max", isDefault: true },
        ],
        defaultThinkingOptionId: "max",
      },
    ]);
  });

  test("additional models append to runtime models", async () => {
    mockState.runtimeModels.set("claude", [
      {
        provider: "claude",
        id: "runtime-pro",
        label: "Runtime Pro",
      },
    ]);

    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        claude: {
          additionalModels: [
            {
              id: "profile-fast",
              label: "Profile Fast",
            },
          ],
        },
      },
    });

    const { models } = await registry.claude.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/registry-models",
      force: false,
    });

    expect(models).toEqual([
      {
        provider: "claude",
        id: "runtime-pro",
        label: "Runtime Pro",
      },
      {
        provider: "claude",
        id: "profile-fast",
        label: "Profile Fast",
        ...CLAUDE_CUSTOM_THINKING_FIELDS,
      },
    ]);
  });

  test("built-in Claude profile models replace runtime models (issue #1299)", async () => {
    mockState.runtimeModels.set("claude", [
      {
        provider: "claude",
        id: "runtime-model",
        label: "Runtime Model",
      },
      {
        provider: "claude",
        id: "shared-model",
        label: "Runtime Label",
      },
    ]);

    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        claude: {
          models: [
            {
              id: "shared-model",
              label: "Profile Label",
            },
            {
              id: "profile-model",
              label: "Profile Model",
            },
          ],
        },
      },
    });

    const { models } = await registry.claude.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/registry-models",
      force: false,
    });

    expect(models).toEqual([
      {
        provider: "claude",
        id: "shared-model",
        label: "Profile Label",
        ...CLAUDE_CUSTOM_THINKING_FIELDS,
      },
      {
        provider: "claude",
        id: "profile-model",
        label: "Profile Model",
        ...CLAUDE_CUSTOM_THINKING_FIELDS,
      },
    ]);
  });

  test("additional models merge onto profile replacement models", async () => {
    mockState.runtimeModels.set("codex", [
      {
        provider: "codex",
        id: "runtime-pro",
        label: "Runtime Pro",
      },
    ]);

    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        codex: {
          models: [
            {
              id: "profile-curated",
              label: "Profile Curated",
            },
          ],
          additionalModels: [
            {
              id: "profile-extra",
              label: "Profile Extra",
            },
          ],
        },
      },
    });

    const { models } = await registry.codex.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/registry-models",
      force: false,
    });

    expect(models.map((model) => model.id)).toEqual(["profile-curated", "profile-extra"]);
  });

  test("additional models override matching runtime models in place", async () => {
    mockState.runtimeModels.set("claude", [
      {
        provider: "claude",
        id: "shared-model",
        label: "Runtime Label",
        description: "Runtime description",
        metadata: {
          source: "runtime",
        },
      },
      {
        provider: "claude",
        id: "runtime-only",
        label: "Runtime Only",
      },
    ]);

    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        claude: {
          additionalModels: [
            {
              id: "shared-model",
              label: "Profile Label",
            },
          ],
        },
      },
    });

    const { models } = await registry.claude.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/registry-models",
      force: false,
    });

    expect(models).toEqual([
      {
        provider: "claude",
        id: "shared-model",
        label: "Profile Label",
        description: "Runtime description",
        ...CLAUDE_CUSTOM_THINKING_FIELDS,
        metadata: {
          source: "runtime",
        },
      },
      {
        provider: "claude",
        id: "runtime-only",
        label: "Runtime Only",
      },
    ]);
  });

  test("additional model default overrides runtime default", async () => {
    mockState.runtimeModels.set("claude", [
      {
        provider: "claude",
        id: "runtime-default",
        label: "Runtime Default",
        isDefault: true,
      },
      {
        provider: "claude",
        id: "runtime-other",
        label: "Runtime Other",
      },
    ]);

    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        claude: {
          additionalModels: [
            {
              id: "profile-default",
              label: "Profile Default",
              isDefault: true,
            },
          ],
        },
      },
    });

    const { models } = await registry.claude.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/registry-models",
      force: false,
    });

    expect(models).toEqual([
      {
        provider: "claude",
        id: "runtime-default",
        label: "Runtime Default",
        isDefault: false,
      },
      {
        provider: "claude",
        id: "runtime-other",
        label: "Runtime Other",
        isDefault: false,
      },
      {
        provider: "claude",
        id: "profile-default",
        label: "Profile Default",
        isDefault: true,
        ...CLAUDE_CUSTOM_THINKING_FIELDS,
      },
    ]);
  });

  test("no profile models — runtime models returned as-is", async () => {
    mockState.runtimeModels.set("claude", [
      {
        provider: "claude",
        id: "runtime-default",
        label: "Runtime Default",
        isDefault: true,
      },
    ]);

    const registry = buildProviderRegistry(logger);
    const { models } = await registry.claude.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/registry-models",
      force: false,
    });

    expect(models).toEqual([
      {
        provider: "claude",
        id: "runtime-default",
        label: "Runtime Default",
        isDefault: true,
      },
    ]);
  });

  test("Claude configured models can override or disable inferred thinking options", async () => {
    // Known models take their thinking options from what Claude Code advertises.
    indexDiscoveredClaudeModels([
      {
        value: "claude-sonnet-5",
        displayName: "Sonnet 5",
        description: "Everyday tasks",
        supportsEffort: true,
        supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
        supportsThinkingOff: true,
      },
    ]);
    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        claude: {
          models: [
            { id: "custom-defaults", label: "Defaults" },
            { id: "claude-sonnet-5", label: "Known" },
            { id: "claude-opus-5", label: "Disabled", thinkingOptions: [] },
            {
              id: "custom-explicit",
              label: "Explicit",
              thinkingOptions: [{ id: "bespoke", label: "Bespoke", isDefault: true }],
            },
          ],
        },
      },
    });

    const { models } = await registry.claude.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/registry-models",
      force: false,
    });

    expect(models.find((model) => model.id === "custom-defaults")).toMatchObject(
      CLAUDE_CUSTOM_THINKING_FIELDS,
    );
    expect(
      models
        .find((model) => model.id === "claude-sonnet-5")
        ?.thinkingOptions?.map((option) => option.id),
    ).toEqual(["off", "low", "medium", "high", "xhigh", "max", "ultracode"]);
    expect(models.find((model) => model.id === "claude-opus-5")?.thinkingOptions).toEqual([]);
    expect(models.find((model) => model.id === "custom-explicit")).toMatchObject({
      thinkingOptions: [{ id: "bespoke", label: "Bespoke", isDefault: true }],
      defaultThinkingOptionId: "bespoke",
    });
  });

  test("built-in createClient().fetchCatalog() honors profile model replacement (issue #579)", async () => {
    mockState.runtimeModels.set("codex", [
      {
        provider: "codex",
        id: "runtime-default",
        label: "Runtime Default",
        isDefault: true,
      },
    ]);

    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        codex: {
          models: [
            {
              id: "profile-fast",
              label: "Profile Fast",
              isDefault: true,
            },
          ],
        },
      },
    });

    const client = registry.codex.createClient(logger);
    const catalog = await client.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/registry-models",
      force: false,
    });

    expect(catalog.models.map((model) => model.id)).toEqual(["profile-fast"]);
    expect(catalog.models.find((model) => model.isDefault)?.id).toBe("profile-fast");
  });

  test("built-in createClient().fetchCatalog() honors additionalModels default (issue #579)", async () => {
    mockState.runtimeModels.set("claude", [
      {
        provider: "claude",
        id: "runtime-default",
        label: "Runtime Default",
        isDefault: true,
      },
    ]);

    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        claude: {
          additionalModels: [
            {
              id: "profile-default",
              label: "Profile Default",
              isDefault: true,
            },
          ],
        },
      },
    });

    const client = registry.claude.createClient(logger);
    const catalog = await client.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/registry-models",
      force: false,
    });

    const defaultModel = catalog.models.find((model) => model.isDefault) ?? catalog.models[0];
    expect(defaultModel?.id).toBe("profile-default");
  });

  test("explicit additional models override hidden compatibility entries", async () => {
    mockState.runtimeModels.set("claude", [
      {
        provider: "claude",
        id: "claude-fable-5[1m]",
        label: "Fable 5",
        isSelectable: false,
      },
    ]);
    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        claude: {
          additionalModels: [{ id: "claude-fable-5[1m]", label: "Gateway Fable 5" }],
        },
      },
    });

    const { models } = await registry.claude.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/registry-models",
      force: false,
    });

    expect(models).toEqual([
      expect.objectContaining({
        id: "claude-fable-5[1m]",
        label: "Gateway Fable 5",
        isSelectable: true,
        defaultThinkingOptionId: "high",
      }),
    ]);
  });

  test("built-in Claude models override replaces hardcoded first-party models (issue #1299)", async () => {
    mockState.runtimeModels.set("claude", [
      { provider: "claude", id: "claude-opus-4-8", label: "Opus 4.8", isDefault: true },
      { provider: "claude", id: "claude-opus-4-7", label: "Opus 4.7" },
      { provider: "claude", id: "claude-sonnet-4-6", label: "Sonnet 4.6" },
      { provider: "claude", id: "claude-haiku-4-5", label: "Haiku 4.5" },
    ]);

    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        claude: {
          models: [
            { id: "MiniMax-M2.7", label: "MiniMax-M2.7" },
            { id: "MiniMax-M3", label: "MiniMax-M3", isDefault: true },
          ],
        },
      },
    });

    const { models } = await registry.claude.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/registry-models",
      force: false,
    });

    expect(models.map((model) => model.id)).toEqual(["MiniMax-M2.7", "MiniMax-M3"]);
    expect(models.find((model) => model.isDefault)?.id).toBe("MiniMax-M3");
  });
});

describe("fetchCatalog", () => {
  test("returns merged models and modes from fetchCatalog", async () => {
    mockState.runtimeModels.set("codex", [
      { provider: "codex", id: "codex-runtime", label: "Codex Runtime" },
    ]);

    const registry = buildProviderRegistry(logger);
    const catalog = await registry.codex.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/catalog",
      force: false,
    });

    expect(catalog.models.map((model) => model.id)).toEqual(["codex-runtime"]);
    expect(catalog.modes).toEqual([]);
  });

  test("replacement models skip runtime model discovery but preserve additionalModels", async () => {
    mockState.runtimeModels.set("codex", [
      { provider: "codex", id: "codex-runtime", label: "Codex Runtime" },
    ]);

    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        codex: {
          models: [{ id: "profile-model", label: "Profile Model" }],
          additionalModels: [{ id: "extra-model", label: "Extra Model" }],
        },
      },
    });

    const catalog = await registry.codex.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/catalog",
      force: false,
    });

    expect(catalog.models.map((model) => model.id)).toEqual(["profile-model", "extra-model"]);
  });

  test("replacement models still resolve the provider's capability-aware default mode", async () => {
    const resolveDefaultModeId = vi.fn(async () => "default");
    const injectedClient = {
      provider: "codex",
      capabilities: {},
      resolveDefaultModeId,
      isAvailable: vi.fn(async () => true),
    } satisfies Partial<AgentClient> as AgentClient;
    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        codex: { models: [{ id: "profile-model", label: "Profile Model" }] },
      },
    });

    const catalog = await registry.codex.fetchCatalog(
      { scope: "workspace", cwd: "/tmp/catalog", force: false },
      injectedClient,
    );

    expect(catalog.defaultModeId).toBe("default");
    expect(resolveDefaultModeId).toHaveBeenCalledWith({
      config: { provider: "codex", cwd: "/tmp/catalog" },
    });
  });

  test("additionalModels can override replacement model fields", async () => {
    const registry = buildProviderRegistry(logger, {
      providerOverrides: {
        codex: {
          models: [{ id: "shared-model", label: "Profile Label" }],
          additionalModels: [{ id: "shared-model", label: "Additional Label" }],
        },
      },
    });

    const catalog = await registry.codex.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/catalog",
      force: false,
    });

    expect(catalog.models).toEqual([
      {
        provider: "codex",
        id: "shared-model",
        label: "Additional Label",
      },
    ]);
  });

  test("uses injected client instead of base client when provided", async () => {
    const injectedModels: AgentModelDefinition[] = [
      { provider: "codex", id: "injected-model", label: "Injected Model" },
    ];
    const injectedModes: AgentMode[] = [{ id: "agent", label: "Agent" }];
    const injectedClient = {
      provider: "codex",
      capabilities: {},
      fetchCatalog: vi.fn(async () => ({ models: injectedModels, modes: injectedModes })),
      isAvailable: vi.fn(async () => true),
    } satisfies Partial<AgentClient> as AgentClient;

    const registry = buildProviderRegistry(logger);
    const catalog = await registry.codex.fetchCatalog(
      { cwd: "/tmp/catalog", force: false },
      injectedClient,
    );

    expect(injectedClient.fetchCatalog).toHaveBeenCalledTimes(1);
    expect(catalog.models.map((model) => model.id)).toEqual(["injected-model"]);
    expect(catalog.modes).toEqual(injectedModes);
  });

  test("uses injected client fetchCatalog when available", async () => {
    const injectedClient = {
      provider: "codex",
      capabilities: {},
      fetchCatalog: vi.fn(async () => ({
        models: [{ provider: "codex", id: "catalog-model", label: "Catalog Model" }],
        modes: [{ id: "ask", label: "Ask" }],
      })),
      isAvailable: vi.fn(async () => true),
    } satisfies Partial<AgentClient> as AgentClient;

    const registry = buildProviderRegistry(logger);
    const catalog = await registry.codex.fetchCatalog(
      { cwd: "/tmp/catalog", force: false },
      injectedClient,
    );

    expect(injectedClient.fetchCatalog).toHaveBeenCalledTimes(1);
    expect(catalog.models.map((model) => model.id)).toEqual(["catalog-model"]);
    expect(catalog.modes.map((mode) => mode.id)).toEqual(["ask"]);
  });
});

describe("plugin-derived providers and account hooks", () => {
  test("extending a plugin provider delegates to plugin createClient, merges runtimeSettings, and exposes accounts metadata", async () => {
    let closedConnections = 0;
    const accountSupport: ProviderAccountSupport = {
      loginMode: "oauth-code",
      fields: [{ key: "email", label: "Email", kind: "text", required: true }],
      signInButtonLabel: "Sign in with Google",
      codeInputPrompt: "Paste code",
      startFailureMessage: "Failed to start",
      buildEnv: ({ accountDir }) => ({ HOME: accountDir }),
    };
    const seenEnvs: Array<Record<string, string>> = [];
    const connection: ProviderConnection = {
      version: 1,
      capabilities: [],
      async send(input) {
        if (input.type === "session.open") {
          seenEnvs.push({ ...input.config.env });
        }
      },
      onEvent: () => () => {},
      async close() {
        closedConnections += 1;
      },
    };
    const registration: ProviderRegistration = {
      id: "antigravity",
      label: "Antigravity",
      accounts: accountSupport,
      async connect(request) {
        if (request.launch?.env) {
          seenEnvs.push({ ...request.launch.env });
        }
        return connection;
      },
    };

    const pluginRegistry = new PluginAgentClientRegistry(logger);
    pluginRegistry.replace([registration]);

    const registry = buildProviderRegistry(logger, {
      pluginProviders: pluginRegistry.definitions(),
      runtimeSettings: {
        antigravity: {
          env: { BASE_ONLY: "base", SHARED_KEY: "from-base" },
        },
      },
      providerOverrides: {
        "antigravity-work": {
          extends: "antigravity",
          label: "Antigravity Work",
          description: "Work account",
          env: { HOME: "/tmp/ag-work", SHARED_KEY: "from-derived" },
        },
      },
    });

    const derived = registry["antigravity-work"];
    expect(derived).toBeDefined();
    expect(derived.derivedFromProviderId).toBe("antigravity");
    expect(derived.label).toBe("Antigravity Work");
    expect(derived.description).toBe("Work account");
    expect(derived.configuration?.runtimeSettings?.env).toEqual({
      BASE_ONLY: "base",
      HOME: "/tmp/ag-work",
      SHARED_KEY: "from-derived",
    });
    expect(derived.accounts).toEqual({
      loginMode: "oauth-code",
      fields: [{ key: "email", label: "Email", kind: "text", required: true }],
      signInButtonLabel: "Sign in with Google",
      codeInputPrompt: "Paste code",
      startFailureMessage: "Failed to start",
    });
    expect(Reflect.get(derived.accounts!, "buildEnv")).toBeUndefined();
    expect(derived.accountSupport).toBe(accountSupport);

    const client = derived.createClient(logger);
    expect(client.provider).toBe("antigravity-work");
    // Without openLoginSession defined on accounts, openAccountLoginSession stays undefined.
    expect(client.openAccountLoginSession).toBeUndefined();

    // Verify PluginAgentClientRegistry tracks the derived client for shutdown.
    await expect(client.isAvailable()).resolves.toBe(true);
    await pluginRegistry.shutdown();
    expect(closedConnections).toBe(1);
    expect(seenEnvs).toEqual([]);
  });

  test("PluginAgentClient.openAccountLoginSession() calls prepareDirectory and delegates to registration.accounts.openLoginSession", async () => {
    const calls: string[] = [];
    let receivedPrepare: { accountDir: string; realHome: string } | undefined;
    let receivedOpen: { launch: unknown; accountDir: string } | undefined;

    const registration: ProviderRegistration = {
      id: "antigravity",
      label: "Antigravity",
      accounts: {
        loginMode: "oauth-code",
        buildEnv: ({ accountDir }) => ({ HOME: accountDir }),
        async prepareDirectory(context) {
          calls.push("prepareDirectory");
          receivedPrepare = context;
        },
        async openLoginSession(context) {
          calls.push("openLoginSession");
          receivedOpen = context;
          return {
            scope: context.accountDir,
            async start() {
              calls.push("start");
              return { verificationUrl: "https://example.test/auth", userCode: "CODE-123" };
            },
            async submitCode(code) {
              calls.push(`submitCode:${code}`);
            },
            async cancel() {
              calls.push("cancel");
            },
            async dispose() {
              calls.push("dispose");
            },
          };
        },
      },
      async connect() {
        throw new Error("not opened");
      },
    };

    const pluginRegistry = new PluginAgentClientRegistry(logger);
    pluginRegistry.replace([registration]);

    try {
      const registry = buildProviderRegistry(logger, {
        pluginProviders: pluginRegistry.definitions(),
        providerOverrides: {
          "antigravity-work": {
            extends: "antigravity",
            label: "Antigravity Work",
            env: { HOME: "/tmp/ag-account-home", CUSTOM_TOKEN: "val" },
          },
        },
      });

      const client = registry["antigravity-work"].createClient(logger);
      const session = await client.openAccountLoginSession!();
      expect(calls).toEqual(["prepareDirectory", "openLoginSession"]);
      expect(receivedPrepare).toEqual({
        accountDir: "/tmp/ag-account-home",
        realHome: homedir(),
      });
      expect(receivedOpen).toMatchObject({
        accountDir: "/tmp/ag-account-home",
        launch: {
          command: "antigravity",
          args: [],
          env: expect.objectContaining({
            HOME: "/tmp/ag-account-home",
            CUSTOM_TOKEN: "val",
          }),
        },
      });

      await expect(session.start(() => {})).resolves.toEqual({
        verificationUrl: "https://example.test/auth",
        userCode: "CODE-123",
      });
      await expect(session.readAccountLabel()).resolves.toBeNull();
      await session.submitCode?.("abc");
      await session.cancel();
      await session.dispose();
      expect(calls).toEqual([
        "prepareDirectory",
        "openLoginSession",
        "start",
        "submitCode:abc",
        "cancel",
        "dispose",
      ]);
    } finally {
      await pluginRegistry.shutdown();
    }
  });

  test("allowUnresolvedPluginExtends defers plugin-extending entries before registration while rejecting self and built-in errors", () => {
    const deferred = buildProviderRegistry(logger, {
      allowUnresolvedPluginExtends: true,
      providerOverrides: {
        "antigravity-account-1": {
          extends: "antigravity",
          label: "Example Work Account",
          env: { HOME: "/tmp/ag-2" },
        },
      },
    });
    expect(deferred["antigravity-account-1"]).toBeUndefined();

    expect(() =>
      buildProviderRegistry(logger, {
        providerOverrides: {
          "antigravity-account-1": {
            extends: "antigravity",
            label: "Example Work Account",
          },
        },
      }),
    ).toThrow("Custom provider 'antigravity-account-1' extends unknown provider 'antigravity'");

    expect(() =>
      buildProviderRegistry(logger, {
        allowUnresolvedPluginExtends: true,
        providerOverrides: {
          loop: {
            extends: "loop",
            label: "Loop",
          },
        },
      }),
    ).toThrow("Custom provider 'loop' extends unknown provider 'loop'");
  });
});
