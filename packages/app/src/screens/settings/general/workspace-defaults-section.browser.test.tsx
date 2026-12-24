import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, test, vi } from "vitest";
import { page } from "vitest/browser";

// The "New workspace" settings section with a workspace default account and default profiles per
// account already stored. Neither setting is offered or shown anymore.

const env = vi.hoisted(() => ({
  settings: {
    workspaceDefaults: {
      environment: null,
      account: "claude-work",
      profilesByAccount: {
        "claude-home": "shared-profile/claude/planner",
        "claude-work": "shared-profile/claude/fable-h",
      } as Record<string, string>,
    },
    suggestRelatedWorkspaces: false,
  },
  profiles: [
    { id: "shared-profile/claude/fable-h", name: "Fable H", provider: "claude", model: "fable" },
    { id: "shared-profile/claude/planner", name: "Planner", provider: "claude", model: "fable" },
  ],
}));

// Synchronous on purpose: never give both host-runtime and use-providers-snapshot an
// importOriginal factory (they wait on each other). Every name the app imports from each.
vi.mock("@/runtime/host-runtime", () => ({
  getHostRuntimeStore: () => undefined,
  hasConfiguredLocalDaemonOverride: () => false,
  isHostRuntimeConnected: () => true,
  isHostRuntimeDirectoryLoading: () => false,
  useHostConfirmation: () => undefined,
  useHostMutations: () => undefined,
  useHostRegistryLoaded: () => true,
  useHostRegistryStatus: () => undefined,
  useHostRuntimeAgentDirectoryStatus: () => undefined,
  useHostRuntimeClient: () => null,
  useHostRuntimeConnectionStatus: () => "online",
  useHostRuntimeConnectionStatuses: (ids: readonly string[]) =>
    new Map(ids.map((id) => [id, "online"])),
  useHostRuntimeIsConnected: () => true,
  useHostRuntimeLastError: () => null,
  useHostRuntimeSnapshot: () => undefined,
  useHosts: () => [{ serverId: "srv-1", label: "Host" }],
}));
vi.mock("@/hooks/use-providers-snapshot", () => {
  const snapshot = {
    entries: [
      { provider: "claude-home", label: "Home", status: "ready", enabled: true },
      { provider: "claude-work", label: "Work", status: "ready", enabled: true },
    ],
    isLoading: false,
  };
  return {
    useProvidersSnapshot: () => snapshot,
    prefetchProvidersSnapshot: () => undefined,
    refreshAndApplyProvidersSnapshot: async () => undefined,
    fetchProvidersSnapshot: async () => snapshot,
    providersSnapshotQueryKey: () => ["providers-snapshot"],
    providersSnapshotQueryRoot: () => ["providers-snapshot"],
    selectorOpenRefetchDecision: () => "refetch-stale",
  };
});
vi.mock("@/hooks/use-daemon-config", () => {
  const result = {
    config: {
      providers: {
        "claude-home": { extends: "claude", label: "Home" },
        "claude-work": { extends: "claude", label: "Work" },
      },
    },
    isLoading: false,
    patchConfig: vi.fn(),
  };
  return { useDaemonConfig: () => result };
});
vi.mock("@/agent-profiles/internal/use-agent-profiles", () => {
  const result = {
    profiles: env.profiles,
    legacyProfiles: [],
    supportsSharedPreferences: true,
    accountIndependent: true,
    isSupported: true,
    supportsLaunch: true,
    saveProfiles: vi.fn(),
  };
  return { useAgentProfiles: () => result };
});
vi.mock("@/execution-installation/policy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/execution-installation/policy")>()),
  readExecutionInstallation: () => null,
  installationDefaultServerId: () => null,
}));
vi.mock("@/hooks/use-settings", async (importOriginal) => {
  const updateSettings = vi.fn(async () => undefined);
  return {
    ...(await importOriginal<typeof import("@/hooks/use-settings")>()),
    useAppSettings: () => ({ settings: env.settings, isLoading: false, updateSettings }),
  };
});
vi.mock("@/hooks/use-form-preferences", async (importOriginal) => {
  const result = { preferences: {}, isLoading: false, updatePreferences: async () => ({}) };
  return {
    ...(await importOriginal<typeof import("@/hooks/use-form-preferences")>()),
    useFormPreferences: () => result,
  };
});
vi.mock("@/hooks/use-action-error", () => ({
  useReportActionError: () => vi.fn(),
  useResetOnReconnect: () => undefined,
}));
// The real toast module imports ToastAndroid, which React Native for web lacks; the real settings
// module reaches it (desktop settings report their errors with a toast).
vi.mock("@/contexts/toast-context", () => ({
  ToastProvider: ({ children }: { children?: unknown }) => children,
  ToastApiProvider: ({ children }: { children?: unknown }) => children,
  useToast: () => ({ show: () => {}, error: () => {} }),
}));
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

import { NewThreadProviderSection, WorkspaceDefaultsSection } from "./workspace-defaults-section";

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  vi.unstubAllGlobals();
});

async function mountSections() {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await page.viewport(1280, 900);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root!.render(
      <QueryClientProvider client={client}>
        <WorkspaceDefaultsSection />
        <NewThreadProviderSection />
      </QueryClientProvider>,
    );
  });
}

test("retires Default environment, Default account and per-account Default profile while keeping Suggest an existing thread and New threads open on", async () => {
  await mountSections();
  await expect.element(page.getByText("Suggest an existing thread")).toBeVisible();
  await expect.element(page.getByText("New threads open on")).toBeVisible();
  expect(container!.textContent).not.toContain("Default environment");
  expect(container!.textContent).not.toContain("Default account");
  expect(container!.textContent).not.toContain("account for new workspaces");
  expect(container!.textContent).not.toMatch(/default profile/i);
  expect(container!.textContent).not.toContain("Provider default");
  expect(container!.textContent).not.toContain("a default profile for each account");
});
