import React, { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { SIDEBAR_ROW_INSET } from "@/components/sidebar/indent";
import { SidebarModelProvider } from "@/components/sidebar/sidebar-model";
import { ThreadSectionHeading } from "@/components/sidebar/thread-sections";
import { SidebarWidthContext } from "@/components/sidebar/sidebar-width";
import { FolderMenu } from "@/folders-view/dialogs/folder-menu";
import type { FolderSidebarActions } from "@/folders-view/model/actions";
import { SidebarFocusBreadcrumb } from "./breadcrumb";
import { SidebarFocusProvider } from "./context";
import { useThreadHeadingFocusStore } from "./heading-focus-store";

vi.mock("expo-router", () => {
  const router = { push: () => undefined, replace: () => undefined, back: () => undefined };
  return {
    router,
    useRouter: () => router,
    usePathname: () => "/",
    useLocalSearchParams: () => ({}),
    useGlobalSearchParams: () => ({}),
  };
});

beforeEach(() => vi.stubGlobal("React", React));

const mounted: { root: Root; container: HTMLDivElement }[] = [];

function mount(node: ReactElement): HTMLDivElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  mounted.push({ root, container });
  return container;
}

afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
  useThreadHeadingFocusStore.setState({ entry: null });
});

const noop = () => {};
const actions = {
  setFolderCollapsed: noop,
  setFolderPinned: () => true,
  setFolderPlace: () => true,
  removeFolder: () => true,
} as unknown as FolderSidebarActions;
const folder = { id: "redwood", name: "Redwood Homes", parentId: null, createdAt: "" };
const focusValue = { focus: { kind: "folder" as const, folderId: "redwood" }, focusOn: noop };
const narrowBox = { width: 220 } as const;
const trail = [
  { key: "all", label: "Top", target: null },
  {
    key: "redwood",
    label: "Redwood Homes Custom Cabinetry",
    target: { kind: "folder" as const, folderId: "redwood" },
  },
];
const requested: unknown[] = [];
const handleNew = (req: unknown) => {
  requested.push(req);
};
const menuActions = (
  <FolderMenu
    folder={folder}
    pinned={false}
    hasPlace={false}
    hasChildren
    collapsed={false}
    actions={actions}
    onRequest={noop}
    onNew={handleNew}
    includeNewThread
  />
);

const nestedTrail = [
  { key: "all", label: "Top", target: null },
  {
    key: "terran",
    label: "Terran Labs",
    target: { kind: "folder" as const, folderId: "terran" },
  },
  {
    key: "redwood",
    label: "Mira",
    target: { kind: "folder" as const, folderId: "redwood" },
  },
];
const wideBox = { width: 320 } as const;
const mergedFocusOn = vi.fn();
const mergedFocusController = {
  focus: { kind: "folder" as const, folderId: "redwood" },
  focusOn: mergedFocusOn,
};

it("keeps standalone (Strata) breadcrumb single-row, unindented at the Home/Top icon, with only a single ⋮ menu holding New thread", async () => {
  await page.viewport(360, 780);
  requested.length = 0;
  const container = mount(
    <QueryClientProvider client={new QueryClient()}>
      <PortalProvider>
        <SidebarWidthContext.Provider value={220}>
          <SidebarFocusProvider value={focusValue}>
            <div style={narrowBox} data-testid="narrow-sidebar">
              <SidebarFocusBreadcrumb trail={trail} actions={menuActions} standalone />
            </div>
          </SidebarFocusProvider>
        </SidebarWidthContext.Provider>
      </PortalProvider>
    </QueryClientProvider>,
  );

  const sidebarRect = container
    .querySelector('[data-testid="narrow-sidebar"]')!
    .getBoundingClientRect();
  const breadcrumb = container.querySelector('[data-testid="sidebar-focus-breadcrumb"]')!;
  const breadcrumbRect = breadcrumb.getBoundingClientRect();
  const rootCrumbRect = container
    .querySelector('[data-testid="sidebar-focus-crumb-all"]')!
    .getBoundingClientRect();
  const currentRect = container
    .querySelector('[data-testid="sidebar-focus-current"]')!
    .getBoundingClientRect();

  // Home/Top breadcrumb sits flush at level 0 (never indented beyond SIDEBAR_ROW_INSET).
  expect(Math.round(breadcrumbRect.left - sidebarRect.left)).toBe(0);
  expect(Math.round(rootCrumbRect.left - breadcrumbRect.left)).toBeLessThanOrEqual(
    SIDEBAR_ROW_INSET + 2,
  );

  // Stays strictly on one row even at 220px phone width with a long folder title.
  expect(
    Math.abs(
      rootCrumbRect.top + rootCrumbRect.height / 2 - (currentRect.top + currentRect.height / 2),
    ),
  ).toBeLessThanOrEqual(4);
  expect(breadcrumbRect.height).toBeLessThanOrEqual(52);

  // Only a single ⋮ button sits on the right (no standalone persistent + button).
  expect(container.querySelector('[data-testid="sidebar-focus-persistent-actions"]')).toBeNull();
  const actionButtons = container.querySelectorAll(
    '[data-testid="sidebar-focus-actions"] [role="button"]',
  );
  expect(actionButtons.length).toBe(1);
});

