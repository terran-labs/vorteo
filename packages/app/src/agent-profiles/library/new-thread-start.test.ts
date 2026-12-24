import { describe, expect, it } from "vitest";
import {
  chooseNewThreadStart,
  missingProfileNote,
  newThreadConfigurationReady,
  orderedProvidersFromStatus,
} from "./new-thread-start";

const base = {
  availableProfileIds: ["shared-profile/claude/deep-work", "shared-profile/codex/fast-worker"],
  orderedProviders: ["claude-personal", "claude-work"],
  availableProviders: ["codex", "claude-work", "claude-personal"],
};

describe("where a new thread starts", () => {
  it("starts on the profile used last", () => {
    expect(
      chooseNewThreadStart({
        ...base,
        lastUsedProfileId: "shared-profile/codex/fast-worker",
        lastUsedProvider: "claude-work",
      }),
    ).toEqual({ kind: "profile", profileId: "shared-profile/codex/fast-worker" });
  });

  it("follows a renamed profile through the list's aliases", () => {
    expect(
      chooseNewThreadStart({
        ...base,
        lastUsedProfileId: "old-local-profile-id",
        aliases: { "old-local-profile-id": "shared-profile/claude/deep-work" },
      }),
    ).toEqual({ kind: "profile", profileId: "shared-profile/claude/deep-work" });
  });

  it("falls to the provider used last when the remembered profile is gone", () => {
    expect(
      chooseNewThreadStart({
        ...base,
        lastUsedProfileId: "shared-profile/claude/deleted",
        lastUsedProvider: "claude-work",
      }),
    ).toEqual({ kind: "last-provider", provider: "claude-work" });
  });

  it("after an update with no profile remembered yet, keeps the provider used last", () => {
    expect(chooseNewThreadStart({ ...base, lastUsedProvider: "codex" })).toEqual({
      kind: "last-provider",
      provider: "codex",
    });
  });

  it("on a brand-new install, starts on the first account in the order", () => {
    expect(chooseNewThreadStart(base)).toEqual({
      kind: "first-account",
      provider: "claude-personal",
    });
  });

  it("skips ordered accounts that cannot launch now", () => {
    expect(chooseNewThreadStart({ ...base, availableProviders: ["codex", "claude-work"] })).toEqual(
      { kind: "first-account", provider: "claude-work" },
    );
  });

  it("without an order, uses the first provider that can launch", () => {
    expect(chooseNewThreadStart({ ...base, orderedProviders: [] })).toEqual({
      kind: "first-account",
      provider: "codex",
    });
  });

  it("with nothing connected, starts nowhere", () => {
    expect(chooseNewThreadStart({ ...base, availableProviders: [] })).toEqual({ kind: "none" });
  });
});

describe("when Send is ready on a new thread", () => {
  it("accepts a saved profile or an available account's defaults", () => {
    const availableProviders = ["claude-personal"];
    expect(newThreadConfigurationReady({ selectedProfileId: "p", availableProviders })).toBe(true);
    expect(
      newThreadConfigurationReady({ selectedProvider: "claude-personal", availableProviders }),
    ).toBe(true);
    expect(newThreadConfigurationReady({ selectedProvider: "gone", availableProviders })).toBe(
      false,
    );
    expect(newThreadConfigurationReady({ availableProviders })).toBe(false);
  });
});
describe("the order from the host's account-order status", () => {
  // The status rows follow the owner's order, which need not match provider id order.
  const rows = [
    { providerId: "claude-zeta", account: "acct-z" },
    { providerId: null, account: "acct-gone" },
    { providerId: "claude-alpha", account: "acct-a" },
  ];

  it("keeps the rows' order and skips rows naming no account here", () => {
    expect(orderedProvidersFromStatus(rows)).toEqual(["claude-zeta", "claude-alpha"]);
    expect(orderedProvidersFromStatus(null)).toEqual([]);
  });

  it("starts a brand-new install on the first row, not the first provider id", () => {
    expect(
      chooseNewThreadStart({
        availableProfileIds: [],
        orderedProviders: orderedProvidersFromStatus(rows),
        availableProviders: ["claude-alpha", "claude-zeta"],
      }),
    ).toEqual({ kind: "first-account", provider: "claude-zeta" });
  });
});

describe("a brand-new install and model gateways", () => {
  const gateway = "gateway-account-studio";

  it("skips a gateway placed first when a subscription account follows", () => {
    expect(
      chooseNewThreadStart({
        availableProfileIds: [],
        orderedProviders: [gateway, "claude-work"],
        availableProviders: [gateway, "claude-work"],
      }),
    ).toEqual({ kind: "first-account", provider: "claude-work" });
  });

  it("uses a gateway that is the only connected account", () => {
    expect(
      chooseNewThreadStart({
        availableProfileIds: [],
        orderedProviders: [gateway],
        availableProviders: [gateway],
      }),
    ).toEqual({ kind: "first-account", provider: gateway });
  });

  it("uses the gateway when the subscription after it cannot launch", () => {
    expect(
      chooseNewThreadStart({
        availableProfileIds: [],
        orderedProviders: [gateway, "claude-work"],
        availableProviders: [gateway],
      }),
    ).toEqual({ kind: "first-account", provider: gateway });
  });

  it("prefers a subscription outside the order to an ordered gateway", () => {
    expect(
      chooseNewThreadStart({
        availableProfileIds: [],
        orderedProviders: [gateway],
        availableProviders: [gateway, "codex"],
      }),
    ).toEqual({ kind: "first-account", provider: "codex" });
  });

  it("starts nowhere with nothing connected", () => {
    expect(
      chooseNewThreadStart({
        availableProfileIds: [],
        orderedProviders: [],
        availableProviders: [],
      }),
    ).toEqual({ kind: "none" });
  });

  it("still remembers a gateway profile under last used overall", () => {
    expect(
      chooseNewThreadStart({
        lastUsedProfileId: "shared-profile/claude/gateway-planner",
        availableProfileIds: ["shared-profile/claude/gateway-planner"],
        orderedProviders: [],
        availableProviders: [gateway],
      }),
    ).toEqual({ kind: "profile", profileId: "shared-profile/claude/gateway-planner" });
  });
});

describe("the note when a new thread cannot start on the last profile", () => {
  const savedProfiles = [
    { id: "shared-profile/claude/site-lead", name: "Site Lead" },
    {
      id: "shared-profile/codex/field-estimator",
      name: "Field Estimator",
      legacyIds: ["estimator"],
    },
  ];

  it("names the profile and what the thread uses instead", () => {
    expect(
      missingProfileNote({
        profileId: "shared-profile/codex/field-estimator",
        savedProfiles,
        currentProfileId: "shared-profile/claude/site-lead",
      }),
    ).toBe('Last profile "Field Estimator" isn\'t available here — using Site Lead.');
    expect(missingProfileNote({ profileId: "estimator", savedProfiles })).toBe(
      'Last profile "Field Estimator" isn\'t available here — using defaults.',
    );
  });

  it("says a profile was removed only once the saved profiles are known", () => {
    const profileId = "shared-profile/claude/retired-crew";
    expect(missingProfileNote({ profileId, savedProfiles })).toBe(
      "Last profile was removed — using defaults.",
    );
    expect(missingProfileNote({ profileId, savedProfiles: null })).toBeUndefined();
  });
});
