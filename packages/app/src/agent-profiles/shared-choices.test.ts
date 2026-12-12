import { expect, test, vi } from "vitest";
import { applyWorkspaceChanges } from "./workspace-model-upgrades";
import {
  effectiveReasoning,
  profileCatalogState,
  profileLaunchSummary,
  profileModelDiffers,
  sharedChoiceState,
} from "./shared-choices";

test("keeps shared reasoning visible but unavailable on a limited account", () => {
  const full = {
    status: "ready" as const,
    models: [
      {
        provider: "one",
        id: "model",
        label: "Model",
        thinkingOptions: [
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
        ],
      },
    ],
  };
  const limited = {
    status: "ready" as const,
    models: [
      {
        provider: "two",
        id: "model",
        label: "Model",
        thinkingOptions: [{ id: "medium", label: "Medium" }],
      },
    ],
  };
  const selection = sharedChoiceState({
    profile: { id: "workflow", name: "Everyday", provider: "two", model: "model" },
    choices: { model: "model", thinkingOptionId: "high" },
    entry: limited,
    family: [full, limited],
  });
  expect(selection.choices).toEqual({ model: "model", thinkingOptionId: "high" });
  expect(selection.unavailable).toBe(true);
  expect(selection.thinkingOptions).toContainEqual({
    id: "high",
    value: "high",
    label: "High",
    available: false,
  });
  const supported = sharedChoiceState({
    profile: { id: "workflow", name: "Everyday", provider: "one", model: "model" },
    choices: selection.choices,
    entry: full,
    family: [full, limited],
  });
  expect(supported.unavailable).toBe(false);
  expect(supported.choices).toEqual(selection.choices);
});

test("missing or failed discovery is not an incompatible profile", () => {
  const profile = {
    id: "saved",
    name: "Saved",
    provider: "one",
    model: "model",
    thinkingOptionId: "high",
  };
  for (const entry of [
    undefined,
    { status: "loading" as const },
    { status: "error" as const },
    { status: "ready" as const },
  ]) {
    const selection = sharedChoiceState({ profile, choices: {}, entry });
    expect(selection.unavailable).toBe(false);
    expect(selection.modelError).toBe(null);
    expect(selection.thinkingError).toBe(null);
  }
});

test("uses the account default model to check a profile with only reasoning saved", () => {
  const selection = sharedChoiceState({
    profile: { id: "default", name: "Default model", provider: "one", thinkingOptionId: "high" },
    choices: {},
    entry: {
      status: "ready",
      models: [
        {
          id: "default-model",
          provider: "one",
          label: "Default",
          isDefault: true,
          thinkingOptions: [{ id: "high", label: "High" }],
        },
      ],
    },
  });
  expect(selection.choices).toEqual({ model: "", thinkingOptionId: "high" });
  expect(selection.unavailable).toBe(false);
});

test("distinguishes discovery states from a completed empty catalog", () => {
  expect(profileCatalogState(undefined)).toBe("loading");
  expect(profileCatalogState({ status: "loading", models: [] })).toBe("loading");
  expect(profileCatalogState({ status: "error", models: [] })).toBe("error");
  expect(profileCatalogState({ status: "ready" })).toBe("error");
  expect(profileCatalogState({ status: "ready", models: [] })).toBe("ready");
  expect(
    sharedChoiceState({
      profile: { id: "saved", name: "Saved", provider: "one", model: "missing" },
      choices: {},
      entry: { status: "ready", models: [] },
    }).modelError,
  ).toBe("Model missing is not offered by this account.");
});

test("saved aliases stay literal across account and environment catalogs", () => {
  const host = {
    status: "ready" as const,
    models: [
      {
        provider: "host-account",
        id: "host-opus",
        aliases: ["opus"],
        label: "Host Opus",
        thinkingOptions: [
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
        ],
      },
    ],
  };
  const dev = {
    status: "ready" as const,
    models: [
      {
        provider: "dev-account",
        id: "dev-opus",
        aliases: ["opus", "host-opus"],
        label: "Dev Opus",
        thinkingOptions: [{ id: "medium", label: "Medium" }],
      },
    ],
  };
  const profile = {
    id: "saved",
    name: "Saved",
    provider: "claude",
    model: "opus",
    thinkingOptionId: "medium",
  };
  for (const entry of [host, dev]) {
    const selected = sharedChoiceState({ profile, choices: {}, entry, family: [host, dev] });
    expect(selected.choices).toEqual({ model: "opus", thinkingOptionId: "medium" });
    expect(selected.unavailable).toBe(false);
    expect(selected.modelDisplay.label).toBe(entry.models[0].label);
    expect(selected.thinkingDisplay.label).toBe("Medium");
    expect(selected.thinkingOptions).toContainEqual({
      id: "medium",
      value: "medium",
      label: "Medium",
      available: true,
    });
  }
  const limited = sharedChoiceState({
    profile,
    choices: { thinkingOptionId: "high" },
    entry: dev,
    family: [host, dev],
  });
  expect(limited.modelError).toBeNull();
  expect(limited.thinkingError).toContain("Dev Opus");
  expect(limited.unavailable).toBe(true);
  expect(limited.thinkingOptions).toContainEqual({
    id: "high",
    value: "high",
    label: "High",
    available: false,
  });
  expect(limited.modelOptions).toContainEqual({
    id: "host-opus",
    value: "host-opus",
    label: "Host Opus",
    available: true,
  });
  expect(profile.model).toBe("opus");
});

