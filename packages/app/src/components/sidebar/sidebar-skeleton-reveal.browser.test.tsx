import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text, View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UnistylesRuntime } from "react-native-unistyles";
import { REGISTERED_THEMES } from "@/styles/theme";
import { SIDEBAR_REVEAL_DURATION_MS, SidebarSkeletonReveal } from "./sidebar-skeleton-reveal";

beforeEach(() => vi.stubGlobal("React", React));

interface Mounted {
  root: Root;
  container: HTMLDivElement;
}

const mounted: Mounted[] = [];

function mount(node: React.ReactNode): Mounted {
  const container = document.createElement("div");
  container.style.height = "500px";
  container.style.width = "280px";
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  const entry = { root, container };
  mounted.push(entry);
  return entry;
}

afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const MOCK_SKELETON = (
  <View testID="mock-skeleton">
    <Text>Skeleton</Text>
  </View>
);

const MOCK_CONTENT = (
  <View testID="mock-content">
    <Text>Real sidebar</Text>
  </View>
);

describe("SidebarSkeletonReveal", () => {
  it("runs a singular complementary gradient reveal in classic themes and cleans up after finishing", async () => {
    vi.spyOn(UnistylesRuntime, "getTheme").mockReturnValue(REGISTERED_THEMES.dark);
    const { root, container } = mount(
      <SidebarSkeletonReveal loading skeleton={MOCK_SKELETON}>
        {MOCK_CONTENT}
      </SidebarSkeletonReveal>,
    );

    expect(container.querySelector('[data-testid="mock-skeleton"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="mock-content"]')).toBeNull();

    // Flip loading -> false: both masked layers must render immediately with no 1-frame flash.
    act(() =>
      root.render(
        <SidebarSkeletonReveal loading={false} skeleton={MOCK_SKELETON}>
          {MOCK_CONTENT}
        </SidebarSkeletonReveal>,
      ),
    );

    const contentLayer = container.querySelector('[data-sidebar-reveal="content"]');
    const skeletonLayer = container.querySelector('[data-sidebar-reveal="skeleton"]');
    expect(contentLayer).not.toBeNull();
    expect(skeletonLayer).not.toBeNull();
    // Both layers hold the sidebar's buttons; screen readers and Tab may reach only the loaded ones.
    expect((contentLayer as HTMLElement).inert).toBe(false);
    expect((skeletonLayer as HTMLElement).inert).toBe(true);
    const content = container.querySelector('[data-testid="mock-content"]');
    expect(getComputedStyle(contentLayer as HTMLElement).animationName).toBe(
      "vorteo-sidebar-mask-sweep",
    );
    expect(getComputedStyle(skeletonLayer as HTMLElement).animationName).toBe(
      "vorteo-sidebar-mask-sweep",
    );

    // After the reveal duration + cleanup buffer, the skeleton unmounts and the mask clears.
    await vi.waitFor(
      () => {
        expect(container.querySelector('[data-sidebar-reveal="content"]')).toBeNull();
        expect(container.querySelector('[data-sidebar-reveal="skeleton"]')).toBeNull();
        expect(container.querySelector('[data-testid="mock-skeleton"]')).toBeNull();
        // The same element: a new one means the whole list was built a second time.
        expect(container.querySelector('[data-testid="mock-content"]')).toBe(content);
      },
      { timeout: SIDEBAR_REVEAL_DURATION_MS + 1000 },
    );
  });

  it("switches immediately without animating on plugin themes (Strata)", () => {
    vi.spyOn(UnistylesRuntime, "getTheme").mockReturnValue({
      ...REGISTERED_THEMES.pluginDark,
      appearance: null,
    });

    const { root, container } = mount(
      <SidebarSkeletonReveal loading skeleton={MOCK_SKELETON}>
        {MOCK_CONTENT}
      </SidebarSkeletonReveal>,
    );

    act(() =>
      root.render(
        <SidebarSkeletonReveal loading={false} skeleton={MOCK_SKELETON}>
          {MOCK_CONTENT}
        </SidebarSkeletonReveal>,
      ),
    );

    expect(container.querySelector('[data-sidebar-reveal="content"]')).toBeNull();
    expect(container.querySelector('[data-sidebar-reveal="skeleton"]')).toBeNull();
    expect(container.querySelector('[data-testid="mock-content"]')).not.toBeNull();
  });
});
