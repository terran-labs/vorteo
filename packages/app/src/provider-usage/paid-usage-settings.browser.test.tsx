/* oxlint-disable react-perf/jsx-no-new-object-as-prop, react-perf/jsx-no-new-function-as-prop -- The walkthrough fixture lays out its page and mocks inline; nothing here is a rendered product path. */
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import type { InstallationProvider } from "@getpaseo/protocol/installation-provider";
import type {
  InstallationSettings,
  InstallationSettingsUpdate,
} from "@getpaseo/protocol/installation-settings";
import {
  PluginSettingsEntriesContext,
  type pluginSettingsEntries,
} from "@/screens/settings/plugin-settings-entries";
import { SharedProvidersPage } from "@/screens/settings/shared-providers-page";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import type { ToastApi } from "@/components/toast-host";
import { i18n } from "@/i18n/i18next";
import { useSessionStore } from "@/stores/session-store";
import type { ProviderLoginState } from "@getpaseo/protocol/provider-login";
import type { ProviderUsage } from "@getpaseo/protocol/messages";

// "When a plan runs out" on the real Settings › Accounts page: Keep going, Wait and Per account.
// The coordinator and the host's usage readings are fakes over synthetic accounts (no real
// account is read or used); module mocks are whole replacements, never partial.

vi.mock("expo-router", () => ({
  router: { push: vi.fn(), replace: vi.fn(), navigate: vi.fn(), back: vi.fn() },
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), navigate: vi.fn(), back: vi.fn() }),
  usePathname: () => "/settings/accounts",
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
vi.mock("@/contexts/toast-context", () => ({
  useToast: () => ({ show: vi.fn(), error: vi.fn() }),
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
  readings: [] as unknown[],
  catalog: undefined as unknown[] | undefined,
  detection: [] as import("@/screens/settings/shared-providers-model").ProviderDetectionSource[],
  refresh: vi.fn(async (_providers?: string[]) => undefined),
  detectionListeners: new Set<() => void>(),
}));
vi.mock("@/hooks/use-action-error", () => ({
  useReportActionError: () => () => undefined,
  useResetOnReconnect: () => undefined,
}));
vi.mock("@/screens/settings/use-provider-detection", async () => {
  const { useSyncExternalStore } = await import("react");
  function subscribe(listener: () => void) {
    fixture.detectionListeners.add(listener);
    return () => fixture.detectionListeners.delete(listener);
  }
  return {
    useProviderDetection: () => useSyncExternalStore(subscribe, () => fixture.detection),
    useSignInSources: () => [],
  };
});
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
  useHostFeatureMap: () => new Map(),
  useHostFeatureAvailabilityMap: () => new Map(),
  useHostProjectsRootMap: () => new Map(),
  hostSupportsFeature: () => false,
  selectHostFeature: () => false,
  effectiveHostFeatures: () => undefined,
  hostSupportsEffectiveFeature: () => false,
  selectEffectiveHostFeature: () => false,
  useEffectiveHostFeatureMap: () => new Map(),
}));
vi.mock("@/hooks/use-providers-snapshot", async () => {
  const { useSyncExternalStore } = await import("react");
  function subscribe(listener: () => void) {
    fixture.detectionListeners.add(listener);
    return () => fixture.detectionListeners.delete(listener);
  }
  return {
    useProvidersSnapshot: () => ({
      entries: useSyncExternalStore(subscribe, () => fixture.catalog),
      refresh: fixture.refresh,
    }),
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
  useHosts: () => [],
  useHostConfirmation: () => null,
  useHostMutations: () => ({}),
  getHostRuntimeStore: () => ({}),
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
  useProviderUsage: (serverId: string) => ({
    view: {
      kind: "ready",
      payload: { providers: serverId === "demo-host" ? fixture.readings : [] },
      isRefreshing: false,
    },
    canFetch: true,
    refresh: vi.fn(),
  }),
}));

const now = Date.now();
const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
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