test("aliases never make nonselectable models available", () => {
  const entry = {
    status: "ready" as const,
    models: [
      {
        provider: "claude",
        id: "hidden",
        aliases: ["opus"],
        label: "Hidden Opus",
        isSelectable: false,
        thinkingOptions: [{ id: "high", label: "High" }],
      },
    ],
  };
  const selected = sharedChoiceState({
    profile: { id: "saved", name: "Saved", provider: "claude", model: "opus" },
    choices: {},
    entry,
  });
  expect(selected.choices.model).toBe("opus");
  expect(selected.unavailable).toBe(true);
  expect(selected.modelError).toBe("Model opus is not offered by this account.");
  expect(selected.modelDisplay.label).toBe("opus");
  expect(selected.modelOptions).toEqual([]);
  expect(selected.thinkingOptions).toEqual([
    { id: "provider-default", value: "", label: "Model default", available: true },
  ]);
});

test("exact selectable IDs take precedence over colliding aliases for reasoning", () => {
  const entry = {
    status: "ready" as const,
    models: [
      {
        provider: "claude",
        id: "versioned",
        aliases: ["opus"],
        label: "Alias model",
        thinkingOptions: [{ id: "high", label: "High" }],
      },
      {
        provider: "claude",
        id: "opus",
        label: "Exact model",
        thinkingOptions: [{ id: "medium", label: "Medium" }],
      },
    ],
  };
  const selected = sharedChoiceState({
    profile: {
      id: "saved",
      name: "Saved",
      provider: "claude",
      model: "opus",
      thinkingOptionId: "medium",
    },
    choices: {},
    entry,
  });
  expect(selected.modelDisplay.label).toBe("Exact model");
  expect(selected.unavailable).toBe(false);
  expect(selected.thinkingOptions.map((option) => option.id)).toEqual([
    "provider-default",
    "medium",
  ]);
});

test("summarizes a profile with its explicit or model-default reasoning", () => {
  const entry = {
    models: [
      {
        provider: "claude",
        id: "claude-fable-5-2",
        label: "Fable 5.2",
        isDefault: true,
        defaultThinkingOptionId: "medium",
        thinkingOptions: [
          { id: "medium", label: "Medium" },
          { id: "ultracode", label: "Ultra Code" },
        ],
      },
    ],
  };
  expect(profileLaunchSummary({ entry, profile: {} })).toBe("Fable 5.2 · Medium");
  expect(profileLaunchSummary({ entry, profile: { thinkingOptionId: "ultracode" } })).toMatch(
    /^Fable 5\.2 · Ultra code$/i,
  );
});

test("resolves alias-implied reasoning before model default while keeping explicit levels authoritative", () => {
  const entry = {
    models: [
      {
        provider: "antigravity",
        id: "gemini-4-neon",
        label: "Gemini 4 Neon",
        isDefault: true,
        aliases: ["gemini-4-neon-xhigh"],
        defaultThinkingOptionId: "high",
        thinkingOptions: [
          { id: "low", label: "Low" },
          { id: "high", label: "High" },
          { id: "xhigh", label: "Extra high" },
        ],
      },
    ],
  };
  expect(effectiveReasoning({ entry, model: "gemini-4-neon-xhigh" })).toEqual({
    id: "xhigh",
    label: "Extra high",
  });
  expect(profileLaunchSummary({ entry, profile: { model: "gemini-4-neon-xhigh" } })).toBe(
    "Gemini 4 Neon · Extra high",
  );
  expect(
    effectiveReasoning({ entry, model: "gemini-4-neon-xhigh", thinkingOptionId: "low" }),
  ).toEqual({
    id: "low",
    label: "Low",
  });
});

