import { describe, expect, test } from "vitest";

import { MutableDaemonConfigPatchSchema, MutableDaemonConfigSchema } from "./messages.js";
import {
  ProviderOverrideSchema,
  ProviderOverridesSchema,
  ProviderPaseoToolsPolicySchema,
} from "./provider-config.js";

describe("provider Paseo-tool policy", () => {
  test("accepts arbitrary tool IDs and leaves an empty policy enabled by default", () => {
    expect(
      ProviderPaseoToolsPolicySchema.parse({
        disabledTools: ["future_tool", "browser_future_tool"],
      }),
    ).toEqual({
      disabledTools: ["future_tool", "browser_future_tool"],
    });
    expect(ProviderPaseoToolsPolicySchema.parse({})).toEqual({});
    expect(ProviderOverrideSchema.parse({}).paseoTools).toBeUndefined();
  });

  test("accepts paseoTools on persisted provider overrides", () => {
    expect(
      ProviderOverrideSchema.parse({
        extends: "claude",
        paseoTools: {
          enabled: false,
          disabledTools: ["create_workspace"],
        },
      }).paseoTools,
    ).toEqual({
      enabled: false,
      disabledTools: ["create_workspace"],
    });
  });

  test("accepts paseoTools when reading and patching mutable daemon providers", () => {
    expect(
      MutableDaemonConfigSchema.parse({
        mcp: { injectIntoAgents: true },
        providers: {
          codex: {
            paseoTools: { enabled: false, disabledTools: ["future_tool"] },
          },
        },
      }).providers.codex?.paseoTools,
    ).toEqual({
      enabled: false,
      disabledTools: ["future_tool"],
    });

    expect(
      MutableDaemonConfigPatchSchema.parse({
        providers: {
          codex: {
            paseoTools: { disabledTools: ["browser_future_tool"] },
          },
        },
      }).providers?.codex?.paseoTools,
    ).toEqual({ disabledTools: ["browser_future_tool"] });
  });
});

describe("provider memory pool", () => {
  test("is an optional short name, and a config without one reads back unchanged", () => {
    for (const memoryPool of ["team", "Team_2-b", "x".repeat(64)]) {
      expect(ProviderOverrideSchema.parse({ extends: "claude", memoryPool }).memoryPool).toBe(
        memoryPool,
      );
    }
    for (const memoryPool of ["", ".", "..", "../team", "a/b", "a b", "é", "x".repeat(65)]) {
      expect(ProviderOverrideSchema.safeParse({ memoryPool }).success, memoryPool).toBe(false);
    }
    const providers = {
      claude: { enabled: false },
      "claude-work": { extends: "claude", label: "Work", env: { CLAUDE_CONFIG_DIR: "/work" } },
    };
    expect(ProviderOverridesSchema.parse(providers)).toStrictEqual(providers);
  });

  // The client's provider config schema has no memoryPool and passes unknown fields through, so
  // an app older or newer than the field keeps it when it reads config and patches a provider.
  test("an app that does not know the field keeps it", () => {
    const read = MutableDaemonConfigSchema.parse({
      mcp: { injectIntoAgents: true },
      providers: { "claude-work": { extends: "claude", memoryPool: "team" } },
    });
    expect(read.providers["claude-work"]).toEqual({ extends: "claude", memoryPool: "team" });
    const patch = MutableDaemonConfigPatchSchema.parse({
      providers: { "claude-work": { ...read.providers["claude-work"], enabled: false } },
    });
    expect(patch.providers?.["claude-work"]).toEqual({
      extends: "claude",
      memoryPool: "team",
      enabled: false,
    });
  });
});
