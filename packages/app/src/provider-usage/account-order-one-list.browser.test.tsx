/* oxlint-disable react-perf/jsx-no-new-object-as-prop, react-perf/jsx-no-new-function-as-prop -- The walkthrough fixture lays out its page and mocks inline; nothing here is a rendered product path. */
import React, { act, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, test, vi } from "vitest";
import { page } from "vitest/browser";
import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import type { AccountOrderRowStatus, AccountOrderStatus } from "@getpaseo/protocol/account-order";
import type { InstallationProvider } from "@getpaseo/protocol/installation-provider";
import type {
  InstallationSettings,
  InstallationSettingsUpdate,
} from "@getpaseo/protocol/installation-settings";
import { SharedProvidersPage } from "@/screens/settings/shared-providers-page";
import { CombinedModelSelector } from "@/components/combined-model-selector";
import { buildSelectableProviderSelectorProviders } from "@/provider-selection/provider-selection";
import { i18n } from "@/i18n/i18next";
import { mountServerDataPushRouter } from "@/data/push-router";
import { QuotaAccountList } from "./quota-account-list";
import { quotaAccounts } from "./global-quota";
import type { ProviderUsage, ProviderUsageView } from "./types";

// One list: the owner orders accounts in Settings > Accounts and the picker lists them in that
// order. The usage panel says nothing about the order while moves are off, and one line in Best
// now's place while they are on, from the host's status read. The coordinator and the host are
// fakes over synthetic accounts; module mocks are whole replacements, never partial.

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
    disabled,
  }: {
    value: boolean;
    onValueChange?: (value: boolean) => void;
    accessibilityLabel?: string;
    disabled?: boolean;
  }) => (
    <input
      type="checkbox"
      checked={value}
      disabled={disabled}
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
  usage: [] as unknown[],
  /** Set to make the host's status read fail. */
  failRead: false,
  rollover: { nextModel: true, gateways: "never" } as
    | { nextModel: boolean; gateways: string }
    | undefined,
  patch: vi.fn(),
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
vi.mock("@/hooks/use-providers-snapshot", () => ({
  useProvidersSnapshot: () => ({ entries: undefined }),
  fetchProvidersSnapshot: vi.fn(),
  prefetchProvidersSnapshot: vi.fn(),
  refreshAndApplyProvidersSnapshot: vi.fn(),
  providersSnapshotQueryKey: (serverId: string) => ["providers", serverId],
  providersSnapshotQueryRoot: () => ["providers"],
  selectorOpenRefetchDecision: () => "refetch-stale",
}));
vi.mock("@/hooks/use-daemon-config", () => ({
  useDaemonConfig: () => ({
    config: { usageRollover: fixture.rollover },
    isLoading: false,
    patchConfig: async (patch: { usageRollover: typeof fixture.rollover }) => {
      fixture.patch(patch);
      fixture.rollover = patch.usageRollover;
      return patch;
    },
  }),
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
  useProviderUsage: () => ({
    view: { kind: "ready", payload: { providers: fixture.usage }, isRefreshing: false },
    canFetch: false,
    refresh: vi.fn(),
  }),
}));

const MODEL = "claude-opus-5-5";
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

let settings: InstallationSettings = {
  providerDefinitions: [
    account(1, "claude", "claude-spare", "Spare", 0),
    account(2, "claude", "claude-endgame", "Endgame", 0),
    account(3, "claude", "claude-personal", "Personal", 0),
    account(4, "claude", "claude-studio", "Studio", 0),
    account(5, "codex", "codex-work", "Codex Work", 1),
  ],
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
let revision = 7;
const writes: InstallationSettingsUpdate[] = [];

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.href : input.url;
}

/** The coordinator's owner routes, merging a patch the way the settings service does. */
function fakeOwnerRoutes(realFetch: typeof fetch): typeof fetch {
  return async (input, options) => {
    const url = requestUrl(input);
    if (!url.includes("/api/installation/owner/")) return realFetch(input, options);
    const route = url.slice(url.indexOf("/api/installation/owner/") + 24);
    if (route === "settings" || route === "settings/read") {
      expect(new Headers(options?.headers).get("X-Vorteo-Account-Order-Moves")).toBe("1");
      if (route === "settings") {
        const update = JSON.parse(String(options?.body)) as InstallationSettingsUpdate;
        expect(update.expectedRevision).toBe(revision);
        writes.push(update);
        settings = { ...settings, ...update.settings };
        revision++;
        // The host daemon applies the projected settings and announces it.
        queueMicrotask(() => hostEvents.emitConfigChanged());
      }
      return Response.json({ version: 1, revision, settings, sources: {} });
    }
    if (route.startsWith("provider-secrets")) return Response.json({ definitions: [] });
    return new Response(null, { status: 404 });
  };
}

/** The host's accounts as its registry orders them: by the projected order, ties as listed. */
function orderedAccounts(): InstallationProvider[] {
  return (settings.providerDefinitions ?? [])
    .filter((entry) => !entry.removed)
    .map((entry, index) => ({ entry, index }))
    .sort(
      (left, right) =>
        (left.entry.policy.order ?? Number.MAX_SAFE_INTEGER) -
          (right.entry.policy.order ?? Number.MAX_SAFE_INTEGER) || left.index - right.index,
    )
    .map(({ entry }) => entry);
}

const offered: Record<string, string[]> = {
  "claude-spare": [MODEL],
  "claude-endgame": ["claude-sonnet-5-5"],
  "claude-personal": [MODEL],
  "claude-studio": [MODEL],
  "codex-work": ["gpt-6.2"],
};

function snapshotEntries(): ProviderSnapshotEntry[] {
  return orderedAccounts().map((entry) => {
    const provider = entry.bindings["demo-host"]!;
    return {
      provider,
      status: "ready",
      enabled: true,
      label: entry.policy.label ?? provider,
      models: offered[provider]!.map((id) => ({ provider, id, label: id })),
    } as ProviderSnapshotEntry;
  });
}

const usage: ProviderUsage[] = [
  measured("claude-spare", "Spare", 1, 10),
  measured("claude-endgame", "Endgame", 80, 30 * 60),
  measured("claude-personal", "Personal", 34, 20 * 60),
  measured("claude-studio", "Studio", 62, 40 * 60),
];
fixture.usage = usage;
function measured(providerId: string, displayName: string, remaining: number, resetIn: number) {
  return {
    providerId,
    displayName,
    status: "available",
    planLabel: "Max 20x",
    fetchedAt: at(-1),
    windows: [
      {
        id: "weekly",
        label: "Weekly",
        usedPct: 100 - remaining,
        remainingPct: remaining,
        resetsAt: at(resetIn),
      },
    ],
  } satisfies ProviderUsage;
}

/**
 * The host's status read over the same order. The reasons are fixed per account here; the
 * daemon's own judgement is covered by the server's status tests.
 */
function fakeStatus(): AccountOrderStatus {
  const reasons: Record<
    string,
    Pick<AccountOrderRowStatus, "movable" | "eligible" | "reason" | "routeCause">
  > = {
    "claude-spare": { movable: true, eligible: false, reason: "resets-soon" },
    // Extra usage on: never where threads move.
    "claude-endgame": {
      movable: true,
      eligible: false,
      reason: "route",
      routeCause: "extra-usage",
    },
    "claude-personal": { movable: true, eligible: true, reason: "room" },
    "claude-studio": { movable: true, eligible: true, reason: "room" },
    "codex-work": { movable: false, eligible: false, reason: "unsupported" },
  };
  const rows = orderedAccounts().map((entry): AccountOrderRowStatus => {
    const providerId = entry.bindings["demo-host"]!;
    const reading = usage.find((item) => item.providerId === providerId);
    const limited = reasons[providerId]!.reason === "resets-soon";
    return Object.assign({}, reasons[providerId]!, {
      account: providerId,
      providerId,
      remainingPct: limited ? (reading?.windows?.[0]?.remainingPct ?? null) : null,
      resetsAt: limited ? (reading?.windows?.[0]?.resetsAt ?? null) : null,
      threads: providerId === "claude-personal" ? 2 : 0,
      heldOff: 0,
    });
  });
  const current = rows.find((row) => row.reason === "room" || row.reason === "resets-soon");
  const next = rows.find((row) => row.eligible && row !== current);
  return {
    enabled: settings.accountOrderMoves?.enabled === true,
    model: MODEL,
    rows,
    now: current?.account ?? null,
    next: next?.account ?? null,
  };
}
fixture.client = {
  getAccountOrderStatus: async () => {
    if (fixture.failRead) throw new Error("The account order's status could not be read.");
    return { requestId: "r", ...fakeStatus() };
  },
};

/**
 * The host's event stream as the real push router sees it: only `daemon_config_changed`, which
 * production sends after the daemon applies new settings.
 */
function createHostEvents() {
  const observers = new Set<{ update(message: unknown): void }>();
  const client = {
    getProvidersSnapshot: async () => {
      throw new Error("Unexpected snapshot pull");
    },
    observeEvents: () => ({
      subscriptionId: "events",
      ready: Promise.resolve({ subscriptionId: "events", requestId: "events", events: [] }),
      subscribe(observer: { update(message: unknown): void }) {
        observers.add(observer);
        return () => observers.delete(observer);
      },
      release: async () => observers.clear(),
    }),
    observeCheckoutDiff: () => {
      throw new Error("Unexpected diff subscription");
    },
    observeTerminals: () => {
      throw new Error("Unexpected terminal subscription");
    },
  };
  return {
    client: client as unknown as Parameters<typeof mountServerDataPushRouter>[0]["client"],
    emitConfigChanged() {
      const message = {
        type: "status",
        payload: { status: "daemon_config_changed", config: { providers: {} } },
      };
      for (const observer of observers) observer.update(message);
    },
  };
}
const hostEvents = createHostEvents();

const view: ProviderUsageView = {
  kind: "ready",
  isRefreshing: false,
  payload: { requestId: "fixture", fetchedAt: at(-1), providers: usage },
};

function Preview({ cache }: { cache: QueryClient }) {
  useEffect(
    () =>
      mountServerDataPushRouter({
        client: hostEvents.client,
        queryClient: cache,
        serverId: "demo-host",
      }),
    [cache],
  );
  const [picker, openPicker] = useState(false);
  const [round, setRound] = useState(0);
  // The picker reads the host's registry order again after each refresh.
  const [providers, setProviders] = useState(() =>
    buildSelectableProviderSelectorProviders(snapshotEntries()),
  );
  const refresh = () => {
    setRound((value) => value + 1);
    setProviders(buildSelectableProviderSelectorProviders(snapshotEntries()));
  };
  return (
    <main
      style={{ margin: "24px auto", maxWidth: 1100, padding: "0 24px", fontFamily: "system-ui" }}
    >
      <h1 style={{ fontSize: 18 }}>Settings › Accounts (fixture: fake coordinator and host)</h1>
      <div style={{ display: "flex", gap: 24, alignItems: "flex-start" }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <SharedProvidersPage />
        </div>
        <div style={{ width: 340 }}>
          <button type="button" onClick={refresh} data-testid="refresh-host">
            Host picks up the saved settings
          </button>
          <div data-testid="quotas-panel" style={{ marginTop: 12, border: "1px solid #ddd" }}>
            <QuotaAccountList
              accounts={quotaAccounts(view, now)}
              serverId="demo-host"
              view={view}
              now={now}
            />
          </div>
          <button type="button" onClick={() => openPicker(true)}>
            Open account picker
          </button>
          {picker ? (
            <CombinedModelSelector
              key={round}
              providers={providers}
              selectedProvider=""
              selectedModel=""
              desktopMinWidth={320}
              onSelect={() => undefined}
              isLoading={false}
              serverId="demo-host"
            />
          ) : null}
        </div>
      </div>
    </main>
  );
}

const pictures = ".vitest-screenshots/account-order-one-list";

test("the owner orders accounts in Settings; the picker follows it and the panel speaks only while moves are on", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("fetch", fakeOwnerRoutes(fetch));
  await i18n.changeLanguage("en");
  await page.viewport(1200, 1300);
  const element = document.createElement("div");
  document.body.appendChild(element);
  const root = createRoot(element);
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={cache}>
          <Preview cache={cache} />
        </QueryClientProvider>,
      ),
    );
    const nextModel = page.getByTestId("usage-rollover-next").getByRole("checkbox");
    await expect.element(nextModel).toBeDisabled();
    // 1. Moves off: the usage panel shows Best now and the bars, nothing about the order.
    await page.getByTestId("provider-family-open-claude").click();
    await expect.element(page.getByTestId("settings-account-order-claude")).toBeVisible();
    await expect.element(page.getByTestId("global-quota-best")).toBeVisible();
    expect(page.getByTestId("account-order-line").query()).toBeNull();
    // No reasons in Settings while moves are off.
    expect(page.getByTestId(`settings-account-order-reason-account/${uuid(2)}`).query()).toBeNull();
    await page.screenshot({ path: `${pictures}-1-off.png` });

    // 2. Personal to the top, then moves on. There is no end-of-order choice to make.
    const personal = `account/${uuid(3)}`;
    // The order is the connection rows' own; Move up in a row's menu is the drag's alternative.
    await page.getByTestId(`provider-connection-menu-${personal}`).click();
    await page.getByTestId(`settings-account-order-up-${personal}`).click();
    await expect.poll(() => writes.length).toBe(1);
    await page.getByTestId(`provider-connection-menu-${personal}`).click();
    await page.getByTestId(`settings-account-order-up-${personal}`).click();
    await expect.poll(() => writes.length).toBe(2);
    await page.getByTestId("settings-account-order-moves-on").click();
    await expect.poll(() => writes.length).toBe(3);
    expect(settings.accountOrderMoves).toEqual({ enabled: true, afterLast: "wait" });
    await expect.element(nextModel).toBeEnabled();
    await page.getByRole("button", { name: "Pay-per-use gateways: Never" }).click();
    await page.getByText("Only gateways the profile lists").click();
    await expect.poll(() => fixture.rollover?.gateways).toBe("profile");
    await nextModel.click();
    await expect
      .poll(() => fixture.patch.mock.lastCall?.[0])
      // Only the changed choice is sent, so another window's gateway choice is not overwritten.
      .toEqual({ usageRollover: { nextModel: false } });
    expect(page.getByTestId("settings-account-order-after-last").query()).toBeNull();
    expect(
      orderedAccounts()
        .filter((entry) => entry.providerType === "claude")
        .map((entry) => entry.policy.label),
    ).toEqual(["Personal", "Spare", "Endgame", "Studio"]);

    // 3. The host applies the settings and announces it: the panel that is still open, which
    // last read "off" and stopped asking, reads again. One line takes Best now's place, and
    // Settings says why threads never move onto Endgame.
    await expect.element(page.getByTestId("account-order-line")).toBeVisible();
    expect(page.getByTestId("global-quota-best").query()).toBeNull();
    await expect
      .element(page.getByTestId(`settings-account-order-reason-account/${uuid(2)}`))
      .toBeVisible();
    expect(page.getByTestId(`settings-account-order-reason-${personal}`).query()).toBeNull();
    await page.screenshot({ path: `${pictures}-2-on.png` });

    // 4. Moves off again: the line goes and Best now comes back, without reopening the panel.
    await page.getByTestId("settings-account-order-moves-off").click();
    await expect.poll(() => writes.length).toBe(4);
    await expect.element(page.getByTestId("global-quota-best")).toBeVisible();
    expect(page.getByTestId("account-order-line").query()).toBeNull();

    // 5. On again, then the host's read fails: the panel shows Best now, not an old answer.
    await page.getByTestId("settings-account-order-moves-on").click();
    await expect.poll(() => writes.length).toBe(5);
    await expect.element(page.getByTestId("account-order-line")).toBeVisible();
    fixture.failRead = true;
    hostEvents.emitConfigChanged();
    await expect.element(page.getByTestId("global-quota-best")).toBeVisible();
    expect(page.getByTestId("account-order-line").query()).toBeNull();
    await page.screenshot({ path: `${pictures}-3-read-failed.png` });
    fixture.failRead = false;

    fixture.rollover = undefined;
    // 6. The account picker lists its accounts in the same order: read from the picker's own
    // account rows, not from the page, after the host reloads its account list.
    await page.getByTestId("refresh-host").click();
    await expect.element(page.getByTestId("usage-rollover-next")).not.toBeInTheDocument();
    await page.getByRole("button", { name: "Open account picker" }).click();
    await page.getByTestId("combined-model-selector").click();
    await expect.element(page.getByTestId("model-provider-claude-personal")).toBeVisible();
    const pickerRows = [...document.querySelectorAll('[data-testid^="model-provider-claude"]')].map(
      (row) => row.getAttribute("data-testid"),
    );
    expect(pickerRows).toEqual([
      "model-provider-claude-personal",
      "model-provider-claude-spare",
      "model-provider-claude-endgame",
      "model-provider-claude-studio",
    ]);
    await page.screenshot({ path: `${pictures}-4-picker.png` });
  } finally {
    act(() => root.unmount());
    cache.clear();
    element.remove();
    vi.unstubAllGlobals();
  }
}, 60000);
