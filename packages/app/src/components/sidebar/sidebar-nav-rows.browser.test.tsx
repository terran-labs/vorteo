import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text, View } from "react-native";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PortalProvider } from "@gorhom/portal";
import { FloatingPanelPortalHost } from "@/components/ui/floating-panel-portal";
import { useCollapsedGridCards } from "./global-card-shell";
import { SidebarNavRows } from "./sidebar-nav-rows";

vi.mock("expo-router", () => {
  const navigation = { push: vi.fn(), replace: vi.fn(), back: vi.fn(), navigate: vi.fn() };
  return {
    router: navigation,
    useRouter: () => navigation,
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

vi.mock("@/graph-flows/sidebar-row", () => ({
  SidebarGraphsPageRow: () => (
    <View testID="sidebar-graphs">
      <Text>Graphs</Text>
    </View>
  ),
}));

vi.mock("@/build-queue/sidebar-row", () => ({
  SidebarBuildQueuePageRow: () => (
    <View testID="sidebar-build-queue">
      <Text>Build queue</Text>
    </View>
  ),
}));

vi.mock("@/sidebar-nav/use-sidebar-nav-items", () => ({
  useSidebarNavItems: () => ({
    items: [
      { kind: "builtin", key: "history", id: "history", visible: false },
      { kind: "builtin", key: "schedules", id: "schedules", visible: true },
    ],
  }),
}));

const NOOP = () => {};

let mount: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  mount?.remove();
  mount = null;
  useCollapsedGridCards.setState({ entries: {} });
});

describe("SidebarNavRows top navigation order", () => {
  it("renders Dashboard, Questions, Graphs, Schedules, Build queue, Previews, Pinned in exact order", async () => {
    useCollapsedGridCards.setState({
      entries: {
        globalQuestions: {
          kind: "globalQuestions",
          title: "Questions",
          icon: null,
          badge: null,
          count: 2,
          countLabel: "Questions (2)",
          onPress: NOOP,
          testID: "global-open-questions-card",
        },
        globalPreviews: {
          kind: "globalPreviews",
          title: "Previews",
          icon: null,
          badge: null,
          count: 1,
          countLabel: "Previews (1)",
          onPress: NOOP,
          testID: "global-live-previews-card",
        },
        globalPinned: {
          kind: "globalPinned",
          title: "Pinned",
          icon: null,
          badge: null,
          count: 3,
          countLabel: "Pinned (3)",
          onPress: NOOP,
          testID: "global-pinned-card",
        },
      },
    });

    mount = document.createElement("div");
    mount.style.width = "260px";
    document.body.appendChild(mount);
    const componentRoot = createRoot(mount);
    root = componentRoot;

    await act(async () => {
      componentRoot.render(
        <QueryClientProvider client={new QueryClient()}>
          <PortalProvider>
            <SidebarNavRows />
            <FloatingPanelPortalHost />
          </PortalProvider>
        </QueryClientProvider>,
      );
    });

    const expectedOrder = [
      "sidebar-dashboard",
      "global-open-questions-card-grid-row",
      "sidebar-graphs",
      "sidebar-schedules",
      "sidebar-build-queue",
      "global-live-previews-card-grid-row",
      "global-pinned-card-grid-row",
    ];

    for (const id of expectedOrder) {
      await expect.element(page.getByTestId(id)).toBeVisible();
    }

    const selector = expectedOrder.map((id) => `[data-testid="${id}"]`).join(", ");
    const actualOrder = [...mount.querySelectorAll<HTMLElement>(selector)].map((el) =>
      el.getAttribute("data-testid"),
    );
    expect(actualOrder).toEqual(expectedOrder);
  });
});
