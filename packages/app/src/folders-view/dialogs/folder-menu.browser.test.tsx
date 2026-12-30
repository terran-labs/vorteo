import React, { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import type { FolderSidebarActions } from "@/folders-view/model/actions";
import { SidebarFocusProvider } from "@/sidebar-focus/context";
import { FolderMenu } from "./folder-menu";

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
});

const noop = () => {};
const actions = {
  setFolderCollapsed: noop,
  setFolderPinned: () => true,
  setFolderPlace: () => true,
  removeFolder: () => true,
} as unknown as FolderSidebarActions;

const folder = { id: "redwood", name: "Redwood Homes", parentId: null, createdAt: "" };
const focusValue = { focus: null, focusOn: noop };

it("renders a leading icon inside every FolderMenu action row", async () => {
  await page.viewport(1280, 800);
  mount(
    <QueryClientProvider client={new QueryClient()}>
      <PortalProvider>
        <SidebarFocusProvider value={focusValue}>
          <FolderMenu
            folder={folder}
            pinned={false}
            hasPlace
            hasChildren
            collapsed={false}
            actions={actions}
            onRequest={noop}
            onNew={noop}
          />
        </SidebarFocusProvider>
      </PortalProvider>
    </QueryClientProvider>,
  );

  await userEvent.click(page.getByTestId("folder-sidebar-menu-redwood"));

  await vi.waitFor(() => {
    const items = Array.from(document.querySelectorAll('[role="menuitem"]'));
    expect(items.length).toBeGreaterThanOrEqual(8);
    for (const item of items) {
      // Every menu row renders both its leading icon slot and its label content container.
      expect(item.children.length).toBeGreaterThanOrEqual(2);
    }
  });
});
