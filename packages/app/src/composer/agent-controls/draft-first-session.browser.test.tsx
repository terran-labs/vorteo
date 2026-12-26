import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";

// S8: a brand-new install with shared profiles present and nothing used yet. The first thread
// must open on the first account's own defaults (decision: option C), not on a profile.

const picker = vi.hoisted(() => ({
  applyProfile: vi.fn(),
  applyAccountDefaults: vi.fn(),
  accountOrderStatus: vi.fn(),
  setProvider: (_provider: string) => {},
  setProfile: (_id: string) => {},
  lastUsedProfile: undefined as string | undefined,
  libraryLoading: false,
  readyAccounts: undefined as readonly string[] | undefined,
  library: undefined as
    | {
        defaultProfileId: string;
        order: readonly string[];
        aliases: Readonly<Record<string, string>>;
      }
    | undefined,
}));

const PROFILES = vi.hoisted(() => [
  { id: "shared-profile/claude/deep-work", name: "Deep work", provider: "claude", isDefault: true },
  { id: "shared-profile/claude/planner", name: "Planner", provider: "claude" },
]);

vi.mock("@/agent-profiles", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/agent-profiles")>();
  return {
    ...actual,
    useAgentProfileEditor: () => ({ open: false, close: () => {}, editor: null }),
    useAgentProfilePicker: () => ({
      projectPath: null,
      rows: PROFILES.map((profile) => ({
        id: profile.id,
        name: profile.name,
        provider: profile.provider,
        readyAccounts: picker.readyAccounts,
        modelId: "fable-5.2",
        icon: "",
        color: "",
        summary: profile.name,
      })),
      isApplying: false,
      isRefreshingStatus: false,
      refreshStatus: () => {},
      applyProfile: (id: string, choices: unknown) => {
        picker.applyProfile(id, choices);
        picker.setProfile(id);
      },
      applyAccountDefaults: (provider: string, options?: unknown) => {
        picker.applyAccountDefaults(provider, options);
        picker.setProvider(provider);
      },
    }),
  };
});
vi.mock("@/agent-profiles/preset-controls", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/agent-profiles/preset-controls")>();
  return { ...actual, PresetControls: () => null };
});
vi.mock("@/agent-profiles/internal/use-agent-profiles", () => ({
  useAgentProfiles: () => ({ supportsLaunch: true, profiles: PROFILES, isSupported: true }),
}));
vi.mock("@/hooks/use-daemon-config", () => ({
  useDaemonConfig: () => ({
    config: { providers: { "claude-home": { extends: "claude", label: "Home" } } },
  }),
}));
vi.mock("@/hooks/use-settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-settings")>()),
  useAppSettings: () => ({
    settings: { workspaceDefaults: { account: null, profilesByAccount: {} } },
    isLoading: false,
  }),
}));
// The fixture can hold the shared profile list while the draft starts.
vi.mock("@/execution-installation/library-start", () => ({
  useLibraryStart: () => picker.library,
  useLibraryStartState: () => ({ library: picker.library, isLoading: picker.libraryLoading }),
}));
vi.mock("@/provider-usage/use-account-order", () => ({
  useAccountOrderStatus: (serverId: string | null, options?: { poll?: boolean }) => {
    picker.accountOrderStatus(serverId, options);
    return { supported: false, status: null, error: null };
  },
}));
vi.mock("@/create-agent-preferences/last-used-profile", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/create-agent-preferences/last-used-profile")>();
  return {
    ...actual,
    useLastUsedProfile: () => ({
      lastUsed: { version: 1, overall: picker.lastUsedProfile },
      isLoading: false,
    }),
  };
});
vi.mock("@/hooks/use-form-preferences", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/use-form-preferences")>();
  return { ...actual, useFormPreferences: () => ({ preferences: {} }) };
});
vi.mock("@/hooks/use-providers-snapshot", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-providers-snapshot")>()),
  useProvidersSnapshot: () => ({ entries: [], isLoading: false }),
}));
// The real toast module imports ToastAndroid, which React Native for web lacks; every name the
// app imports from it is supplied here instead.
vi.mock("@/contexts/toast-context", () => ({
  ToastProvider: ({ children }: { children?: unknown }) => children,
  ToastApiProvider: ({ children }: { children?: unknown }) => children,
  useToast: () => ({ show: () => {}, error: () => {} }),
}));
// Every name the app imports from expo-router. In the browser project a stand-in that lacks a name
// some loaded module imports fails the whole file before any test runs; the other stand-ins here
// either spread the real module or already supply every name the app imports from them.
vi.mock("expo-router", () => {
  const navigate = { push: vi.fn(), replace: vi.fn(), back: vi.fn(), navigate: vi.fn() };
  return {
    router: navigate,
    useRouter: () => navigate,
    usePathname: () => "/",
    useLocalSearchParams: () => ({}),
    useGlobalSearchParams: () => ({}),
    useFocusEffect: () => {},
    useRootNavigationState: () => ({ key: "root" }),
    useNavigationContainerRef: () => ({ current: null }),
    Redirect: () => null,
    Stack: Object.assign(() => null, { Screen: () => null }),
    ExpoRoot: () => null,
  };
});

import { DraftAgentControls } from "./index";