const ANTHROPIC_1 = account(1, "claude", "claude-1", "Anthropic 1 mbs", 0);
const OPENAI_1 = account(2, "codex", "codex-1", "OpenAI 1 mbs", 1);
const ANTHROPIC_2 = account(3, "claude", "claude-2", "Anthropic 2 eg", 0);
const OPENAI_2 = account(4, "codex", "codex-2", "OpenAI 2 mb35", 1);
const GOOGLE_1 = account(5, "antigravity", "antigravity-1", "Google 1", 2);
const LITELLM: InstallationProvider = {
  id: `managed/${uuid(6)}`,
  providerType: "codex",
  accountSetup: {
    provider: "gateway",
    creationId: uuid(6),
    address: "https://litellm.example.test",
  },
  bindings: { "demo-host": `gateway-account-${uuid(6)}` },
  policy: { label: "LiteLLM", enabled: true, order: 3 },
};

function reading(providerId: string, extra: Partial<ProviderUsage>): ProviderUsage {
  return {
    providerId,
    displayName: providerId,
    status: "available",
    fetchedAt: at(-1),
    windows: [{ id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: at(600) }],
    ...extra,
  } as ProviderUsage;
}

// Synthetic readings: OpenAI 1 holds credits, OpenAI 2 has none left; Anthropic 1 has extra usage
// on, Anthropic 2 (Pro) has it off; Google reports no paid mode; the gateway has no reading.
fixture.readings = [
  reading("codex-1", {
    balances: [{ id: "credits", label: "Credits", unit: "credits", remaining: 12 }],
  }),
  reading("codex-2", {
    balances: [{ id: "credits", label: "Credits", unit: "credits", remaining: 0 }],
  }),
  reading("claude-1", {
    planLabel: "Max 20x",
    details: [{ id: "extra_usage", label: "Extra usage", value: "Enabled" }],
  }),
  reading("claude-2", {
    planLabel: "Pro",
    details: [{ id: "extra_usage", label: "Extra usage", value: "Disabled" }],
  }),
  reading("antigravity-1", {}),
];

const BASE: InstallationSettings = {
  providerDefinitions: [ANTHROPIC_1, OPENAI_1, ANTHROPIC_2, OPENAI_2, GOOGLE_1, LITELLM],
  mcp: { injectIntoAgents: false },
  appendSystemPrompt: "",
  autoArchiveAfterMerge: false,
  enableTerminalAgentHooks: false,
  metadataGeneration: { providers: [] },
  pluginsEnabled: false,
  terminalProfiles: [],
  resourceExclusions: {},
  accountOrderMoves: { enabled: false, afterLast: "wait" },
};
let settings: InstallationSettings = BASE;
let revision = 7;
/** False: the coordinator predates the setting and never sends it, whatever the app asks. */
let coordinatorKnowsPaidUsage = true;
const writes: InstallationSettingsUpdate[] = [];

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.href : input.url;
}

/** The coordinator's owner routes, as server.ts filters them by the request header. */
function fakeOwnerRoutes(realFetch: typeof fetch): typeof fetch {
  return async (input, options) => {
    const url = requestUrl(input);
    if (!url.includes("/api/installation/owner/")) return realFetch(input, options);
    const route = url.slice(url.indexOf("/api/installation/owner/") + 24);
    if (route === "settings" || route === "settings/read") {
      const asks = new Headers(options?.headers).get("X-Vorteo-Paid-Usage") === "1";
      expect(asks).toBe(true);
      if (route === "settings") {
        const update = JSON.parse(String(options?.body)) as InstallationSettingsUpdate;
        expect(update.expectedRevision).toBe(revision);
        writes.push(update);
        settings = { ...settings, ...update.settings };
        revision++;
      }
      const sent = { ...settings };
      if (coordinatorKnowsPaidUsage) sent.paidUsage ??= { mode: "wait", accounts: {} };
      else delete sent.paidUsage;
      return Response.json({ version: 1, revision, settings: sent, sources: {} });
    }
    if (route.startsWith("provider-secrets")) return Response.json({ definitions: [] });
    return new Response(null, { status: 404 });
  };
}

