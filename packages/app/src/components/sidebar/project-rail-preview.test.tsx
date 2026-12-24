/** @vitest-environment jsdom */
import { PortalProvider } from "@gorhom/portal";
import { fireEvent, render, screen } from "@testing-library/react";
import { useContext, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import type {
  SidebarProjectEntry,
  SidebarWorkspaceEntry,
} from "@/hooks/use-sidebar-workspaces-list";
import { ProjectRailPreview } from "./project-rail-preview";
import {
  SidebarWorkspaceMetricsContext,
  useWorkspaceRowDepthLimit,
  workspaceRowDepthLimit,
} from "./workspace-row-budget";

vi.mock("lucide-react-native", async (importOriginal) => ({
  ...(await importOriginal<typeof import("lucide-react-native")>()),
  ChevronsRight: () => null,
}));

vi.mock("@/appearance/interface-geometry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/appearance/interface-geometry")>()),
  useWindowDimensions: () => ({ width: 900, height: 600, scale: 1, fontScale: 1 }),
  useIsWindowNarrowerThan: (width: number) => 900 < width,
}));

vi.mock("@/components/ui/button", () => ({
  Button: ({
    children,
    onPress,
    testID,
  }: {
    children: ReactNode;
    onPress: () => void;
    testID: string;
  }) => (
    <button type="button" data-testid={testID} onClick={onPress}>
      {children}
    </button>
  ),
}));

vi.mock("@/components/ui/floating", async () => {
  const { View } = await import("react-native");
  return { FloatingSurface: View };
});

vi.mock("@/components/sidebar-workspace-list", () => ({
  SidebarWorkspaceList: function FlyoutWorkspaceListProbe() {
    const { fontSize, statusWidth } = useContext(SidebarWorkspaceMetricsContext);
    const depth = useWorkspaceRowDepthLimit();
    return (
      <output data-testid="flyout-row-budget">{[fontSize, statusWidth, depth].join("/")}</output>
    );
  },
}));

const flyoutProject: SidebarProjectEntry = {
  viewKey: "willow",
  projectName: "Willow",
  projectKind: "git",
  iconWorkingDir: "/willow",
  hosts: [],
  workspaces: [],
};
const largeRailMetrics = { fontSize: 21, statusWidth: 20 };
const emptyWorkspaceEntries = new Map<string, SidebarWorkspaceEntry>();

it("uses the live title size and status width in the compact project flyout", async () => {
  const onSelect = vi.fn();
  const onFocused = vi.fn();
  render(
    <PortalProvider rootHostName="stub">
      <SidebarWorkspaceMetricsContext.Provider value={largeRailMetrics}>
        <ProjectRailPreview
          project={flyoutProject}
          workspaceEntries={emptyWorkspaceEntries}
          initials="W"
          onSelect={onSelect}
          onFocused={onFocused}
        />
      </SidebarWorkspaceMetricsContext.Provider>
    </PortalProvider>,
  );

  fireEvent.click(screen.getByTestId("project-rail-willow"));

  const budget = await screen.findByTestId("flyout-row-budget");
  const { fontSize, statusWidth } = largeRailMetrics;
  const expectedDepth = workspaceRowDepthLimit(384, fontSize, "pointer", statusWidth);
  expect(budget.textContent).toBe([fontSize, statusWidth, expectedDepth].join("/"));
});
