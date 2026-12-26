import { describe, expect, it } from "vitest";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import {
  materializeAgentProfile,
  profileCanRun,
  defaultProfileAccount,
  profilePickerAccounts,
  reconcileMaterializedProfileMode,
  toAgentConfigApply,
} from "./materialize-profile";

function profile(overrides: Partial<AgentProfile> = {}): AgentProfile {
  return {
    id: "ui-work",
    name: "UI work",
    provider: "claude",
    ...overrides,
  };
}

it("offers a later model line when the routed profile has no primary-family account", () => {
  const input = {
    profile: profile({
      id: "shared-profile/any/review",
      models: [
        { provider: "claude", model: "opus" },
        { provider: "codex", model: "astra" },
      ],
    }),
    providers: { "codex-work": { extends: "codex" } },
  };
  expect(
    profilePickerAccounts({ ...input, available: ["codex-work"], useAccountOrder: true }),
  ).toEqual(["codex-work"]);
  expect(
    profilePickerAccounts({ ...input, available: ["codex-work", "claude"], useAccountOrder: true }),
  ).toEqual(["claude"]);
  expect(profilePickerAccounts({ ...input, available: ["codex-work"] })).toEqual([]);
});

it("starts a draft's profile on an account that is ready", () => {
  const entry = (provider: string, status: "ready" | "unavailable") => ({
    provider,
    status,
    enabled: true,
  });
  const accounts = ["claude", "claude-home", "claude-work"];
  const draftEntries = [
    entry("claude", "unavailable"),
    entry("claude-home", "ready"),
    entry("claude-work", "ready"),
  ];
  const choose = (preferred?: string) =>
    defaultProfileAccount({ accounts, preferred, draftEntries });
  expect(choose()).toBe("claude-home");
  expect(choose("claude-work")).toBe("claude-work");
  expect(choose("claude")).toBe("claude-home");
});

describe("profileCanRun", () => {
  const model = (id: string, levels: string[] = []) => ({
    provider: "codex",
    id,
    label: id,
    thinkingOptions: levels.map((level) => ({ id: level, label: level })),
  });
  const account = (
    provider: string,
    models: ReturnType<typeof model>[],
    status: "ready" | "loading" = "ready",
  ) => ({ provider, status, enabled: true, models });
  const full = account("codex-full", [model("astra", ["high"])]);
  const limited = account("codex-limited", [model("astra")]);
  const saved = (overrides: Partial<AgentProfile> = {}) =>
    profile({ id: "shared-profile/codex/review", provider: "codex", model: "astra", ...overrides });
  const canRun = (candidate: AgentProfile, entries: ReturnType<typeof account>[]) =>
    profileCanRun({
      profile: candidate,
      available: entries.map((entry) => entry.provider),
      providers: { "codex-full": { extends: "codex" }, "codex-limited": { extends: "codex" } },
      entries,
    });

  it("needs one account that offers the model and the reasoning level", () => {
    expect(canRun(saved(), [limited])).toBe(true);
    expect(canRun(saved({ model: "gone" }), [full, limited])).toBe(false);
    expect(canRun(saved({ thinkingOptionId: "high" }), [limited, full])).toBe(true);
    expect(canRun(saved({ thinkingOptionId: "high" }), [limited])).toBe(false);
  });

  it("counts every model line, including one for another provider", () => {
    const lines = saved({
      model: "gone",
      models: [
        { provider: "codex", model: "gone" },
        { provider: "claude", model: "opus" },
      ],
    });
    expect(canRun(lines, [full])).toBe(false);
    expect(canRun(lines, [full, account("claude", [model("opus")])])).toBe(true);
  });

  it("does not rule out an account whose models are still loading", () => {
    expect(canRun(saved({ model: "gone" }), [account("codex-full", [], "loading")])).toBe(true);
  });
});

describe("materializeAgentProfile", () => {
  it("refuses a restricted draft before an older Host fallback removes its profile id", () => {
    const olderHost = { supportsLaunch: false, supportsNodeAccess: false };
    const restricted = profile({ nodeAccess: { mode: "selected", includeMainHost: true } });

    expect(() => materializeAgentProfile(restricted, olderHost)).toThrow();
    expect(materializeAgentProfile(profile(), olderHost)).not.toHaveProperty("profileId");
  });

  it("resolves every field a full profile names", () => {
    expect(
      materializeAgentProfile(
        profile({
          model: "claude-opus-5",
          modeId: "plan",
          thinkingOptionId: "think-hard",
          featureValues: { web_search: true },
        }),
      ),
    ).toEqual({
      profileId: "ui-work",
      provider: "claude",
      modelId: "claude-opus-5",
      modeId: "plan",
      thinkingOptionId: "think-hard",
      featureValues: { web_search: true },
    });
  });

  it("treats omitted and blank fields the same", () => {
    expect(materializeAgentProfile(profile({ model: "   ", modeId: "" }))).toEqual({
      profileId: "ui-work",
      provider: "claude",
      modelId: "",
      modeId: "",
      thinkingOptionId: "",
      featureValues: {},
    });
  });

  it("trims stored ids", () => {
    expect(materializeAgentProfile(profile({ model: " claude-opus-5 " })).modelId).toBe(
      "claude-opus-5",
    );
  });
});

describe("toAgentConfigApply", () => {
  it("sends every value the profile names", () => {
    expect(
      toAgentConfigApply(
        materializeAgentProfile(
          profile({
            model: "claude-opus-5",
            modeId: "plan",
            thinkingOptionId: "think-hard",
            featureValues: { web_search: true },
          }),
        ),
      ),
    ).toEqual({
      modelId: "claude-opus-5",
      modeId: "plan",
      thinkingOptionId: "think-hard",
      featureValues: { web_search: true },
    });
  });

  it("omits what the profile leaves alone rather than clearing it", () => {
    expect(toAgentConfigApply(materializeAgentProfile(profile({ modeId: "plan" })))).toEqual({
      modeId: "plan",
    });
  });

  it("omits an empty feature map so the agent keeps its own feature values", () => {
    expect(
      toAgentConfigApply(materializeAgentProfile(profile({ featureValues: {} }))),
    ).not.toHaveProperty("featureValues");
  });

  it("never carries a provider, which a running agent cannot change", () => {
    expect(
      toAgentConfigApply(materializeAgentProfile(profile({ model: "claude-opus-5" }))),
    ).not.toHaveProperty("provider");
  });
});

describe("reconcileMaterializedProfileMode", () => {
  it("waits when the current provider mode catalog is unknown", () => {
    expect(
      reconcileMaterializedProfileMode(materializeAgentProfile(profile({ modeId: "plan" })), null),
    ).toBeNull();
  });

  it("drops a profile mode removed from the current provider catalog", () => {
    expect(
      reconcileMaterializedProfileMode(
        materializeAgentProfile(profile({ modeId: "removed-mode" })),
        ["plan", "default"],
      ),
    ).toMatchObject({ modeId: "" });
  });

  it("preserves a profile mode still offered by the provider", () => {
    expect(
      reconcileMaterializedProfileMode(materializeAgentProfile(profile({ modeId: "plan" })), [
        "plan",
        "default",
      ]),
    ).toMatchObject({ modeId: "plan" });
  });
});