// Copied to the work folder's paid-usage-captures after the run (Vite writes only inside the repo).
const captures = ".vitest-screenshots/paid-usage";
const toasts: ToastApi = {
  show: () => () => {},
  copied: () => {},
  error: () => {},
};
const query = (id: string) => page.getByTestId(id).query();
const rowOf = (entry: InstallationProvider) => `settings-paid-usage-row-${entry.id}`;

async function mount(screens: ReturnType<typeof pluginSettingsEntries> = []) {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const root = createRoot(element);
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  await act(async () =>
    root.render(
      <QueryClientProvider client={cache}>
        <main style={{ padding: "12px", fontFamily: "system-ui" }}>
          <ToastApiProvider api={toasts}>
            <PluginSettingsEntriesContext.Provider value={screens}>
              <SharedProvidersPage />
            </PluginSettingsEntriesContext.Provider>
          </ToastApiProvider>
        </main>
      </QueryClientProvider>,
    ),
  );
  return () => {
    act(() => root.unmount());
    cache.clear();
    element.remove();
  };
}

test("When a plan runs out: Wait by default, then Keep going, Per account and explicit account choices", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("fetch", fakeOwnerRoutes(fetch));
  settings = BASE;
  coordinatorKnowsPaidUsage = true;
  writes.length = 0;
  await i18n.changeLanguage("en");
  // Phone width.
  await page.viewport(390, 844);
  const unmount = await mount();
  try {
    // 1. Nothing chosen yet: Wait (no account spends credits or extra usage by itself).
    await expect.element(page.getByTestId("settings-paid-usage")).toBeVisible();
    await expect
      .element(page.getByTestId("settings-paid-usage-hint"))
      .toHaveTextContent(
        "Default: accounts wait for their plan to reset unless you pick one yourself.",
      );
    expect(query("settings-paid-usage-wait")?.getAttribute("aria-checked")).toBe("true");
    for (const entry of [OPENAI_1, ANTHROPIC_1, OPENAI_2, ANTHROPIC_2, GOOGLE_1, LITELLM])
      expect(query(rowOf(entry))).toBeNull();
    await page.screenshot({ path: `${captures}/1-wait-default.png` });

    // 2. Keep going: one line says Claude extra usage is billed; no per-account choices.
    await page.getByTestId("settings-paid-usage-keep-going").click();
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0]!.settings.paidUsage).toEqual({ mode: "keep-going", accounts: {} });
    await expect
      .element(page.getByTestId("settings-paid-usage-hint"))
      .toHaveTextContent("Includes Claude extra usage, which is billed.");
    expect(query(rowOf(OPENAI_1))).toBeNull();
    expect(query(rowOf(ANTHROPIC_1))).toBeNull();
    await page.screenshot({ path: `${captures}/2-keep-going.png` });

    // 3. Per account: only readable accounts show a choice, and BOTH OpenAI 1 and Anthropic 1
    // default to "Only if I pick" until the owner explicitly opts an account in.
    await page.getByTestId("settings-paid-usage-per-account").click();
    await expect.poll(() => writes.length).toBe(2);
    expect(writes[1]!.settings.paidUsage).toEqual({ mode: "per-account", accounts: {} });
    await expect.element(page.getByTestId(rowOf(OPENAI_1))).toBeVisible();
    expect(query(rowOf(ANTHROPIC_1))).not.toBeNull();
    for (const none of [OPENAI_2, ANTHROPIC_2, GOOGLE_1, LITELLM])
      expect(query(rowOf(none))).toBeNull();
    expect(query(`settings-paid-usage-use-${OPENAI_1.id}`)?.textContent).toBe("Use credits");
    expect(query(`settings-paid-usage-use-${ANTHROPIC_1.id}`)?.textContent).toBe("Use extra usage");
    expect(query(`settings-paid-usage-pick-${OPENAI_1.id}`)?.getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(query(`settings-paid-usage-pick-${ANTHROPIC_1.id}`)?.getAttribute("aria-checked")).toBe(
      "true",
    );
    await expect
      .element(page.getByTestId("settings-paid-usage-hint"))
      .toHaveTextContent("Accounts default to Only if I pick until you allow spending.");
    await page.screenshot({ path: `${captures}/3-per-account-default-pick.png` });

    // 4. Opting Anthropic 1 into Use extra usage saves under its definition id.
    await page.getByTestId(`settings-paid-usage-use-${ANTHROPIC_1.id}`).click();
    await expect.poll(() => writes.length).toBe(3);
    expect(writes[2]!.settings.paidUsage).toEqual({
      mode: "per-account",
      accounts: { [ANTHROPIC_1.id]: "use" },
    });
    await expect
      .poll(() => query(`settings-paid-usage-use-${ANTHROPIC_1.id}`)?.getAttribute("aria-checked"))
      .toBe("true");
    await page.screenshot({ path: `${captures}/4-per-account-chosen.png` });

    // 5. Switching back to Wait preserves accounts map / clears active spending.
    await page.getByTestId("settings-paid-usage-wait").click();
    await expect.poll(() => writes.length).toBe(4);
    expect(writes[3]!.settings.paidUsage?.mode).toBe("wait");
    await expect.poll(() => query(rowOf(OPENAI_1))).toBeNull();
  } finally {
    unmount();
    vi.unstubAllGlobals();
  }
}, 60000);