it("merges focus breadcrumb into the Threads heading (no Top layer), wraps Active/All, and overlays ⋮ with a fade scrim over All on desktop hover", async () => {
  await page.viewport(1280, 800);
  requested.length = 0;
  mergedFocusOn.mockReset();
  const container = mount(
    <QueryClientProvider client={new QueryClient()}>
      <PortalProvider>
        <SidebarModelProvider>
          <SidebarWidthContext.Provider value={320}>
            <SidebarFocusProvider value={mergedFocusController}>
              <div style={wideBox} data-testid="wide-sidebar">
                <ThreadSectionHeading />
                <SidebarFocusBreadcrumb trail={nestedTrail} actions={menuActions} />
              </div>
            </SidebarFocusProvider>
          </SidebarWidthContext.Provider>
        </SidebarModelProvider>
      </PortalProvider>
    </QueryClientProvider>,
  );

  // Only one merged heading row: no separate Top breadcrumb row.
  const heading = container.querySelector('[data-testid="sidebar-focus-breadcrumb"]')!;
  expect(heading).not.toBeNull();
  expect(heading.textContent).toContain("Threads");
  expect(heading.textContent).toContain("Terran Labs");
  expect(heading.textContent).toContain("Mira");
  expect(heading.textContent).not.toContain("Top");

  // Active / All sits inside the same heading and the right-edge fade scrim sits beside ⋮ on desktop.
  await vi.waitFor(() => {
    expect(heading.querySelector('[data-testid="thread-section-choice"]')).not.toBeNull();
    expect(heading.querySelector('[data-testid="sidebar-focus-menu-fade"]')).not.toBeNull();
    expect(heading.querySelector('[data-testid="sidebar-focus-actions"]')).not.toBeNull();
  });

  // Clicking Threads clears focus back to the top level.
  await userEvent.click(container.querySelector('[data-testid="sidebar-focus-crumb-all"]')!);
  expect(mergedFocusOn).toHaveBeenCalledWith(null);

  // Clicking the ancestor crumb focuses Terran Labs.
  await userEvent.click(container.querySelector('[data-testid="sidebar-focus-crumb-terran"]')!);
  expect(mergedFocusOn).toHaveBeenCalledWith({ kind: "folder", folderId: "terran" });

  // Clicking ⋮ opens the folder menu containing New thread.
  await userEvent.click(page.getByTestId("folder-sidebar-menu-redwood"));
  await vi.waitFor(() => {
    expect(
      document.querySelector('[data-testid="folder-sidebar-menu-redwood-new-thread"]'),
    ).not.toBeNull();
  });
});

it("places ⋮ immediately to the left of Active/All on touch with no fade scrim covering All", async () => {
  await page.viewport(390, 844);
  requested.length = 0;
  mergedFocusOn.mockReset();
  const container = mount(
    <QueryClientProvider client={new QueryClient()}>
      <PortalProvider>
        <SidebarModelProvider>
          <SidebarWidthContext.Provider value={320}>
            <SidebarFocusProvider value={mergedFocusController}>
              <div style={wideBox} data-testid="touch-sidebar">
                <ThreadSectionHeading />
                <SidebarFocusBreadcrumb trail={nestedTrail} actions={menuActions} />
              </div>
            </SidebarFocusProvider>
          </SidebarWidthContext.Provider>
        </SidebarModelProvider>
      </PortalProvider>
    </QueryClientProvider>,
  );

  const heading = container.querySelector('[data-testid="sidebar-focus-breadcrumb"]')!;
  await vi.waitFor(() => {
    expect(heading.querySelector('[data-testid="sidebar-focus-menu-fade"]')).toBeNull();
    const actionsEl = heading.querySelector('[data-testid="sidebar-focus-actions"]')!;
    const choiceEl = heading.querySelector('[data-testid="thread-section-choice"]')!;
    expect(actionsEl).not.toBeNull();
    expect(choiceEl).not.toBeNull();
    const actionsRect = actionsEl.getBoundingClientRect();
    const choiceRect = choiceEl.getBoundingClientRect();
    expect(actionsRect.right).toBeLessThanOrEqual(choiceRect.left + 1);
  });
});
