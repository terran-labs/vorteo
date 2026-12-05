import { expect, it } from "vitest";
import { selectedPresetPresentation } from "./selected-preset-presentation";

it.each([false, true])("uses composer width for the profile caption: narrow=%s", (compactName) => {
  const result = selectedPresetPresentation({
    selectedProfileId: "secondary",
    selectedProfileName: "Codex 2 Astra Medium",
    definitions: [
      { id: "secondary", name: "Codex 2 Astra Medium", nickname: "C2-AM", provider: "codex" },
    ],
    compactName,
    view: { kind: "loading" },
    now: 0,
  });
  expect(result.triggerLabel).toBe(compactName ? "C2-AM" : "Codex 2 Astra Medium");
});

it("shows the unselected profile caption", () => {
  const result = selectedPresetPresentation({
    definitions: [],
    currentProvider: "codex-third",
    entries: [{ provider: "codex-third", label: "Codex 3 (Christian)" }],
    view: { kind: "loading" },
    now: 0,
  });
  expect(result.triggerLabel).toBe("Choose profile");
  expect(result.accessibilityLabel).toBe("Choose profile");
});

it.each([false, true])(
  "includes the selected account at either width: narrow=%s",
  (compactName) => {
    const result = selectedPresetPresentation({
      selectedProfileId: "shared",
      selectedProfileName: "Astra + 6.1 Sol Workers",
      currentProvider: "codex-third",
      selected: { name: "Astra + 6.1 Sol Workers", provider: "codex-primary" },
      definitions: [
        {
          id: "shared",
          name: "Astra + 6.1 Sol Workers",
          nickname: "A+S",
          provider: "codex-primary",
        },
      ],
      entries: [
        { provider: "codex-primary", label: "Codex 1" },
        { provider: "codex-third", label: "Codex 3 (Christian)" },
      ],
      compactName,
      view: { kind: "loading" },
      now: 0,
    });
    expect(result.triggerLabel).toBe(compactName ? "C3 A+S" : "C3 Astra + 6.1 Sol Workers");
    expect(result.accessibilityLabel).toContain("account Codex 3 (Christian)");
  },
);

it("uses the profile account when no running provider is supplied", () => {
  const result = selectedPresetPresentation({
    selectedProfileId: "local",
    selected: { name: "Local model", provider: "pi" },
    definitions: [],
    entries: [{ provider: "pi", label: "Pi" }],
    compactName: false,
    view: { kind: "loading" },
    now: 0,
  });
  expect(result.triggerLabel).toBe("Pi Local model");
});

it("resolves the account from the saved definition before picker rows arrive", () => {
  const result = selectedPresetPresentation({
    selectedProfileId: "saved",
    selectedProfileName: "Astra",
    definitions: [{ id: "saved", name: "Astra", provider: "codex-third" }],
    entries: [{ provider: "codex-third", label: "Codex 3 (Christian)" }],
    compactName: false,
    view: { kind: "loading" },
    now: 0,
  });
  expect(result.triggerLabel).toBe("C3 Astra");
});

const conversation = {
  definitions: [],
  currentProvider: "claude-work",
  entries: [{ provider: "claude-work", label: "Work" }],
  view: { kind: "loading" as const },
  now: 0,
};

it("captions a conversation without a profile with its own settings", () => {
  const result = selectedPresetPresentation({
    ...conversation,
    reasoningLabel: "High",
    configuration: { model: "Fable 5.2", mode: "Bypass" },
  });
  expect(result.triggerLabel).toBe("Work · Fable 5.2 · High · Bypass");
  expect(result.accessibilityLabel).toBe(
    "Choose profile, current settings: account Work, model Fable 5.2, reasoning High, permissions Bypass",
  );
  expect(result.describesConversation).toBe(true);
  expect(result.showRing).toBe(false);
  expect(result.showWarning).toBe(false);
});

it("names a saved profile with the same settings without selecting it", () => {
  const result = selectedPresetPresentation({
    ...conversation,
    reasoningLabel: "High",
    configuration: { model: "Fable 5.2", mode: "Bypass", matchingProfileName: "Fable H" },
  });
  expect(result.triggerLabel).toBe("Work · Fable 5.2 · High · Bypass · matches Fable H");
  expect(result.accessibilityLabel).toBe(
    "Choose profile, current settings: account Work, model Fable 5.2, reasoning High, permissions Bypass, matches profile Fable H",
  );
});

it("omits the settings a conversation does not report", () => {
  const result = selectedPresetPresentation({
    ...conversation,
    configuration: { model: "Fable 5.2", mode: null },
  });
  expect(result.triggerLabel).toBe("Work · Fable 5.2");
  expect(result.accessibilityLabel).toBe(
    "Choose profile, current settings: account Work, model Fable 5.2",
  );
});

it("falls back to the account ID and shortens a numbered Codex account", () => {
  const unknown = selectedPresetPresentation({
    ...conversation,
    entries: [],
    configuration: { model: "claude-fable-5-2", mode: "bypassPermissions" },
  });
  expect(unknown.triggerLabel).toBe("claude-work · claude-fable-5-2 · bypassPermissions");
  const codex = selectedPresetPresentation({
    ...conversation,
    currentProvider: "codex-third",
    entries: [{ provider: "codex-third", label: "Codex 3 (Christian)" }],
    reasoningLabel: "Medium",
    configuration: { model: "Astra" },
  });
  expect(codex.triggerLabel).toBe("C3 · Astra · Medium");
  expect(codex.accessibilityLabel).toContain("account Codex 3 (Christian)");
});

it.each([
  ["no settings", { ...conversation, configuration: { model: null, mode: null } }],
  [
    "no conversation",
    { ...conversation, currentProvider: undefined, configuration: { model: "Fable 5.2" } },
  ],
])("keeps the empty caption with %s", (_name, input) => {
  const result = selectedPresetPresentation(input);
  expect(result.triggerLabel).toBe("Choose profile");
  expect(result.accessibilityLabel).toBe("Choose profile");
});

it("keeps a named profile's caption when the conversation settings are known", () => {
  const input = {
    ...conversation,
    selectedProfileId: "fable-h",
    selectedProfileName: "Fable H",
    definitions: [{ id: "fable-h", name: "Fable H", nickname: "A-Fab-H", provider: "claude" }],
    compactName: false,
    reasoningLabel: "High",
  };
  const before = selectedPresetPresentation(input);
  const after = selectedPresetPresentation({
    ...input,
    configuration: { model: "Fable 5.2", mode: "Bypass", matchingProfileName: "Fable H" },
  });
  expect(after).toEqual(before);
  expect(after.describesConversation).toBe(false);
  expect(after.triggerLabel).toBe("Work Fable H · High");
  expect(after.accessibilityLabel).toBe("Profile (Fable H, Work Fable H · High), account Work");
});
