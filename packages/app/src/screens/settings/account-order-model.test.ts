import { describe, expect, it } from "vitest";
import type { InstallationProvider } from "@getpaseo/protocol/installation-provider";
import {
  accountPlaces,
  familyAccountOrder,
  inSettingsOrder,
  moveAccount,
  rankedOrder,
  reorderAccounts,
} from "./account-order-model";
import { groupInstallationProviders, type ProviderDetectionSource } from "./shared-providers-model";

function definition(
  id: string,
  providerType: string,
  label: string,
  order?: number,
): InstallationProvider {
  return {
    id,
    providerType,
    accountId: undefined,
    bindings: { host: id },
    policy: { label, ...(order === undefined ? {} : { order }) },
  };
}

const definitions: InstallationProvider[] = [
  definition("claude", "claude", "Personal", 0),
  definition("codex", "codex", "Codex", 1),
  definition("claude-spare", "claude", "Spare", 0),
  definition("claude-studio", "claude", "Studio", 0),
];

describe("account order model", () => {
  it("keeps the family rank and orders accounts within it by place", () => {
    expect(rankedOrder(2, 0)).toBe(2);
    expect(rankedOrder(2, 3)).toBe(2.03);
    // Places past 99 share the last place, so they never reach the next family's rank.
    expect(rankedOrder(2, 250)).toBeLessThan(3);
  });

  it("reads each account's place within its family in array order", () => {
    const places = accountPlaces(definitions);
    expect(places.get("claude")).toBe(0);
    expect(places.get("claude-spare")).toBe(1);
    expect(places.get("claude-studio")).toBe(2);
    expect(places.get("codex")).toBe(0);
  });

  it("moves an account within its family and leaves other families in place", () => {
    const moved = moveAccount(definitions, "claude", accountIdOf("Studio"), -1);
    expect(moved).not.toBeNull();
    expect(familyAccountOrder(moved!, "claude")).toEqual(["Personal", "Studio", "Spare"]);
    expect(moved!.map((entry) => entry.id)).toEqual([
      "claude",
      "codex",
      "claude-studio",
      "claude-spare",
    ]);
    expect(moved!.find((entry) => entry.id === "codex")?.policy.order).toBe(1);
    expect(moved!.find((entry) => entry.id === "claude-studio")?.policy.order).toBe(0.01);
    expect(moved!.find((entry) => entry.id === "claude-spare")?.policy.order).toBe(0.02);
  });

  it("saves a dragged order, moving only the accounts the list showed", () => {
    const [personal, spare, studio] = ["Personal", "Spare", "Studio"].map(accountIdOf);
    const dragged = reorderAccounts(definitions, "claude", [studio!, personal!, spare!]);
    expect(familyAccountOrder(dragged!, "claude")).toEqual(["Studio", "Personal", "Spare"]);
    expect(dragged!.find((entry) => entry.id === "codex")?.policy.order).toBe(1);
    // A list showing only the last two swaps them and leaves the first in place.
    const partial = reorderAccounts(definitions, "claude", [studio!, spare!]);
    expect(familyAccountOrder(partial!, "claude")).toEqual(["Personal", "Studio", "Spare"]);
    // Dropping a row where it started saves nothing.
    expect(reorderAccounts(definitions, "claude", [personal!, spare!, studio!])).toBeNull();
  });

  it("refuses a move past either end of the family", () => {
    expect(moveAccount(definitions, "claude", accountIdOf("Personal"), -1)).toBeNull();
    expect(moveAccount(definitions, "claude", accountIdOf("Studio"), 1)).toBeNull();
  });
});

/** The family grouping names accounts by an id of its own; find it by label. */
function accountIdOf(label: string): string {
  const family = groupInstallationProviders(definitions, "active").find(
    (entry) => entry.id === "claude",
  );
  const account = family?.accounts.find((entry) => entry.name === label);
  if (!account) throw new Error(`no account ${label}`);
  return account.id;
}

describe("one sequence when stored ranks disagree with the list", () => {
  // Home comes first in the list but carries the later place; Studio the earlier one.
  const reversed = [
    definition("claude-home", "claude", "Home", 0.02),
    definition("claude-studio", "claude", "Studio", 0.01),
  ];

  it("lists, places and moves accounts by stored order, not by their place in the list", () => {
    expect(familyAccountOrder(reversed, "claude")).toEqual(["Studio", "Home"]);
    expect(accountPlaces(reversed).get("claude-studio")).toBe(0);
    const home = groupInstallationProviders(inSettingsOrder(reversed), "active")
      .find((entry) => entry.id === "claude")
      ?.accounts.find((entry) => entry.name === "Home");
    const moved = moveAccount(reversed, "claude", home!.id, -1)!;
    expect(familyAccountOrder(moved, "claude")).toEqual(["Home", "Studio"]);
  });

  it("ignores a hidden signed-out Host default when reordering visible accounts", () => {
    const untouchedHostDefault: InstallationProvider = {
      id: "environment/host/claude",
      providerType: "claude",
      bindings: { host: "claude" },
      policy: {},
    };
    const shop: InstallationProvider = {
      id: "account/shop",
      providerType: "claude",
      accountId: "shop",
      bindings: { host: "claude-shop" },
      policy: { label: "Shop", enabled: true },
    };
    const jobsite: InstallationProvider = {
      id: "account/jobsite",
      providerType: "claude",
      accountId: "jobsite",
      bindings: { host: "claude-jobsite" },
      policy: { label: "Jobsite", enabled: true },
    };
    const sources: ProviderDetectionSource[] = [
      {
        serverId: "host",
        kind: "host",
        entries: [
          { provider: "claude", status: "unavailable", detected: "signed-out" },
          { provider: "claude-shop", status: "ready" },
          { provider: "claude-jobsite", status: "ready" },
        ],
      },
    ];
    // Hidden default sits between Shop and Jobsite; moving Shop down must still swap Shop and Jobsite.
    const mixed = [shop, untouchedHostDefault, jobsite];
    expect(familyAccountOrder(mixed, "claude", sources)).toEqual(["Shop", "Jobsite"]);
    const moved = moveAccount(mixed, "claude", "account/shop", 1, sources)!;
    expect(familyAccountOrder(moved, "claude", sources)).toEqual(["Jobsite", "Shop"]);
    expect(moved.find((entry) => entry.id === untouchedHostDefault.id)?.policy).toEqual({});
    expect(accountPlaces(moved, sources).has(untouchedHostDefault.id)).toBe(false);
  });
});
