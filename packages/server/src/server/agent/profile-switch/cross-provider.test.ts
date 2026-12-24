import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentProfile, MutableDaemonConfig } from "@getpaseo/protocol/messages";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { AgentManager } from "../agent-manager.js";
import { AgentStorage } from "../agent-storage.js";
import type {
  AgentClient,
  AgentFeature,
  AgentModelDefinition,
  AgentMode,
  AgentPromptInput,
  AgentSession,
  AgentSessionConfig,
  AgentStreamEvent,
  ProviderCatalog,
} from "../agent-sdk-types.js";
import { switchAgentProfileCommand, type ProfileSwitchDependencies } from "./command.js";
import {
  CrossProviderRescueError,
  evaluateCrossProviderRescueEligibility,
  resolveCrossProviderFeatures,
  resolveCrossProviderMode,
  resolveStoredProviderFamily,
} from "./cross-provider.js";

function makeFakeClient(options: {
  provider: string;
  available?: boolean;
  models: AgentModelDefinition[];
  modes: AgentMode[];
  features?: AgentFeature[];
}) {
  const created: AgentSessionConfig[] = [];
  const prompts: AgentPromptInput[] = [];
  const listeners = new Set<(event: AgentStreamEvent) => void>();
  let available = options.available ?? true;
  const catalog: ProviderCatalog = {
    provider: options.provider,
    models: options.models,
    modes: options.modes,
    commands: [],
    fetchedAt: new Date().toISOString(),
  };

  function makeSession(config: AgentSessionConfig): AgentSession {
    return {
      provider: options.provider,
      cwd: config.cwd,
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: false,
        supportsDynamicModes: true,
        supportsMcpServers: false,
        supportsReasoningStream: false,
        supportsToolInvocations: false,
      },
      async run() {
        return { sessionId: `s-${options.provider}`, finalText: "", timeline: [] };
      },
      stream() {
        return {
          [Symbol.asyncIterator]: () => ({
            next: async () => ({ done: true as const, value: undefined }),
          }),
        };
      },
      async startTurn(prompt) {
        prompts.push(prompt);
        return { turnId: `turn-${prompts.length}` };
      },
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      streamHistory() {
        return {
          [Symbol.asyncIterator]: () => ({
            next: async () => ({ done: true as const, value: undefined }),
          }),
        };
      },
      async getRuntimeInfo() {
        return {
          provider: options.provider,
          sessionId: `s-${options.provider}`,
          model: config.model ?? options.models[0]?.id,
          modeId: config.modeId,
          thinkingOptionId: config.thinkingOptionId,
        };
      },
      async getAvailableModes() {
        return options.modes;
      },
      async getCurrentMode() {
        return config.modeId ?? null;
      },
      async setMode() {},
      getPendingPermissions() {
        return [];
      },
      async respondToPermission() {},
      async interrupt() {},
      async close() {},
      describePersistence() {
        return null;
      },
    };
  }

  const client: AgentClient = {
    provider: options.provider,
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: false,
      supportsDynamicModes: true,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: false,
    },
    async isAvailable() {
      return available;
    },
    async createSession(config) {
      created.push(structuredClone(config));
      return makeSession(config);
    },
    async resumeSession(_handle, config) {
      created.push(structuredClone(config));
      return makeSession(config);
    },
    async listModels() {
      return options.models;
    },
    async fetchCatalog() {
      return catalog;
    },
    async listFeatures() {
      return options.features ?? [];
    },
  };

  return {
    client,
    created,
    prompts,
    completeTurn(turnId: string) {
      for (const listener of listeners) {
        listener({ type: "turn_completed", provider: options.provider, turnId });
      }
    },
    setAvailable(next: boolean) {
      available = next;
    },
  };
}

function makeDeps(input: {
  manager: AgentManager;
  storage: AgentStorage;
  clients: Record<string, AgentClient>;
  profiles?: AgentProfile[];
  sharedConfig?: MutableDaemonConfig;
}): ProfileSwitchDependencies {
  return {
    agentManager: input.manager,
    agentStorage: input.storage,
    logger: createTestLogger(),
    getAgentProfiles: () => input.profiles ?? [],
    ...(input.sharedConfig ? { getSharedProviderConfig: () => input.sharedConfig! } : {}),
    providerSnapshotManager: {
      async resolveCreateConfig(request) {
        return {
          modeId: request.requestedMode,
          featureValues: request.featureValues,
        };
      },
      readSessionHistory() {
        return {
          [Symbol.asyncIterator]: () => ({
            next: async () => ({ done: true as const, value: undefined }),
          }),
        };
      },
      async listModels(request) {
        const client = input.clients[request.provider];
        return client ? client.listModels() : [];
      },
    },
  };
}