function Draft({
  settingsChanged = false,
  accounts = ["claude-home"],
  readyProviders,
  loadingProviders,
}: {
  settingsChanged?: boolean;
  accounts?: string[];
  readyProviders?: string[];
  loadingProviders?: string[];
}) {
  const [provider, setProvider] = useState<string | null>(null);
  const [profileId, setProfileId] = useState<string | undefined>();
  picker.setProvider = setProvider;
  picker.setProfile = setProfileId;
  const props = {
    selectedProfileId: profileId,
    settingsChanged,
    readyProviders,
    loadingProviders,
    providerDefinitions: [],
    selectedProvider: provider,
    modeOptions: [],
    selectedMode: "",
    onSelectMode: () => {},
    models: [],
    selectedModel: "",
    onSelectModel: () => {},
    isModelLoading: false,
    modelSelectorProviders: accounts.map((id) => ({ id, label: id })),
    isAllModelsLoading: false,
    onSelectProviderAndModel: () => {},
    thinkingOptions: [],
    selectedThinkingOptionId: "",
    onSelectThinkingOption: () => {},
    onApplyAgentProfile: () => {},
    features: [],
    onSetFeature: () => {},
    modelSelectorServerId: "srv-1",
    isCompactLayout: false,
  };
  return (
    <DraftAgentControls
      {...(props as unknown as React.ComponentProps<typeof DraftAgentControls>)}
    />
  );
}

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  picker.applyProfile.mockClear();
  picker.applyAccountDefaults.mockClear();
  picker.accountOrderStatus.mockClear();
  picker.lastUsedProfile = undefined;
  picker.library = undefined;
  picker.libraryLoading = false;
  picker.readyAccounts = undefined;
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("opens the first thread on the first account's defaults, not on a profile", async () => {
  await act(async () => {
    root.render(<Draft />);
  });
  // Let the start effects settle over a few renders.
  await expect.poll(() => picker.applyAccountDefaults.mock.calls.length).toBeGreaterThan(0);
  for (let pass = 0; pass < 5; pass += 1) await act(async () => {});
  expect(picker.applyAccountDefaults).toHaveBeenCalledWith("claude-home", undefined);
  expect(picker.applyProfile).not.toHaveBeenCalled();
  // One-shot read while unselected, and disabled (null) once a provider is selected.
  expect(picker.accountOrderStatus).toHaveBeenCalledWith("srv-1", { poll: false });
  expect(picker.accountOrderStatus.mock.calls.at(-1)).toEqual([null, { poll: false }]);
  await page.screenshot({ path: ".vitest-screenshots/draft-first-session.png" });
});

it("starts on a remembered profile whose earlier ID is only in the shared library aliases", async () => {
  const plannerId = "shared-profile/claude/planner";
  picker.lastUsedProfile = "old-planner";
  picker.libraryLoading = true;
  await act(async () => root.render(<Draft />));
  expect(picker.applyAccountDefaults).not.toHaveBeenCalled();
  expect(picker.applyProfile).not.toHaveBeenCalled();

  picker.libraryLoading = false;
  picker.library = {
    defaultProfileId: "shared-profile/claude/deep-work",
    order: PROFILES.map((profile) => profile.id),
    aliases: { "old-planner": plannerId },
  };
  await act(async () => root.render(<Draft />));

  expect(picker.applyProfile).toHaveBeenCalledWith(plannerId, {});
  expect(picker.applyAccountDefaults).not.toHaveBeenCalled();
});

it("starts on the remembered profile once its account is ready", async () => {
  picker.lastUsedProfile = "shared-profile/claude/planner";
  picker.readyAccounts = [];
  await act(async () => root.render(<Draft />));
  expect(picker.applyProfile).not.toHaveBeenCalled();

  picker.readyAccounts = ["claude-home"];
  await act(async () => root.render(<Draft />));

  expect(picker.applyProfile).toHaveBeenCalledWith("shared-profile/claude/planner", {});
});

it("keeps settings changed elsewhere while the remembered profile waited", async () => {
  picker.lastUsedProfile = "shared-profile/claude/planner";
  picker.readyAccounts = [];
  await act(async () => root.render(<Draft />));

  // The command center can set the draft's model without going through this menu.
  await act(async () => picker.setProvider("claude-home"));
  await act(async () => root.render(<Draft settingsChanged />));
  picker.readyAccounts = ["claude-home"];
  await act(async () => root.render(<Draft settingsChanged />));

  expect(picker.applyProfile).not.toHaveBeenCalled();
});

it("starts the first thread on the first account that is ready", async () => {
  const accounts = ["muse", "claude-home", "codex"];
  // The first account failed its check, and the next one is still being checked.
  await act(async () =>
    root.render(
      <Draft accounts={accounts} readyProviders={["codex"]} loadingProviders={["claude-home"]} />,
    ),
  );
  expect(picker.applyAccountDefaults).not.toHaveBeenCalled();

  await act(async () =>
    root.render(
      <Draft accounts={accounts} readyProviders={["claude-home", "codex"]} loadingProviders={[]} />,
    ),
  );
  expect(picker.applyAccountDefaults.mock.calls).toEqual([["claude-home", undefined]]);
});

it("keeps a model chosen elsewhere while the first account was still being checked", async () => {
  const accounts = ["codex", "claude-home"];
  const draft = (settingsChanged: boolean) => (
    <Draft
      accounts={accounts}
      readyProviders={["claude-home"]}
      loadingProviders={["codex"]}
      settingsChanged={settingsChanged}
    />
  );
  await act(async () => root.render(draft(false)));
  await act(async () => {
    picker.setProvider("claude-home");
    root.render(draft(true));
  });
  expect(picker.applyProfile).not.toHaveBeenCalled();
});