test("ignores non-Antigravity alias suffixes when resolving effective reasoning", () => {
  const entry = {
    models: [
      {
        provider: "other-plugin",
        id: "alpha",
        label: "Alpha",
        isDefault: true,
        aliases: ["alpha-high"],
        defaultThinkingOptionId: "low",
        thinkingOptions: [
          { id: "low", label: "Low" },
          { id: "high", label: "High" },
        ],
      },
    ],
  };
  expect(effectiveReasoning({ entry, model: "alpha-high" })).toEqual({
    id: "low",
    label: "Low",
  });
});

test("offers a saved model change on a thread that already uses the same profile", () => {
  const entry = {
    models: [{ provider: "codex", id: "next", label: "Next", defaultThinkingOptionId: "high" }],
  };
  expect(
    profileModelDiffers(entry, { model: "next" }, { model: "old", thinkingOptionId: "high" }),
  ).toBe(true);
  expect(
    profileModelDiffers(entry, { model: "next" }, { model: "next", thinkingOptionId: "high" }),
  ).toBe(false);
  expect(
    profileModelDiffers(entry, { model: "next" }, { model: "next", thinkingOptionId: "low" }),
  ).toBe(true);
});

import { isSuccessor, newModelIds, recommendedReasoning, upgradeGroup } from "./model-upgrades";

test("detects releases without crossing model families or announcing old models again", () => {
  const old = "gpt-6.2-astra";
  const next = "gpt-6.10-astra";
  expect(isSuccessor(old, next)).toBe(true);
  expect(isSuccessor(old, "gpt-7-sol")).toBe(false);
  expect(isSuccessor(next, old)).toBe(false);
  expect(newModelIds(undefined, [old, next, "other"], [old])).toEqual([next]);
  expect(newModelIds([old, next], [next, old, "other"], [old])).toEqual(["other"]);
});

test("limits upgrades to reviewed profiles and supported reasoning while retaining grants", () => {
  const model = {
    provider: "codex",
    id: "next",
    label: "Next",
    metadata: { defaultReasoningEffort: "max" },
    thinkingOptions: [{ id: "medium", label: "Medium", isDefault: true }],
  };
  const level = recommendedReasoning(model);
  expect(level).toBe("medium");
  const original = {
    id: "a",
    name: "A",
    provider: "codex",
    model: "old",
    modeId: "read-only",
    featureValues: { chrome: false, service_tier: "priority" },
  };
  const group = {
    defaults: {},
    preferredModels: [],
    preferredThinkingOptions: [],
    defaultWorkflowId: "a",
    workflows: [original, { ...original, id: "b" }],
  };
  const updated = upgradeGroup(group, new Set(["a"]), model.id, level, true);
  expect(updated.workflows[0]).toEqual({
    ...original,
    model: "next",
    thinkingOptionId: "medium",
    featureValues: { chrome: false, service_tier: "default" },
  });
  expect(updated.workflows[1]).toBe(group.workflows[1]);
});

test("workspace updates recheck drift and isolate a failed conversation", async () => {
  const source = {
    model: "gpt-6.2-astra",
    profile: { id: "astra", name: "Astra" },
    provider: "codex",
    updatedAt: "before",
    title: "Astra",
    thinkingOptionId: "high",
  };
  const threads = ["busy", "ok", "fails"].map((id) => Object.assign({ id }, source));
  const target = {
    provider: "codex",
    model: "gpt-6.3-astra",
    reasoning: "medium",
    standardSpeed: false,
  };
  const changed = new Set<string>();
  const applyAgentConfig = vi.fn(async (id: string) => {
    if (id === "fails") throw new Error("provider unavailable");
    changed.add(id);
  });
  const client = {
    fetchAgent: async (id: string) => ({
      agent: {
        ...source,
        id,
        status: id === "busy" ? "running" : "idle",
        pendingPermissions: [],
        workspaceId: "ws",
        ...(changed.has(id) ? { model: target.model, thinkingOptionId: "medium" } : {}),
      },
    }),
    getProvidersSnapshot: async () => ({
      entries: [
        {
          provider: "codex",
          enabled: true,
          status: "ready",
          models: [{ id: target.model, thinkingOptions: [{ id: "medium" }] }],
        },
      ],
    }),
    applyAgentConfig,
  };
  const result = await applyWorkspaceChanges(
    client as unknown as Parameters<typeof applyWorkspaceChanges>[0],
    [{ name: "work", id: "ws", threads }],
    target,
  );
  expect(applyAgentConfig.mock.calls.map(([id]) => id)).toEqual(["ok", "fails"]);
  expect(result).toHaveLength(3);
  expect(result[2]).toContain("provider unavailable");
});
