// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentProfilePicker } from "./internal/use-agent-profile-picker";

vi.mock("./use-preset-data", () => ({
  usePresetData: () => ({
    view: {
      kind: "ready",
      isRefreshing: false,
      payload: {
        requestId: "req-1",
        // Old enough to read as "Last known usage", whenever the selector's clock last ticked.
        fetchedAt: new Date(Date.now() - 60 * 60_000).toISOString(),
        providers: [
          {
            providerId: "antigravity",
            displayName: "Antigravity",
            status: "available",
            planLabel: null,
            windows: [{ id: "weekly", label: "Weekly", remainingPct: 52 }],
          },
        ],
      },
    },
    resetCounts: new Map(),
  }),
}));

vi.mock("./internal/use-agent-profiles", () => ({
  useAgentProfiles: () => ({
    profiles: [
      {
        id: "antigravity-n",
        name: "Antigravity N",
        nickname: "Antigravity N",
        provider: "antigravity",
        model: "gemini-4-neon",
      },
    ],
    accountIndependent: false,
  }),
}));

vi.mock("@/hooks/use-providers-snapshot", () => ({
  useProvidersSnapshot: () => ({ entries: [] }),
}));

vi.mock("@/hooks/use-daemon-config", () => ({
  useDaemonConfig: () => ({ config: null }),
}));

vi.mock("@/components/retained-panel", () => ({
  useRetainedPanelActive: () => true,
}));

vi.mock("@/vorton-touch", () => ({
  useVortonTouch: () => true,
}));

vi.mock("@/agent-stream/columns/layout", async () => {
  const { createContext } = await import("react");
  return { StreamColumnWidthContext: createContext<number | null>(null) };
});

vi.mock("@/execution-installation/environment-icon", () => ({
  ExecutionEnvironmentIcon: () => <span data-testid="execution-environment-icon" />,
}));

vi.mock("@/provider-usage/reconnect-control", () => ({
  AccountDisconnectedIcon: () => <span data-testid="account-disconnected-icon" />,
}));

vi.mock("@/constants/layout", () => ({
  NEW_WORKSPACE_CARD_HEIGHT: 360,
  useIsCompactFormFactor: () => false,
}));

vi.mock("@/components/ui/combobox", () => ({
  Combobox: () => null,
}));

vi.mock("./environment-preset-menu", () => ({
  EnvironmentPresetMenu: () => null,
}));

vi.mock("@/components/provider-icons", () => ({
  useProviderIcon: (provider: string) =>
    function MockProviderIcon({ size, color }: { size: number; color: string }) {
      return (
        <span
          data-testid="preset-provider-icon"
          data-provider={provider}
          data-size={size}
          data-color={color}
        />
      );
    },
}));

import { PresetControls } from "./preset-controls";

const PROFILES: AgentProfilePicker = {
  projectPath: null,
  rows: [
    {
      id: "antigravity-n",
      name: "Antigravity N",
      provider: "antigravity",
      modelId: "gemini-4-neon",
      icon: "",
      color: "",
      summary: "Antigravity · Gemini 4 Neon",
    },
  ],
  isApplying: false,
  applyProfile: vi.fn(),
  isRefreshingStatus: false,
  refreshStatus: vi.fn(),
};

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("PresetControls trigger", () => {
  it("renders the ring with its percent and one provider icon beside it, omitting Host/Dev icon", () => {
    act(() => {
      root.render(
        <PresetControls
          serverId="srv-1"
          profiles={PROFILES}
          selectedProfileId="antigravity-n"
          selectedProfileName="Antigravity N"
          currentProvider="antigravity"
          disabled={false}
        />,
      );
    });

    const trigger = container.querySelector('[data-testid="agent-preset-selector"]');
    expect(trigger).not.toBeNull();
    expect(trigger?.textContent).toContain("Antigravity N");

    const capsule = trigger?.querySelector('[data-testid="composer-usage-capsule"]');
    expect(capsule).not.toBeNull();
    const ring = capsule?.querySelector('[data-testid="preset-remaining-ring"]');
    expect(ring).not.toBeNull();
    expect(ring?.textContent).toBe("52%");
    // The trigger speaks the same reading the ring shows, and why it may not be current.
    expect(trigger?.getAttribute("aria-label")).toContain("52 percent remaining, Last known usage");
    // A profile without an icon of its own shows its provider's, once, beside the ring.
    expect(ring?.querySelector('[data-testid="preset-provider-icon"]')).toBeNull();
    const icons = trigger?.querySelectorAll('[data-testid="preset-provider-icon"]');
    expect(icons).toHaveLength(1);
    expect(icons?.[0]?.getAttribute("data-provider")).toBe("antigravity");
    expect(trigger?.querySelector('[data-testid="execution-environment-icon"]')).toBeNull();
  });
});