test("a coordinator from before the setting: no block, and nothing it could not keep", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("fetch", fakeOwnerRoutes(fetch));
  settings = BASE;
  coordinatorKnowsPaidUsage = false;
  writes.length = 0;
  await i18n.changeLanguage("en");
  await page.viewport(390, 844);
  const unmount = await mount();
  try {
    await expect.element(page.getByTestId("shared-providers")).toBeVisible();
    expect(query("settings-paid-usage")).toBeNull();
    expect(writes).toEqual([]);
  } finally {
    unmount();
    vi.unstubAllGlobals();
  }
}, 60000);

test("an installed provider is added before sign-in and its own settings become accessible", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("fetch", fakeOwnerRoutes(fetch));
  await i18n.changeLanguage("en");
  const grok = {
    id: "plugin/grok-provider/grok",
    providerType: "grok",
    policy: { label: "Grok" },
    bindings: { "demo-host": "grok" },
  };
  const pluginRow: ReturnType<typeof pluginSettingsEntries>[number] = {
    id: "plugin:demo-host:grok-provider:x-search",
    providerId: "grok",
    serverId: "demo-host",
    pane: "accounts.providers",
    section: "accounts",
    scope: "environment",
    context: [],
    label: "X search",
    breadcrumb: "Grok",
    open: vi.fn(),
  };
  try {
    settings = {
      ...BASE,
      providerDefinitions: [
        account(1, "claude", "claude-1", "Redwood Homes", 0),
        account(2, "codex", "codex-1", "Redwood Homes", 1),
        {
          id: "environment/host/pi",
          providerType: "pi",
          policy: {},
          bindings: { "demo-host": "pi" },
        },
        grok,
      ],
    };
    writes.length = 0;
    coordinatorKnowsPaidUsage = true;
    fixture.detection = [
      {
        serverId: "demo-host",
        kind: "host",
        entries: [
          { provider: "claude-1", status: "ready" },
          { provider: "codex-1", status: "ready" },
          { provider: "pi", status: "unavailable", detected: "missing" },
          { provider: "grok", status: "unavailable", detected: "signed-out" },
        ],
      },
    ];
    await page.viewport(1280, 844);
    const unmount = await mount([pluginRow]);
    try {
      await expect.element(page.getByTestId("provider-family-claude")).toBeVisible();
      expect(query("provider-family-grok")).toBeNull();

      await page.getByTestId("shared-providers-add").click();
      await expect.element(page.getByTestId("provider-add-sheet-scroll")).toBeVisible();
      await expect.element(page.getByTestId("provider-family-pi")).toBeVisible();
      expect(query(pluginRow.id)).toBeNull();

      const add = page.getByTestId("provider-add-grok");
      await expect.element(add).toBeVisible();
      expect(
        query("provider-add-grok")!.compareDocumentPosition(query("provider-family-pi")!) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      await add.click();
      await expect.poll(() => writes.length).toBe(1);
      expect(
        writes[0]?.settings.providerDefinitions?.find((entry) => entry.id === grok.id),
      ).toEqual({ ...grok, policy: { ...grok.policy, enabled: true } });
      await expect.poll(() => query("provider-add-sheet-scroll")).toBeNull();
      await expect.element(page.getByTestId("provider-sign-in-grok")).toBeVisible();
      expect(
        query("provider-family-grok")?.querySelector('input[type="checkbox"],[role="switch"]'),
      ).toBeNull();
      await expect.element(page.getByTestId(pluginRow.id)).toBeVisible();

      await expect.poll(() => document.activeElement === query("provider-sign-in-grok")).toBe(true);
      await page.getByTestId("provider-check-grok").click();
      await expect.poll(() => fixture.refresh.mock.calls.length).toBe(1);
      expect(fixture.refresh).toHaveBeenCalledWith(["grok"]);

      await page.getByTestId("provider-family-open-grok").click();
      await expect.element(page.getByTestId("provider-start-sign-in-grok")).toBeVisible();
      await page.getByTestId("provider-start-sign-in-grok").click();
      await expect.element(page.getByTestId("provider-check-grok")).toBeVisible();

      await page.getByTestId("provider-remove-setup-grok").click();
      await expect.poll(() => writes.length).toBe(2);
      expect(
        writes[1]?.settings.providerDefinitions?.find((entry) => entry.id === grok.id),
      ).toEqual(grok);
      await expect.poll(() => query("provider-family-grok")).toBeNull();
      await page.getByTestId("shared-providers-add").click();
      await expect.element(page.getByTestId("provider-add-grok")).toBeVisible();
    } finally {
      unmount();
    }
    // A disabled CLI has no account record or readiness probe. Its switch must still work.
    settings = {
      ...BASE,
      providerDefinitions: [{ ...grok, policy: { ...grok.policy, enabled: false } }],
    };
    fixture.detection = [
      {
        serverId: "demo-host",
        kind: "host",
        entries: [{ provider: "grok", status: "unavailable" }],
      },
    ];
    writes.length = 0;
    const close = await mount([pluginRow]);
    try {
      const toggle = page.getByTestId("provider-family-grok").getByRole("checkbox");
      await expect.element(toggle).not.toBeChecked();
      fixture.detection = [
        {
          serverId: "demo-host",
          kind: "host",
          entries: [{ provider: "grok", status: "error", detected: "signed-out" }],
        },
      ];
      await toggle.click();
      await expect
        .poll(() => writes[0]?.settings.providerDefinitions?.[0]?.policy.enabled)
        .toBe(true);
      await expect.element(page.getByTestId("provider-check-grok")).toBeVisible();
      expect(
        query("provider-family-grok")?.querySelector('input[type="checkbox"],[role="switch"]'),
      ).toBeNull();
    } finally {
      close();
    }
  } finally {
    fixture.refresh.mockClear();
    fixture.detection = [];
    vi.unstubAllGlobals();
  }
});