describe("cross-provider rescue pure rules", () => {
  it("admits only quota-held or unavailable sources and blocks healthy threads", () => {
    expect(
      evaluateCrossProviderRescueEligibility({
        sourceConfig: undefined,
        sourceProviderUnavailable: false,
      }),
    ).toEqual({ eligible: false });

    expect(
      evaluateCrossProviderRescueEligibility({
        sourceConfig: {
          usageLimitHold: {
            stoppedAt: "2026-12-15T00:00:00.000Z",
            attempts: 1,
            releasedAt: "2026-12-15T01:00:00.000Z",
          },
        },
        sourceProviderUnavailable: false,
      }),
    ).toEqual({ eligible: false });

    expect(
      evaluateCrossProviderRescueEligibility({
        sourceConfig: {
          usageLimitHold: { stoppedAt: "2026-12-15T00:00:00.000Z", attempts: 0 },
        },
        sourceProviderUnavailable: false,
      }),
    ).toEqual({ eligible: true, reason: "usage-limit-hold" });

    expect(
      evaluateCrossProviderRescueEligibility({
        sourceConfig: { quotaPausedAt: "2026-12-15T00:00:00.000Z" },
        sourceProviderUnavailable: false,
      }),
    ).toEqual({ eligible: true, reason: "usage-limit-hold" });

    expect(
      evaluateCrossProviderRescueEligibility({
        sourceConfig: undefined,
        sourceProviderUnavailable: true,
      }),
    ).toEqual({ eligible: true, reason: "provider-unavailable" });
  });

  it("maps unattended <-> unattended cleanly and refuses attended, read-only, unresolved, or unmapped modes", () => {
    expect(
      resolveCrossProviderMode({
        sourceFamily: "claude",
        sourceModeId: "bypassPermissions",
        targetFamily: "codex",
        targetCatalogModes: [{ id: "auto" }, { id: "full-access" }],
      }),
    ).toEqual({ modeId: "full-access", isUnattended: true });

    expect(
      resolveCrossProviderMode({
        sourceFamily: "codex",
        sourceModeId: "full-access",
        targetFamily: "antigravity",
        targetCatalogModes: [{ id: "default" }, { id: "full-access" }],
      }),
    ).toEqual({ modeId: "full-access", isUnattended: true });

    expect(
      resolveCrossProviderMode({
        sourceFamily: "antigravity",
        sourceModeId: "full-access",
        targetFamily: "claude",
        targetCatalogModes: [{ id: "default" }, { id: "bypassPermissions" }],
      }),
    ).toEqual({ modeId: "bypassPermissions", isUnattended: true });

    // Attended / restricted / unresolved modes must never silently escalate across providers.
    for (const bad of [
      { sourceFamily: "claude", sourceModeId: "acceptEdits", targetFamily: "codex" },
      { sourceFamily: "claude", sourceModeId: "default", targetFamily: "codex" },
      { sourceFamily: "codex", sourceModeId: "auto", targetFamily: "claude" },
      { sourceFamily: "codex", sourceModeId: "read-only", targetFamily: "claude" },
      { sourceFamily: "claude", sourceModeId: "plan", targetFamily: "codex" },
      { sourceFamily: "claude", sourceModeId: "plan", targetFamily: "opencode" },
      { sourceFamily: "claude", sourceModeId: undefined, targetFamily: "codex" },
    ]) {
      expect(() =>
        resolveCrossProviderMode({
          ...bad,
          targetCatalogModes: [
            { id: "full-access" },
            { id: "bypassPermissions" },
            { id: "plan" },
            { id: "read-only" },
          ],
        }),
      ).toThrow(CrossProviderRescueError);
    }
  });

  it("drops neutral/off provider features and refuses unknown or escalating security features", () => {
    const codexFeatures: AgentFeature[] = [
      {
        id: "service_tier",
        label: "Service tier",
        type: "select",
        value: "default",
        options: [
          { id: "default", label: "Default" },
          { id: "priority", label: "Priority" },
        ],
      },
      { id: "plan_mode", label: "Plan mode", type: "toggle", value: false },
      { id: "chrome", label: "Chrome", type: "toggle", value: false },
    ];

    expect(
      resolveCrossProviderFeatures({
        sourceFamily: "claude",
        sourceFeatureValues: { fast_mode: true, chrome: false },
        targetSupportedFeatures: codexFeatures,
        sourceIsUnattended: true,
      }),
    ).toEqual({});

    // Plan mode restricts the thread, so it is refused, not dropped like other neutral features.
    expect(() =>
      resolveCrossProviderFeatures({
        sourceFamily: "codex",
        sourceFeatureValues: { plan_mode: true },
        targetSupportedFeatures: [],
        sourceIsUnattended: true,
      }),
    ).toThrow(CrossProviderRescueError);

    expect(() =>
      resolveCrossProviderFeatures({
        sourceFamily: "claude",
        sourceFeatureValues: { fast_mode: true, chrome: false },
        targetProfileFeatureValues: { chrome: true },
        targetSupportedFeatures: codexFeatures,
        sourceIsUnattended: true,
      }),
    ).toThrow(/owner-only feature 'chrome'/);

    expect(() =>
      resolveCrossProviderFeatures({
        sourceFamily: "claude",
        sourceFeatureValues: { unknown_vendor_toggle: true },
        targetSupportedFeatures: codexFeatures,
        sourceIsUnattended: true,
      }),
    ).toThrow(/unknown/);

    // Guarded default-on security features and unknown non-empty default features.
    expect(
      resolveCrossProviderFeatures({
        sourceFamily: "claude",
        sourceFeatureValues: {},
        targetSupportedFeatures: [
          { id: "chrome", label: "Chrome", type: "toggle", value: true },
          { id: "auto_accept", label: "Auto accept", type: "toggle", value: true },
        ],
        sourceIsUnattended: false,
      }),
    ).toEqual({ chrome: false, auto_accept: false });

    expect(() =>
      resolveCrossProviderFeatures({
        sourceFamily: "claude",
        sourceFeatureValues: {},
        targetSupportedFeatures: [
          {
            id: "unknown_sandbox_tier",
            label: "Sandbox",
            type: "select",
            value: "elevated",
            options: [{ id: "elevated", label: "Elevated" }],
          },
        ],
        sourceIsUnattended: true,
      }),
    ).toThrow(/unknown feature 'unknown_sandbox_tier'/);
  });

  it("resolves disabled account families from shared config and profileLaunch.providerType without a live client", () => {
    expect(
      resolveStoredProviderFamily({
        provider: "claude-retired",
        resolveRegisteredFamily: () => null,
        sharedProviders: {
          "claude-retired": { extends: "claude", enabled: false, removed: true },
        },
      }),
    ).toBe("claude");

    expect(
      resolveStoredProviderFamily({
        provider: "claude-work-deleted",
        resolveRegisteredFamily: () => null,
        sharedProviders: {},
        profileProviderType: "claude",
        profileProvider: "claude-work-deleted",
      }),
    ).toBe("claude");

    expect(
      resolveStoredProviderFamily({
        provider: "custom-unknown",
        resolveRegisteredFamily: () => null,
        sharedProviders: {},
      }),
    ).toBeNull();
  });
});

