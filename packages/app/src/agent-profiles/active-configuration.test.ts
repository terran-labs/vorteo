import { expect, it } from "vitest";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import { activeConfiguration, matchingProfile } from "./active-configuration";

const levels = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium", isDefault: true },
  { id: "high", label: "High" },
];
const entry = {
  defaultModeId: "default",
  modes: [
    { id: "default", label: "Always Ask" },
    { id: "bypassPermissions", label: "Bypass" },
  ],
  models: [
    {
      provider: "claude",
      id: "claude-fable-5-2",
      label: "Fable 5.2",
      aliases: ["fable"],
      isDefault: true,
      thinkingOptions: levels,
    },
    { provider: "claude", id: "claude-opus-5-5", label: "Opus 5.5", thinkingOptions: levels },
    { provider: "claude", id: "claude-retired", label: "Retired", isSelectable: false },
  ],
};
const providers = { "claude-work": { extends: "claude" } };
const profile = (overrides: Partial<AgentProfile> & { name: string }): AgentProfile => ({
  id: `shared-profile/claude/${overrides.name}`,
  provider: "claude",
  model: "claude-fable-5-2",
  modeId: "bypassPermissions",
  ...overrides,
});
const definitions = [
  profile({ name: "Fable L", thinkingOptionId: "low" }),
  profile({ name: "Fable H", thinkingOptionId: "high" }),
  profile({ name: "Opus M", model: "claude-opus-5-5" }),
  profile({ name: "Fable fast", thinkingOptionId: "high", featureValues: { fast: true } }),
];
const settings = {
  provider: "claude-work",
  model: "claude-fable-5-2",
  thinkingOptionId: "high",
  modeId: "bypassPermissions",
};
const match = (changes: object) =>
  matchingProfile({ settings: { ...settings, ...changes }, entry, definitions, providers })?.name;

it("labels the model and permissions from the catalog", () => {
  expect(activeConfiguration({ settings, entry, definitions, providers })).toEqual({
    model: "Fable 5.2",
    mode: "Bypass",
    matchingProfileName: "Fable H",
  });
});

it("falls back to the IDs without a catalog and claims no match", () => {
  expect(activeConfiguration({ settings, entry: undefined, definitions, providers })).toEqual({
    model: "claude-fable-5-2",
    mode: "bypassPermissions",
    matchingProfileName: null,
  });
  expect(
    activeConfiguration({ settings: { provider: "claude" }, entry, definitions, providers }),
  ).toEqual({ model: null, mode: null, matchingProfileName: null });
});

it("labels a model the catalog no longer offers for new conversations", () => {
  const retired = { ...settings, model: "claude-retired" };
  expect(activeConfiguration({ settings: retired, entry, definitions, providers }).model).toBe(
    "Retired",
  );
});

it("matches a profile on any account of its provider type", () => {
  expect(match({})).toBe("Fable H");
  expect(match({ provider: "claude" })).toBe("Fable H");
  expect(match({ provider: "codex" })).toBeUndefined();
});

it("resolves model aliases and the default reasoning level", () => {
  expect(match({ model: "fable", thinkingOptionId: "low" })).toBe("Fable L");
  expect(match({ model: "claude-opus-5-5", thinkingOptionId: "medium" })).toBe("Opus M");
  expect(match({ model: "claude-opus-5-5", thinkingOptionId: null })).toBe("Opus M");
});

it.each([
  ["a different reasoning level", { thinkingOptionId: "medium" }],
  ["different permissions", { modeId: "default" }],
  ["unknown permissions", { modeId: null }],
  ["an unknown model", { model: null }],
  ["a model no profile names", { model: "claude-haiku-5-5" }],
])("finds no match with %s", (_name, changes) => {
  expect(match(changes)).toBeUndefined();
});

it("requires the feature values a profile sets", () => {
  const fast = [definitions[3]];
  const input = { entry, definitions: fast, providers };
  expect(matchingProfile({ ...input, settings })).toBeNull();
  const off = { ...settings, features: [{ id: "fast", value: false }] };
  expect(matchingProfile({ ...input, settings: off })).toBeNull();
  const on = { ...settings, features: [{ id: "fast", value: true }] };
  expect(matchingProfile({ ...input, settings: on })?.name).toBe("Fable fast");
  expect(match({ features: on.features })).toBe("Fable fast");
});
