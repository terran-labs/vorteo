import { describe, expect, it } from "vitest";
import type { UnifiedProviderCatalog } from "./unified-model-picker-model";
import {
  linkedProfiles,
  cannotBeHelper,
  hasReferences,
  profileReferences,
  replacementChoices,
  effortSelectOptions,
  findCatalogModel,
  modelDisplay,
  providerDisplay,
  filterCatalogModels,
} from "./profiles-flow-model";

const CATALOGS: readonly UnifiedProviderCatalog[] = [
  {
    provider: "claude",
    label: "Claude",
    isGateway: false,
    models: [
      {
        provider: "claude",
        id: "claude-sonnet-4-6",
        label: "Sonnet 4.6",
        aliases: ["sonnet"],
        thinkingOptions: [
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
        ],
      },
      {
        provider: "claude",
        id: "claude-haiku-4-5",
        label: "Haiku 4.5",
        thinkingOptions: [{ id: "low", label: "Low" }],
      },
    ],
    modes: [
      { id: "plan", label: "Plan" },
      { id: "auto", label: "Auto" },
    ],
  },
  {
    provider: "gateway-openrouter",
    label: "OpenRouter",
    isGateway: true,
    models: [
      {
        provider: "gateway-openrouter",
        id: "claude-sonnet-4-6",
        label: "Sonnet 4.6",
        thinkingOptions: [{ id: "high", label: "High" }],
      },
    ],
    modes: [{ id: "auto", label: "Auto" }],
  },
];

describe("profiles-flow-model", () => {
  it("names a model saved by its short name and offers its effort choices", () => {
    const catalog = CATALOGS[0];
    expect(modelDisplay(catalog, "sonnet").label).toBe("Sonnet 4.6");
    const efforts = effortSelectOptions(findCatalogModel(catalog, "sonnet"));
    expect(efforts.map((option) => option.id)).toEqual(["", "medium", "high"]);
    expect(modelDisplay(catalog, "unknown-model").label).toBe("unknown-model");
  });

  it("recognizes old references before attempting a delete without unlink support", () => {
    const planner = { id: "planner", name: "Site Planner", provider: "claude" };
    const reviewer = {
      id: "review",
      name: "Reviewer",
      provider: "claude",
      workerProfileIds: ["prior"],
    };
    expect(
      linkedProfiles(
        {
          version: 2,
          profiles: [planner, reviewer],
          defaultProfileId: null,
          aliases: { prior: planner.id },
        },
        planner,
      ),
    ).toEqual([reviewer.name]);
  });

  it("finds each kind of reference to a profile and where they can move", () => {
    const planner = { id: "planner", name: "Planner", provider: "claude", legacyIds: ["first"] };
    const lead = { id: "lead", name: "Lead", provider: "claude", workerProfileIds: ["prior"] };
    const solo = { id: "solo", name: "Solo", provider: "codex", workerProfileId: "planner" };
    const spare = { id: "spare", name: "Spare", provider: "codex" };
    const library = {
      version: 2 as const,
      profiles: [planner, lead, solo, spare],
      defaultProfileId: planner.id,
      aliases: { prior: planner.id, first: planner.id },
    };
    expect(profileReferences(library, planner)).toEqual({
      earlierIds: ["first", "prior"],
      linkedFrom: [lead.name, solo.name],
      isDefault: true,
    });
    expect(hasReferences(profileReferences(library, spare))).toBe(false);
    // The default is suggested first, or the next profile when the default is being deleted.
    expect(replacementChoices(library, planner).map((profile) => profile.id)).toEqual([
      "lead",
      "solo",
      "spare",
    ]);
    expect(replacementChoices(library, spare)[0]?.id).toBe(planner.id);
    // A link back to the deleted profile goes away with it; any other helper disqualifies.
    expect(cannotBeHelper(library, lead, planner)).toBe(false);
    expect(cannotBeHelper(library, lead, spare)).toBe(true);
    expect(cannotBeHelper(library, spare, planner)).toBe(false);
  });

  it("keeps gateways distinct and scopes effort to the chosen model", () => {
    const match = filterCatalogModels(CATALOGS[0]!.models, "4 sonnet");
    expect(match).toHaveLength(1);
    expect(providerDisplay(CATALOGS, "gateway-openrouter")).not.toEqual(
      providerDisplay(CATALOGS, "claude"),
    );
    expect(effortSelectOptions(match[0]).map((option) => option.value)).toEqual([
      "",
      "medium",
      "high",
    ]);
  });
});