test("a Host that runs Grok's own login shows its link and code, then the card connects", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("fetch", fakeOwnerRoutes(fetch));
  await i18n.changeLanguage("en");
  const grok = {
    id: "plugin/grok-provider/grok",
    providerType: "grok",
    policy: { label: "Grok", enabled: true },
    bindings: { "demo-host": "grok" },
  };
  const waiting: ProviderLoginState = {
    status: "waiting",
    attemptId: "attempt-1",
    verificationUrl: "https://accounts.x.ai/oauth2/device?user_code=AB12-CD34",
    userCode: "AB12-CD34",
    expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
  };
  let login: ProviderLoginState = { status: "idle" };
  const started: string[] = [];
  fixture.client = {
    readProviderLogin: async () => ({ state: login }),
    startProviderLogin: async (providerId: string) => {
      started.push(providerId);
      login = waiting;
      return { state: login };
    },
    cancelProviderLogin: async () => ({ state: { status: "cancelled", attemptId: "attempt-1" } }),
  };
  const sessions = useSessionStore.getState().sessions;
  useSessionStore.setState({
    sessions: {
      ...sessions,
      "demo-host": {
        serverInfo: {
          serverId: "demo-host",
          hostname: "host",
          version: "26.12.1703",
          features: { pluginDeviceLogin: ["grok"] },
          permissions: ["daemon.manage"],
        },
      } as never,
    },
  });
  fixture.detection = [
    {
      serverId: "demo-host",
      kind: "host",
      entries: [{ provider: "grok", status: "unavailable", detected: "signed-out" }],
    },
  ];
  fixture.refresh.mockImplementation(async () => {
    fixture.detection = [
      { serverId: "demo-host", kind: "host", entries: [{ provider: "grok", status: "ready" }] },
    ];
    for (const listener of fixture.detectionListeners) listener();
  });
  settings = { ...BASE, providerDefinitions: [grok] };
  const unmount = await mount();
  try {
    await page.getByTestId("provider-start-sign-in-grok").click();
    await expect.element(page.getByTestId("provider-sign-in-grok")).toBeVisible();
    // The Host runs the login, so the terminal command and its Check again are not offered.
    expect(query("provider-check-grok")).toBeNull();
    // Before a sign-in starts, the panel offers one action: start it.
    await page.getByTestId("provider-login-panel").getByRole("button").click();
    await expect.poll(() => started).toEqual(["grok"]);
    await expect.element(page.getByTestId("provider-login-code-value")).toHaveValue("AB12-CD34");
    await expect
      .element(page.getByTestId("provider-login-url-value"))
      .toHaveValue("https://accounts.x.ai/oauth2/device?user_code=AB12-CD34");

    login = { status: "succeeded", attemptId: "attempt-1", accountLabel: null };
    await expect
      .poll(() => fixture.refresh.mock.calls, { timeout: 10_000 })
      .toContainEqual([["grok"]]);
    // The family's switch comes first; its default account row has one too.
    const toggle = page
      .getByRole("checkbox", {
        name: i18n.t("settings.providers.enableProvider", { name: "Grok" }),
      })
      .first();
    await expect.element(toggle).toBeChecked();
    expect(query("provider-sign-in-grok")).toBeNull();
  } finally {
    unmount();
    fixture.client = null;
    fixture.refresh.mockReset();
    fixture.detection = [];
    useSessionStore.setState({ sessions });
    vi.unstubAllGlobals();
  }
}, 60000);