describe("cross-provider rescue via switchAgentProfileCommand", () => {
  function createHarness(
    options: {
      claudeAvailable?: boolean;
      includeClaudeClient?: boolean;
      sharedConfig?: MutableDaemonConfig;
      profiles?: AgentProfile[];
    } = {},
  ) {
    const dir = mkdtempSync(join(tmpdir(), "cross-provider-rescue-"));
    const logger = createTestLogger();
    const storage = new AgentStorage(join(dir, "agents"), logger);
    const claude = makeFakeClient({
      provider: "claude",
      available: options.claudeAvailable ?? true,
      models: [
        {
          id: "claude-opus-4-6",
          label: "Claude Opus",
          isDefault: true,
          thinkingOptions: [{ id: "high", label: "High" }],
        },
      ],
      modes: [
        { id: "default", label: "Default" },
        { id: "acceptEdits", label: "Accept edits" },
        { id: "plan", label: "Plan" },
        { id: "bypassPermissions", label: "Bypass" },
      ],
      features: [
        { id: "fast_mode", label: "Fast mode", type: "toggle", value: true },
        { id: "chrome", label: "Chrome", type: "toggle", value: false },
      ],
    });
    const codex = makeFakeClient({
      provider: "codex",
      models: [
        {
          id: "gpt-6.2-sol",
          label: "GPT-6.2 Sol",
          isDefault: true,
          thinkingOptions: [{ id: "high", label: "High" }],
        },
      ],
      modes: [
        { id: "read-only", label: "Read only" },
        { id: "auto", label: "Auto" },
        { id: "full-access", label: "Full access" },
      ],
      features: [
        {
          id: "service_tier",
          label: "Service tier",
          type: "select",
          value: "default",
          options: [{ id: "default", label: "Default" }],
        },
        { id: "plan_mode", label: "Plan mode", type: "toggle", value: false },
        { id: "chrome", label: "Chrome", type: "toggle", value: false },
      ],
    });
    const antigravity = makeFakeClient({
      provider: "antigravity",
      models: [
        {
          id: "gemini-4-neon",
          label: "Gemini 4 Neon",
          isDefault: true,
          thinkingOptions: [
            { id: "high", label: "High" },
            { id: "xhigh", label: "XHigh" },
          ],
        },
      ],
      modes: [
        { id: "default", label: "Default" },
        { id: "full-access", label: "Full access" },
      ],
      features: [],
    });

    const clients: Record<string, AgentClient> = {
      ...(options.includeClaudeClient === false ? {} : { claude: claude.client }),
      codex: codex.client,
      antigravity: antigravity.client,
    };
    const providerDefinitions = {
      ...(options.includeClaudeClient === false ? {} : { claude: { enabled: true } }),
      codex: { enabled: true },
      antigravity: { enabled: true },
    };
    const manager = new AgentManager({
      clients,
      providerDefinitions,
      registry: storage,
      ...(options.sharedConfig ? { getSharedProviderConfig: () => options.sharedConfig! } : {}),
      logger,
    });
    const deps = makeDeps({
      manager,
      storage,
      clients,
      profiles: options.profiles,
      sharedConfig: options.sharedConfig,
    });

    return {
      dir,
      storage,
      manager,
      deps,
      claude,
      codex,
      antigravity,
      cleanup: () => rmSync(dir, { recursive: true, force: true }),
    };
  }

  it("blocks coordinator cross-provider switches on healthy threads while keeping manual UI switches allowed", async () => {
    const harness = createHarness();
    await harness.storage.initialize();
    try {
      const agent = await harness.manager.createAgent(
        {
          provider: "claude",
          cwd: harness.dir,
          model: "claude-opus-4-6",
          modeId: "bypassPermissions",
          featureValues: { fast_mode: true, chrome: false },
        },
        undefined,
        { workspaceId: undefined },
      );

      // Coordinator request (explanation present) on healthy thread is refused.
      const refused = await switchAgentProfileCommand(
        harness.deps,
        {
          agentId: agent.id,
          provider: "codex",
          model: "gpt-6.2-sol",
          explanation: "Try moving a healthy thread across vendors",
        },
        { includeResult: true, actor: { kind: "agent", id: "coordinator" } },
      );
      expect(refused).toMatchObject({
        outcome: "refused",
        refusalCode: "incompatible-target",
      });
      expect(harness.codex.created).toHaveLength(0);

      // Manual UI switch (explanation absent) stays allowed.
      const manual = await switchAgentProfileCommand(
        harness.deps,
        {
          agentId: agent.id,
          provider: "codex",
          model: "gpt-6.2-sol",
        },
        { includeResult: true },
      );
      expect(manual).toMatchObject({ outcome: "switched", provider: "codex" });
      await harness.manager.closeAgent(agent.id);
    } finally {
      harness.cleanup();
    }
  });

  it("rescues quota-held unattended threads across providers with recorded-context handoff and journal audit", async () => {
    const harness = createHarness();
    await harness.storage.initialize();
    try {
      const agent = await harness.manager.createAgent(
        {
          provider: "claude",
          cwd: harness.dir,
          model: "claude-opus-4-6",
          modeId: "bypassPermissions",
          thinkingOptionId: "high",
          featureValues: { fast_mode: true, chrome: false },
        },
        undefined,
        { workspaceId: undefined },
      );
      await harness.manager.appendTimelineItem(agent.id, {
        type: "user_message",
        text: "Finish the migration script.",
      });
      await harness.manager.updateUsageLimitHold(agent.id, () => ({
        stoppedAt: "2026-12-15T08:00:00.000Z",
        resetsAt: "2026-12-15T12:00:00.000Z",
        attempts: 1,
      }));

      // Missing explicit model/profileId must be refused even when quota-held.
      const missingModel = await switchAgentProfileCommand(
        harness.deps,
        {
          agentId: agent.id,
          provider: "codex",
          explanation: "Rescue without naming a model or profile",
        },
        { includeResult: true, actor: { kind: "agent", id: "coordinator" } },
      );
      expect(missingModel).toMatchObject({
        outcome: "refused",
        refusalCode: "incompatible-target",
      });

      const rescued = await switchAgentProfileCommand(
        harness.deps,
        {
          agentId: agent.id,
          provider: "codex",
          model: "gpt-6.2-sol",
          reason: "quota",
          explanation: "Rescuing from Claude usage limit",
        },
        { includeResult: true, actor: { kind: "agent", id: "coordinator" } },
      );
      expect(rescued).toMatchObject({
        outcome: "switched",
        provider: "codex",
        model: "gpt-6.2-sol",
        modeId: "full-access",
      });
      expect(harness.codex.created).toHaveLength(1);
      expect(harness.codex.created[0]).toMatchObject({
        provider: "codex",
        model: "gpt-6.2-sol",
        modeId: "full-access",
        featureValues: {},
      });
      expect(harness.codex.created[0]?.systemPrompt).toContain("This thread moved from claude");
      expect(harness.codex.created[0]?.systemPrompt).not.toContain("Finish the migration script.");
      const switched = harness.manager.getAgent(agent.id);
      const pendingContext = switched?.profileSwitches?.at(-1)?.pendingContext;
      expect(pendingContext).toContain("Finish the migration script.");
      expect(switched?.config.usageLimitHold).toBeUndefined();

      const prompt = "Continue the work.";
      const stream = harness.manager.streamAgent(agent.id, prompt);
      try {
        expect(await stream.next()).toMatchObject({ value: { type: "turn_started" } });
        expect(harness.codex.prompts).toEqual([`${pendingContext}\n\n${prompt}`]);
        harness.codex.completeTurn("turn-1");
        for await (const _event of stream) {
          // Drain provider completion before closing the test session.
        }
      } finally {
        await stream.return(undefined);
      }

      const journal = await harness.manager.readJournal(agent.id);
      expect(journal.some((entry) => entry.text.includes("Rescuing from Claude usage limit"))).toBe(
        true,
      );
      await harness.manager.closeAgent(agent.id);
    } finally {
      harness.cleanup();
    }
  });

  it("rescues a closed thread on a disabled/removed account from its stored record without a live source client", async () => {
    const sharedConfig: MutableDaemonConfig = {
      providers: {
        "claude-retired": {
          extends: "claude",
          label: "Retired Claude",
          enabled: false,
          removed: true,
        },
      },
    };
    const harness = createHarness({
      includeClaudeClient: false,
      sharedConfig,
    });
    await harness.storage.initialize();
    try {
      const id = randomUUID();
      const now = new Date().toISOString();
      await harness.storage.upsert({
        id,
        provider: "claude-retired",
        cwd: harness.dir,
        workspaceId: undefined,
        title: "Disabled account rescue",
        labels: {},
        createdAt: now,
        updatedAt: now,
        lastStatus: "closed",
        lastModeId: "bypassPermissions",
        features: [
          { id: "fast_mode", label: "Fast mode", type: "toggle", value: true },
          { id: "chrome", label: "Chrome", type: "toggle", value: false },
        ],
        config: {
          provider: "claude-retired",
          cwd: harness.dir,
          model: "claude-opus-4-6",
          modeId: "bypassPermissions",
        },
        persistence: null,
      });

      const rescued = await switchAgentProfileCommand(
        harness.deps,
        {
          agentId: id,
          provider: "antigravity",
          model: "gemini-4-neon",
          explanation: "Rescuing thread from retired Claude account",
        },
        { includeResult: true, actor: { kind: "agent", id: "coordinator" } },
      );
      expect(rescued).toMatchObject({
        outcome: "switched",
        provider: "antigravity",
        model: "gemini-4-neon",
        modeId: "full-access",
      });
      expect(harness.antigravity.created).toHaveLength(1);
      expect(harness.antigravity.created[0]).toMatchObject({
        provider: "antigravity",
        model: "gemini-4-neon",
        modeId: "full-access",
        featureValues: {},
      });
      const journal = await harness.manager.readJournal(id);
      expect(
        journal.some((entry) => entry.text.includes("Rescuing thread from retired Claude account")),
      ).toBe(true);
      await harness.manager.closeAgent(id);
    } finally {
      harness.cleanup();
    }
  });

  it("enforces fail-closed target default feature guards in validateProfileSwitchSettings", async () => {
    const harness = createHarness();
    await harness.storage.initialize();
    try {
      const targetWithDefaultChrome = makeFakeClient({
        provider: "codex",
        models: [
          {
            id: "gpt-6.2-sol",
            label: "GPT-6.2 Sol",
            isDefault: true,
            thinkingOptions: [{ id: "high", label: "High" }],
          },
        ],
        modes: [{ id: "full-access", label: "Full access" }],
        features: [{ id: "chrome", label: "Chrome", type: "toggle", value: true }],
      });
      const rescueContext = {
        sourceConfig: {
          usageLimitHold: { stoppedAt: "2026-12-15T08:00:00.000Z", attempts: 1 },
        },
        explicitTargetSelected: true,
      };

      // Omitting chrome: false when target defaults chrome to true must fail closed.
      await expect(
        harness.manager.validateProfileSwitchSettings(
          "claude",
          { modeId: "bypassPermissions", featureValues: {} },
          {
            provider: "codex",
            cwd: harness.dir,
            model: "gpt-6.2-sol",
            modeId: "full-access",
            featureValues: {},
          },
          targetWithDefaultChrome.client,
          rescueContext,
        ),
      ).rejects.toThrow(/fail-closed cross-provider guards/);

      // Supplying the explicit chrome: false guard passes validation.
      await expect(
        harness.manager.validateProfileSwitchSettings(
          "claude",
          { modeId: "bypassPermissions", featureValues: {} },
          {
            provider: "codex",
            cwd: harness.dir,
            model: "gpt-6.2-sol",
            modeId: "full-access",
            featureValues: { chrome: false },
          },
          targetWithDefaultChrome.client,
          rescueContext,
        ),
      ).resolves.toBe(false);
    } finally {
      harness.cleanup();
    }
  });

  it("re-checks AgentStorage before committing a closed/stored rescue invoked without validateScope", async () => {
    const sharedConfig: MutableDaemonConfig = {
      providers: {
        "claude-retired": {
          extends: "claude",
          label: "Retired Claude",
          enabled: false,
          removed: true,
        },
      },
    };
    const harness = createHarness({
      includeClaudeClient: false,
      sharedConfig,
    });
    await harness.storage.initialize();
    try {
      const id = randomUUID();
      const now = new Date().toISOString();
      const initialRecord = {
        id,
        provider: "claude-retired",
        cwd: harness.dir,
        workspaceId: undefined,
        title: "Original title",
        labels: {},
        createdAt: now,
        updatedAt: now,
        lastStatus: "closed" as const,
        lastModeId: "bypassPermissions",
        config: {
          provider: "claude-retired",
          cwd: harness.dir,
          model: "claude-opus-4-6",
          modeId: "bypassPermissions",
        },
        persistence: null,
      };
      await harness.storage.upsert(initialRecord);

      let listFeaturesCalls = 0;
      const originalListFeatures = harness.antigravity.client.listFeatures?.bind(
        harness.antigravity.client,
      );
      harness.antigravity.client.listFeatures = async (config) => {
        listFeaturesCalls += 1;
        // Call 1 runs during resolveProfileSwitchConfig; call 2 runs inside prepareProfileSwitch
        // after the initial resolveProfileSwitchSource lock check, exercising recheckProfileSwitchSource.
        if (listFeaturesCalls === 2) {
          await harness.storage.upsert({
            ...initialRecord,
            title: "Modified concurrently after initial lock check",
          });
        }
        return (await originalListFeatures?.(config)) ?? [];
      };

      const result = await switchAgentProfileCommand(
        harness.deps,
        {
          agentId: id,
          provider: "antigravity",
          model: "gemini-4-neon",
          explanation: "Rescue racing with concurrent storage change",
        },
        { includeResult: true, actor: { kind: "agent", id: "coordinator" } },
      );
      expect(listFeaturesCalls).toBe(2);
      expect(result).toMatchObject({
        outcome: "refused",
        refusalCode: "source-changed",
      });
      expect(harness.antigravity.created).toHaveLength(0);
    } finally {
      harness.cleanup();
    }
  });
});
