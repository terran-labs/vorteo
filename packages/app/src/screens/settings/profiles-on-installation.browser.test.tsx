/* oxlint-disable react-perf/jsx-no-new-object-as-prop, react-perf/jsx-no-new-function-as-prop -- The walkthrough fixture lays out its page and mocks inline; nothing here is a rendered product path. */
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import type { InstallationProvider } from "@getpaseo/protocol/installation-provider";
import type { InstallationSettings } from "@getpaseo/protocol/installation-settings";
import { i18n } from "@/i18n/i18next";

// Profiles on an installation, through the real Settings screen (its catalog, search and panes),
// not by rendering the section directly: the earlier tests rendered ProfileLibrarySection on its
// own, which is how an editor nobody could reach got through. The coordinator and the host are
// fakes over synthetic accounts and profiles; module mocks are whole replacements, never partial.

// One stable list, as the real registry returns, so effects keyed on it do not repeat.
const HOSTS = vi.hoisted(() => [{ serverId: "demo-host", label: "Host", connections: [] }]);
const PLUGIN_SETTINGS_HOSTS = vi.hoisted(() => new Map([["demo-host", true]]));
const NO_HOSTS = vi.hoisted(() => new Map<string, boolean>());
const routes = vi.hoisted(() => ({
  router: { push: vi.fn(), replace: vi.fn(), navigate: vi.fn(), back: vi.fn() },
}));
vi.mock("expo-router", () => ({
  router: routes.router,
  useRouter: () => routes.router,
  usePathname: () => "/settings/profiles",
  useLocalSearchParams: () => ({}),
  useGlobalSearchParams: () => ({}),
  useRootNavigationState: () => undefined,
  useFocusEffect: () => undefined,
  useNavigationContainerRef: () => null,
  Redirect: () => null,
  Stack: () => null,
  ExpoRoot: () => null,
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn(async () => true) }));
// The Appearance pane's live preview needs the full theme, which the test style stub lacks; it
// is not on the paths this test drives.
// The page is mounted without the app's navigator: it is the focused screen.
vi.mock("expo-router/react-navigation", async () => {
  const { createContext, useEffect } = await import("react");
  return {
    NavigationContext: createContext(undefined),
    NavigationRouteContext: createContext(undefined),
    useIsFocused: () => true,
    useFocusEffect: (effect: () => void | (() => void)) => useEffect(effect, [effect]),
    useNavigation: () => ({
      addListener: () => () => undefined,
      isFocused: () => true,
      navigate: () => undefined,
      goBack: () => undefined,
      setOptions: () => undefined,
    }),
  };
});
// The app's appearance provider drives the real theme runtime, which the test style stub lacks;
// the Appearance pane rendered on this page only needs its hooks.
vi.mock("@/appearance/provider", () => ({
  AppearanceProvider: ({ children }: { children: React.ReactNode }) => children,
  useThemePreviewActive: () => false,
  useHeldDuringThemePreview: (value: boolean) => value,
  useThemePreview: () => () => undefined,
  useContributedThemes: () => ({ options: [], selected: null, select: () => undefined }),
}));
vi.mock("@/screens/settings/appearance/appearance-preview", () => ({
  AppearancePreview: () => null,
}));
// The browser theme stub gives the animated Switch no colours; a plain checkbox stands in.
vi.mock("@/components/ui/switch", () => ({
  Switch: ({
    value,
    onValueChange,
    accessibilityLabel,
  }: {
    value: boolean;
    onValueChange?: (value: boolean) => void;
    accessibilityLabel?: string;
  }) => (
    <input
      type="checkbox"
      checked={value}
      aria-label={accessibilityLabel}
      onChange={(event) => onValueChange?.(event.target.checked)}
    />
  ),
}));
vi.mock("@/contexts/toast-api-context", () => ({
  useToast: () => ({ show: vi.fn(), error: vi.fn() }),
  useOptionalToast: () => null,
  ToastApiProvider: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("@/contexts/toast-context", () => ({
  useToast: () => ({ show: vi.fn(), error: vi.fn() }),
  useOptionalToast: () => null,
  ToastProvider: ({ children }: { children: React.ReactNode }) => children,
  ToastApiProvider: ({ children }: { children: React.ReactNode }) => children,
}));
const fixture = vi.hoisted(() => ({
  installation: {
    installationId: "order-preview",
    environments: [
      { kind: "host", serverId: "demo-host", endpoint: "host.example.test", useTls: true },
    ],
  },
  client: null as unknown,
}));
vi.mock("@/hooks/use-action-error", () => ({
  useReportActionError: () => () => undefined,
  useResetOnReconnect: () => undefined,
}));
vi.mock("@/screens/settings/use-provider-detection", () => ({
  useProviderDetection: () => [],
  useSignInSources: () => [],
}));
vi.mock("@/screens/settings/automatic-primary", () => ({
  PrimaryConnectionSection: () => null,
  AutomaticEligibilityRow: () => null,
}));
vi.mock("@/execution-installation/primary-connection", () => ({
  AUTOMATIC_PRIMARY: "automatic",
  PrimaryConnectionUnavailableError: class extends Error {},
  canMakePrimary: () => false,
  confirmAutomaticPrimary: async () => false,
  primaryConnectionUpdate: () => ({}),
  primaryConnectionAvailability: () => null,
  recordPrimaryConnection: async () => undefined,
  useAutomaticPrimary: () => ({ supported: false }),
  confirmDisablePrimary: async () => false,
  confirmPrimaryConnection: async () => false,
  isPrimaryConnection: () => false,
  usePrimaryConnection: () => ({
    primary: null,
    loaded: true,
    automatic: { supported: false },
    choose: vi.fn(),
  }),
}));
vi.mock("@/execution-installation/owner-access", () => ({
  OwnerAccessSourceContext: {},
  useOwnerAccess: () => ({ status: "unlocked" }),
}));
vi.mock("@/execution-installation/policy", () => ({
  readExecutionInstallation: () => fixture.installation,
  readRetiredExecutionEnvironmentId: () => null,
  findInstallationEnvironment: (_installation: unknown, serverId: string) =>
    fixture.installation.environments.find((item) => item.serverId === serverId) ?? null,
  installationDefaultServerId: () => "demo-host",
  installationHostServerId: () => "demo-host",
  installationHasDev: () => false,
  installationEnvironmentKinds: () => ["host"],
  allowBrowserAutomation: () => false,
  allowClientPlugins: () => false,
}));
vi.mock("@/runtime/host-features", () => ({
  useHostFeature: (serverId: string, feature: string) =>
    serverId === "demo-host" && feature === "accountOrderStatus",
  useHostFeatureMap: (_serverIds: readonly string[], feature: string) =>
    feature === "pluginSettings" ? PLUGIN_SETTINGS_HOSTS : NO_HOSTS,
  useHostFeatureAvailabilityMap: () => new Map(),
  useHostProjectsRootMap: () => new Map(),
  hostSupportsFeature: () => false,
  selectHostFeature: () => false,
  effectiveHostFeatures: () => undefined,
  hostSupportsEffectiveFeature: () => false,
  selectEffectiveHostFeature: () => false,
  useEffectiveHostFeatureMap: () => new Map(),
}));
vi.mock("@/hooks/use-providers-snapshot", () => {
  const entries = [
    {
      provider: "claude",
      status: "ready",
      enabled: true,
      label: "Claude",
      models: [{ provider: "claude", id: "fable-5.2", label: "Fable 5.2" }],
      modes: [{ id: "bypassPermissions", label: "full access" }],
    },
    {
      provider: "codex",
      status: "ready",
      enabled: true,
      label: "Codex",
      models: [{ provider: "codex", id: "astra", label: "Astra" }],
      modes: [{ id: "full-access", label: "full access" }],
    },
  ];
  return {
    useProvidersSnapshot: () => ({ entries, isLoading: false }),
    fetchProvidersSnapshot: vi.fn(),
    prefetchProvidersSnapshot: vi.fn(),
    refreshAndApplyProvidersSnapshot: vi.fn(),
    providersSnapshotQueryKey: (serverId: string) => ["providers", serverId],
    providersSnapshotQueryRoot: () => ["providers"],
    selectorOpenRefetchDecision: () => "refetch-stale",
  };
});
vi.mock("@/hooks/use-daemon-config", () => ({
  useDaemonConfig: () => ({ config: null, isLoading: false, patchConfig: vi.fn() }),
}));
vi.mock("@/runtime/host-runtime", () => ({
  useHostRuntimeIsConnected: (serverId: string) => serverId === "demo-host",
  useHostRuntimeClient: (serverId: string) => (serverId === "demo-host" ? fixture.client : null),
  useHostRuntimeSnapshot: () => null,
  useHostRuntimeLastError: () => null,
  useHostRuntimeConnectionStatus: () => "connected",
  useHostRuntimeConnectionStatuses: () => new Map(),
  useHostRuntimeAgentDirectoryStatus: () => "ready",
  useHostRuntimeIsDirectoryLoading: () => false,
  useHostRegistryLoaded: () => true,
  // One connected Host: panes that need an environment (Providers, Profiles) are available.
  useHosts: () => HOSTS,
  useHostConfirmation: () => null,
  useHostMutations: () => ({}),
  // The installation panel reads the registered hosts to know its connections are set up.
  // A forgiving store: the installation panel reads the registered hosts; other panes on the
  // page only subscribe and read versions, which a quiet store answers.
  getHostRuntimeStore: () =>
    new Proxy(
      {},
      {
        get: (_target, key) => {
          if (key === "getHosts") return () => HOSTS;
          if (key === "getVersion") return () => 0;
          if (typeof key === "string" && /^(subscribe|on|acquire)/.test(key))
            return () => () => undefined;
          return () => undefined;
        },
      },
    ),
  getHostRuntimeConnectionStatusSince: () => null,
  hasConfiguredLocalDaemonOverride: () => false,
  isHostRuntimeConnected: () => true,
  isHostRuntimeDirectoryLoading: () => false,
  useHostRegistryStatus: () => "ready",
  readInitialDaemonConnectionHint: () => undefined,
  HostRuntimeController: class {
    readonly fixture = true;
  },
  HostRuntimeStore: class {
    readonly fixture = true;
  },
  __private__: {},
}));
vi.mock("@/provider-usage/use-provider-usage", () => ({
  PROVIDER_USAGE_STALE_TIME_MS: 0,
  providerUsageQueryKey: (serverId: string) => ["providerUsage", serverId],
  forceRefreshProviderUsage: vi.fn(),
  useForceProviderUsageRefresh: () => vi.fn(),
  useProviderUsage: () => ({
    view: { kind: "ready", payload: { providers: [] }, isRefreshing: false },
    canFetch: false,
    refresh: vi.fn(),
  }),
}));

import { Dimensions } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import {
  profileModels,
  withProfileModels,
  type ProfileLibrary,
} from "@getpaseo/protocol/agent-profile";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { pluginRegistry } from "@/plugins/registry";
import { buildPluginSettingsRoute } from "@/plugins/settings/routes";
import type { InstalledPlugin } from "@/plugins/types";
import SettingsScreen from "@/screens/settings-screen";
import type { SettingsView } from "@/navigation/settings-navigation";
import { AddHostProvider } from "@/hosts/add-host";

const uuid = (n: number) => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;

function account(
  n: number,
  providerType: string,
  local: string,
  label: string,
  order: number,
): InstallationProvider {
  return {
    id: `account/${uuid(n)}`,
    providerType,
    accountId: uuid(n),
    bindings: { "demo-host": local },
    policy: { label, enabled: true, order },
  };
}

const settings: InstallationSettings = {
  providerDefinitions: [
    account(1, "claude", "claude-work", "Anthropic Work", 0),
    account(2, "codex", "codex-work", "OpenAI Work", 1),
  ],
  mcp: { injectIntoAgents: false },
  appendSystemPrompt: "",
  autoArchiveAfterMerge: false,
  enableTerminalAgentHooks: false,
  metadataGeneration: { providers: [] },
  pluginsEnabled: false,
  terminalProfiles: [],
  resourceExclusions: {},
};

/** Invented profiles: Planner tries Claude, then Codex. */
function seed(): ProfileLibrary {
  return {
    version: 2,
    profiles: [
      withProfileModels(
        { id: "shared-profile/claude/planner", name: "Planner", provider: "claude" },
        [
          { provider: "claude", model: "fable-5.2", thinkingOptionId: "high" },
          { provider: "codex", model: "astra", thinkingOptionId: "max" },
        ],
      ),
      withProfileModels(
        { id: "shared-profile/claude/deep-work", name: "Deep work", provider: "claude" },
        [{ provider: "claude", model: "fable-5.2", thinkingOptionId: "high" }],
      ),
      withProfileModels(
        { id: "shared-profile/codex/fast-worker", name: "Fast worker", provider: "codex" },
        [{ provider: "codex", model: "astra", thinkingOptionId: "high" }],
      ),
    ],
    defaultProfileId: "shared-profile/claude/deep-work",
    aliases: {},
  };
}

const coordinator = {
  library: seed(),
  revision: 3,
  librarySaves: 0,
  groupSaves: 0,
};

/** The per-provider groups older readers see: each profile filed under its id's provider, as its model for that provider. */
function groups(library: ProfileLibrary) {
  const providers: Record<string, unknown> = {};
  for (const type of ["claude", "codex"]) {
    const workflows = library.profiles
      .filter((profile) => profile.id.startsWith(`shared-profile/${type}/`))
      .map((profile) => {
        const entry = profileModels(profile).find((model) => model.provider === type)!;
        return {
          id: profile.id.slice(`shared-profile/${type}/`.length),
          name: profile.name,
          provider: type,
          model: entry.model,
          thinkingOptionId: entry.thinkingOptionId,
        };
      });
    const defaultWorkflow = library.defaultProfileId?.startsWith(`shared-profile/${type}/`)
      ? library.defaultProfileId.slice(`shared-profile/${type}/`.length)
      : null;
    providers[type] = {
      defaults: {},
      preferredModels: [],
      preferredThinkingOptions: [],
      workflows,
      defaultWorkflowId: defaultWorkflow,
    };
  }
  return providers;
}

function profilesSnapshot() {
  return {
    version: 1,
    revision: coordinator.revision,
    sources: {},
    providers: groups(coordinator.library),
    profileLibrary: coordinator.library,
  };
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.href : input.url;
}

/** The coordinator's owner routes. */
function fakeOwnerRoutes(realFetch: typeof fetch): typeof fetch {
  return async (input, options) => {
    const url = requestUrl(input);
    if (!url.includes("/api/installation/owner/")) return realFetch(input, options);
    const route = url.slice(url.indexOf("/api/installation/owner/") + 24);
    if (route === "settings/read")
      return Response.json({ version: 1, revision: 9, settings, sources: {} });
    if (route === "profiles/read") return Response.json(profilesSnapshot());
    if (route === "profiles/library") {
      const body = JSON.parse(String(options?.body)) as {
        expectedRevision: number;
        library: ProfileLibrary;
      };
      if (body.expectedRevision !== coordinator.revision)
        return Response.json({ error: "changed" }, { status: 409 });
      coordinator.library = body.library;
      coordinator.revision += 1;
      coordinator.librarySaves += 1;
      return Response.json(profilesSnapshot());
    }
    if (route === "profiles") {
      // The per-provider editor's save: counted, so the test can show none happens.
      coordinator.groupSaves += 1;
      return Response.json(profilesSnapshot());
    }
    if (route.startsWith("provider-secrets")) return Response.json({ definitions: [] });
    return Response.json({}, { status: 404 });
  };
}

const CAPTURES = ".vitest-screenshots/profiles-on-installation";

let unmount: (() => void) | undefined;
afterEach(() => {
  unmount?.();
  unmount = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  routes.router.push.mockClear();
});

async function openSettings(
  section: "profiles" | "providers" | "tools" | "skills",
  width: number,
  height: number,
  settingId: string | null = null,
) {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", fakeOwnerRoutes(fetch));
  await i18n.changeLanguage("en");
  await page.viewport(width, height);
  await expect.poll(() => window.innerWidth).toBe(width);
  window.dispatchEvent(new Event("resize"));
  await expect.poll(() => Dimensions.get("window").width).toBe(width);
  const address = settingId ? `${section}?setting=${settingId}` : section;
  window.history.replaceState(null, "", `/settings/${address}`);
  const element = document.createElement("div");
  element.style.height = `${height}px`;
  element.style.display = "flex";
  document.body.appendChild(element);
  const root = createRoot(element);
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const show = (next: SettingsView, nextSettingId: string | null) =>
    root.render(
      <SafeAreaProvider
        initialMetrics={{
          frame: { x: 0, y: 0, width, height },
          insets: { top: 0, left: 0, right: 0, bottom: 0 },
        }}
      >
        <QueryClientProvider client={cache}>
          <AddHostProvider>
            <SettingsScreen view={next} settingId={nextSettingId} />
          </AddHostProvider>
        </QueryClientProvider>
      </SafeAreaProvider>,
    );
  await act(async () => show({ kind: "section", section }, settingId));
  unmount = () => {
    act(() => root.unmount());
    cache.clear();
    element.remove();
  };
  return { show };
}

const pageBack = () =>
  page.getByTestId("screen-header").getByRole("button", { name: "Back", exact: true });

function resetCoordinator() {
  coordinator.library = seed();
  coordinator.revision = 3;
  coordinator.librarySaves = 0;
  coordinator.groupSaves = 0;
}

test("Settings › Profiles on an installation opens the one-list editor; add a model and reorder", async () => {
  resetCoordinator();
  await openSettings("profiles", 1280, 900);
  await expect.element(page.getByTestId("profile-library")).toBeVisible();
  await expect.element(page.getByTestId("profile-library-editor")).toBeVisible();
  await page.screenshot({ path: `${CAPTURES}-1-desktop-profiles.png` });

  // Deep work gets a second model, Codex Astra, and then tries Astra first.
  await page.getByTestId("profile-library-row-shared-profile/claude/deep-work").click();
  await page.getByTestId("profile-library-add-model").click();
  await page.getByTestId("flow-provider-codex").click();
  await expect.element(page.getByTestId("flow-model-astra")).toBeVisible();
  await page.screenshot({ path: `${CAPTURES}-2-desktop-new-model.png` });
  await page.getByTestId("flow-model-astra").click();
  await page.getByTestId("flow-model-done").click();
  await expect.element(page.getByTestId("profile-model-1")).toBeVisible();
  await page.getByTestId("profile-model-1-move").click();
  await page.getByTestId("profile-model-1-up").click();
  await page.getByTestId("profile-library-save").click();
  await expect.poll(() => coordinator.librarySaves).toBe(1);
  const deepWork = coordinator.library.profiles.find(
    (profile) => profile.id === "shared-profile/claude/deep-work",
  )!;
  expect(profileModels(deepWork).map((entry) => entry.provider)).toEqual(["codex", "claude"]);
  expect(profileModels(deepWork)[0]?.model).toBe("astra");
  expect(profileModels(deepWork)[1]?.model).toBe("fable-5.2");
  await page.screenshot({ path: `${CAPTURES}-3-desktop-two-models.png` });
});

test("settings search finds Profiles on an installation and opens the editor", async () => {
  resetCoordinator();
  await openSettings("providers", 1280, 900);
  await page.getByTestId("settings-search-input").fill("profiles");
  const results = page.getByTestId("settings-search-results");
  await expect.element(results.getByText("Profiles", { exact: true }).first()).toBeVisible();
  // The old per-provider editor's rows are not offered here: they are in Providers.
  await page.getByTestId("settings-search-input").fill("older copies");
  await expect.element(results.getByText("Older copies", { exact: true })).not.toBeInTheDocument();
  await page.getByTestId("settings-search-input").fill("profiles");
  await results.getByText("Profiles", { exact: true }).first().click();
  await expect.element(page.getByTestId("profile-library-editor")).toBeVisible();
});

test("a Libraries row shown by a search opens its page and clears the search", async () => {
  resetCoordinator();
  await openSettings("profiles", 1280, 900);
  const search = page.getByTestId("settings-search-input");
  await search.fill("plugins");
  await page.getByTestId("settings-tools-open-plugins").click();
  await expect.element(page.getByTestId("settings-tools-drillin-plugins")).toBeVisible();
  await expect.element(search).toHaveValue("");
  // Back goes to Tools & Skills, not to the page the search was opened on.
  await pageBack().click();
  await expect.element(page.getByTestId("settings-tools-drillin-plugins")).not.toBeInTheDocument();
  await expect.element(page.getByTestId("settings-tools-libraries")).toBeVisible();
});

test("addresses open and leave the pages behind Tools & Skills", async () => {
  resetCoordinator();
  const skills = page.getByTestId("settings-tools-drillin-skills");
  const plugins = page.getByTestId("settings-tools-drillin-plugins");

  // A link to one setting on the Plugins page; Back must not leave an address that reopens it.
  await openSettings("tools", 1280, 900, "plugins.enable");
  await expect.element(plugins).toBeVisible();
  await pageBack().click();
  await expect.element(plugins).not.toBeInTheDocument();
  expect(window.location.pathname + window.location.search).toBe("/settings/tools");
  unmount?.();

  const { show } = await openSettings("skills", 1280, 900);
  await expect.element(skills).toBeVisible();
  await pageBack().click();
  await expect.element(skills).not.toBeInTheDocument();
  expect(window.location.pathname).toBe("/settings/tools");

  // Another address closes a page opened by hand.
  await page.getByTestId("settings-tools-open-skills").click();
  await expect.element(skills).toBeVisible();
  await act(async () => show({ kind: "section", section: "profiles" }, null));
  await expect.element(skills).not.toBeInTheDocument();
  await expect.element(page.getByTestId("profile-library")).toBeVisible();
});

test("settings search finds a plugin's settings screen and opens it", async () => {
  resetCoordinator();
  const i18nRuntime = new PluginTranslationRuntime({
    getLocale: () => "en",
    subscribe: () => () => {},
  });
  const plugins = [
    {
      serverId: "demo-host",
      id: "sample-provider",
      locale: "en",
      i18n: i18nRuntime,
      settingsScreens: [
        { id: "filters", title: "Feed filters", icon: "Search", Component: () => null },
      ],
      surfaces: [],
      sidebarItems: { header: [], footer: [] },
      legacySidebarItems: [],
      workspacePanels: [],
      commandCenterItems: [],
      attachmentSources: [],
      clientSlashCommands: [],
      filePanels: [],
      timelineRenderers: [],
      timelineTransformers: [],
      themes: [],
    } as unknown as InstalledPlugin,
  ];
  vi.spyOn(pluginRegistry, "getSnapshot").mockReturnValue(plugins);
  await openSettings("providers", 1280, 900);
  await page.getByTestId("settings-search-input").fill("feed filters");
  await page
    .getByTestId("settings-search-results")
    .getByText("Feed filters", { exact: true })
    .click();
  expect(routes.router.push).toHaveBeenCalledWith(
    buildPluginSettingsRoute("demo-host", "sample-provider", "filters"),
  );
  i18nRuntime.dispose();
});

test("the provider page points to Profiles and cannot save a profile", async () => {
  resetCoordinator();
  await openSettings("providers", 1280, 900);
  await page.getByTestId("provider-family-open-claude").click();
  await expect.element(page.getByTestId("shared-provider-profiles")).toBeVisible();
  // One line says profiles use the provider, with no way to edit, add, reorder or delete here.
  await expect.element(page.getByTestId("shared-provider-profiles-line")).toBeVisible();
  expect(page.getByTestId("shared-provider-add-profile").query()).toBeNull();
  // None of the per-provider editor's rows (edit, reorder, delete, make default) are here.
  expect(document.querySelector('[data-testid^="agent-profile-row-"]')).toBeNull();
  await page.screenshot({ path: `${CAPTURES}-4-desktop-provider.png` });
  await page.getByTestId("shared-provider-edit-in-profiles").click();
  expect(routes.router.push).toHaveBeenCalledWith("/settings/profiles");
  expect(coordinator.groupSaves).toBe(0);
  expect(profileModels(coordinator.library.profiles[0]!)).toHaveLength(2);
});

test("phone: Settings › Profiles and a provider's read-only profiles", async () => {
  resetCoordinator();
  await openSettings("profiles", 390, 844);
  await expect.element(page.getByTestId("profile-library-list")).toBeVisible();
  await page.screenshot({ path: `${CAPTURES}-5-phone-profiles.png` });
  await page.getByTestId("profile-library-row-shared-profile/claude/planner").click();
  await expect.element(page.getByTestId("profile-library-editor")).toBeVisible();
  await page.screenshot({ path: `${CAPTURES}-6-phone-planner.png` });
  unmount?.();
  unmount = undefined;
  await openSettings("providers", 390, 844);
  await page.getByTestId("provider-family-open-claude").click();
  await expect.element(page.getByTestId("shared-provider-profiles")).toBeVisible();
  await page.screenshot({ path: `${CAPTURES}-7-phone-provider.png` });
});

test("an empty list: Add profile creates the first profile, which becomes the default", async () => {
  resetCoordinator();
  coordinator.library = { version: 2, profiles: [], defaultProfileId: null, aliases: {} };
  await openSettings("profiles", 1280, 900);
  await expect.element(page.getByTestId("profile-library-add-profile")).toBeVisible();
  await page.getByTestId("profile-library-add-profile").click();
  await page.getByTestId("flow-name").fill("Reviewer");
  await page.getByTestId("profile-library-add-model").click();
  await page.getByTestId("flow-provider-claude").click();
  await expect.element(page.getByTestId("flow-model-astra")).not.toBeInTheDocument();
  await page.getByTestId("flow-model-fable-5.2").click();
  await page.getByTestId("flow-model-done").click();
  await page.getByTestId("profile-library-save").click();
  await expect.poll(() => coordinator.librarySaves).toBe(1);
  const created = coordinator.library.profiles[0]!;
  expect(created).toMatchObject({ name: "Reviewer", provider: "claude" });
  expect(created.id.startsWith("shared-profile/claude/")).toBe(true);
  // Every stored model belongs to the profile's own provider and its catalog.
  expect(profileModels(created)).toEqual([
    expect.objectContaining({ provider: "claude", model: "fable-5.2" }),
  ]);
  expect(coordinator.library.defaultProfileId).toBe(created.id);
  await expect.element(page.getByTestId("profile-library-editor")).toBeVisible();
});

test("deleting an unreferenced profile from the list after confirming", async () => {
  resetCoordinator();
  vi.stubGlobal("confirm", () => true);
  await openSettings("profiles", 1280, 900);
  await page.getByTestId("profile-library-row-shared-profile/codex/fast-worker-delete").click();
  await expect.poll(() => coordinator.librarySaves).toBe(1);
  expect(coordinator.library.profiles.map((profile) => profile.id)).toEqual([
    "shared-profile/claude/planner",
    "shared-profile/claude/deep-work",
  ]);
  await expect
    .element(page.getByTestId("profile-library-row-shared-profile/codex/fast-worker"))
    .not.toBeInTheDocument();
});

test("the only remaining profile cannot be deleted", async () => {
  resetCoordinator();
  coordinator.library = {
    ...seed(),
    profiles: seed().profiles.filter((profile) => profile.id === "shared-profile/claude/deep-work"),
  };
  vi.stubGlobal("confirm", () => true);
  await openSettings("profiles", 1280, 900);
  await expect
    .element(page.getByTestId("profile-library-row-shared-profile/claude/deep-work-delete"))
    .toBeDisabled();
  expect(coordinator.librarySaves).toBe(0);
  expect(coordinator.library.profiles.map((profile) => profile.id)).toEqual([
    "shared-profile/claude/deep-work",
  ]);
});