test("an account's menu stays open while the Host catches up with switching it on", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("fetch", fakeOwnerRoutes(fetch));
  await i18n.changeLanguage("en");
  settings = { ...BASE, providerDefinitions: [GOOGLE_1] };
  coordinatorKnowsPaidUsage = true;
  // Switched on in the shared settings, while the Host still has it off.
  fixture.catalog = [{ provider: "antigravity-1", status: "unavailable", enabled: false }];
  fixture.detection = [
    {
      serverId: "demo-host",
      kind: "host",
      entries: [{ provider: "antigravity-1", status: "ready" }],
    },
  ];
  await page.viewport(1280, 844);
  const unmount = await mount();
  try {
    await page.getByTestId("provider-family-open-antigravity").click();
    const status = page.getByTestId(`provider-connection-status-${GOOGLE_1.id}`);
    await expect.element(status).toHaveTextContent("Checking");
    await page.getByTestId(`provider-connection-menu-${GOOGLE_1.id}`).click();
    const rename = page.getByTestId(`provider-connection-rename-${GOOGLE_1.id}`);
    await expect.element(rename).toBeVisible();

    fixture.catalog = [{ provider: "antigravity-1", status: "ready", enabled: true }];
    act(() => {
      for (const listener of fixture.detectionListeners) listener();
    });
    await expect.element(status).toHaveTextContent("Ready");
    await expect.element(rename).toBeVisible();
  } finally {
    unmount();
    fixture.catalog = undefined;
    fixture.detection = [];
    vi.unstubAllGlobals();
  }
}, 60000);
