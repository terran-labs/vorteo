import React, { act, memo } from "react";
import { createRoot, type Root } from "react-dom/client";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { SidebarCanExpandContext } from "@/components/sidebar/sidebar-width";
import { FloatingPanelPortalHost } from "@/components/ui/floating-panel-portal";
import { FolderRail } from "./folder-rail";
import { FolderPreviewProvider, FolderRowHoverCard } from "./folder-rail-preview";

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

const entries = [{ folderId: "kitchen", name: "Kitchen", pinned: false, placeKey: null }];
const placeNames: ReadonlyMap<string, string> = new Map();
const previewFolderNode = {
  kind: "folder" as const,
  key: "folder:kitchen",
  folder: { id: "kitchen", name: "Kitchen", parentId: null, createdAt: "2026-12-01T00:00:00Z" },
  pinned: false,
  collapsed: true,
  children: [
    {
      kind: "folder" as const,
      key: "folder:pantry",
      folder: {
        id: "pantry",
        name: "Pantry",
        parentId: "kitchen",
        createdAt: "2026-12-01T00:00:00Z",
      },
      pinned: false,
      collapsed: false,
      children: [],
    },
  ],
};
const previewData = {
  folders: new Map([["kitchen", previewFolderNode]]),
  rollups: new Map(),
  marks: { folders: new Map(), threads: new Set<string>() },
  workspaceEntries: new Map(),
  placeNames,
};
const selected: string[] = [];

function select(folderId: string) {
  selected.push(folderId);
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  // App sources compile against the classic JSX runtime, which expects React on the global.
  vi.stubGlobal("React", React);
  selected.length = 0;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  vi.restoreAllMocks();
  act(() => root.unmount());
  container.remove();
});

function mountRail(canExpand: boolean, onExpand = vi.fn()) {
  act(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <PortalProvider>
          <SidebarCanExpandContext value={canExpand}>
            <FolderRail
              header={null}
              footer={null}
              entries={entries}
              placeNames={placeNames}
              onSelectFolder={select}
              onExpand={onExpand}
              previewData={previewData}
            />
          </SidebarCanExpandContext>
        </PortalProvider>
      </QueryClientProvider>,
    ),
  );
  return { trigger: page.getByTestId("sidebar-rail-threads"), onExpand };
}

it("replaces individual folder tiles with a single Threads icon that opens an interactive Threads popover", async () => {
  await page.viewport(1280, 800);
  const { trigger, onExpand } = mountRail(true);

  expect(document.querySelector('[data-testid="folder-rail-kitchen"]')).toBeNull();
  expect(document.querySelector('[data-testid="sidebar-rail-threads-dot"]')).toBeNull();

  await userEvent.click(trigger);
  await expect
    .poll(() => document.querySelector('[data-testid="sidebar-rail-threads-panel"]')?.textContent)
    .toContain("Kitchen");

  // Kitchen starts collapsed in previewFolderNode; clicking it expands Pantry right inside the popover.
  await userEvent.click(page.getByText("Kitchen"));
  await expect
    .poll(() => document.querySelector('[data-testid="sidebar-rail-threads-panel"]')?.textContent)
    .toContain("Pantry");

  await userEvent.click(page.getByTestId("sidebar-rail-threads-show-in-sidebar"));
  expect(onExpand).toHaveBeenCalledTimes(1);
  await expect
    .poll(() => document.querySelector('[data-testid="sidebar-rail-threads-panel"]'))
    .toBeNull();
});

it("disables Show threads in sidebar inside the Threads popover when the window cannot expand", async () => {
  await page.viewport(1280, 800);
  const { trigger, onExpand } = mountRail(false);

  await userEvent.click(trigger);
  await expect
    .poll(
      () =>
        document.querySelector('[data-testid="sidebar-rail-threads-show-in-sidebar"]')?.textContent,
    )
    .toContain("Widen the window");
  const expandButton = page.getByTestId("sidebar-rail-threads-show-in-sidebar");
  expect(expandButton.element().getAttribute("aria-disabled")).toBe("true");
  await userEvent.click(expandButton, { force: true });
  expect(onExpand).not.toHaveBeenCalled();

  await userEvent.keyboard("{Escape}");
  await expect
    .poll(() => document.querySelector('[data-testid="sidebar-rail-threads-panel"]'))
    .toBeNull();
});

it("hides the Threads trigger while folder structure is still loading without preview data", () => {
  act(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <PortalProvider>
          <SidebarCanExpandContext value={true}>
            <FolderRail
              header={null}
              footer={null}
              entries={[]}
              placeNames={placeNames}
              onSelectFolder={select}
            />
          </SidebarCanExpandContext>
        </PortalProvider>
      </QueryClientProvider>,
    ),
  );
  expect(document.querySelector('[data-testid="sidebar-rail-threads"]')).toBeNull();
});

it("a folder row stays still while threads change, its open card follows, and Enter still folds", async () => {
  await page.viewport(1280, 800);
  let draws = 0;
  const fold = vi.fn();
  function Row() {
    draws += 1;
    return (
      <button type="button" onClick={fold}>
        Kitchen row
      </button>
    );
  }
  const HoverRow = memo(function HoverRow() {
    return (
      <FolderRowHoverCard folderId="kitchen" name="Kitchen" hasContents>
        <Row />
      </FolderRowHoverCard>
    );
  });
  function show(subfolder: string) {
    const [pantry] = previewFolderNode.children;
    const node = {
      ...previewFolderNode,
      children: [{ ...pantry, folder: { ...pantry.folder, name: subfolder } }],
    };
    act(() =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <PortalProvider>
            <FolderPreviewProvider {...previewData} folders={new Map([["kitchen", node]])}>
              <HoverRow />
            </FolderPreviewProvider>
            <FloatingPanelPortalHost />
          </PortalProvider>
        </QueryClientProvider>,
      ),
    );
  }
  const card = () =>
    document.querySelector('[data-testid="folder-row-preview-kitchen"]')?.textContent;

  show("Pantry");
  const drawn = draws;
  show("Cellar");
  expect(draws).toBe(drawn);

  await userEvent.hover(page.getByText("Kitchen row"));
  await expect.poll(card).toContain("Cellar");
  show("Attic");
  await expect.poll(card).toContain("Attic");

  await userEvent.unhover(page.getByText("Kitchen row"));
  await expect.poll(card).toBeUndefined();
  await userEvent.tab();
  await expect.poll(card).toContain("Attic");
  await userEvent.keyboard("{Enter}");
  expect(fold).toHaveBeenCalledOnce();
  expect(document.activeElement?.textContent).toBe("Kitchen row");
});

it("a big folder's preview draws what fits, and the rest as it is scrolled", async () => {
  // The card grows with the window: too few rows for a high one would leave nothing to scroll.
  await page.viewport(1280, 1400);
  const [pantry] = previewFolderNode.children;
  const shelves = Array.from({ length: 120 }, (_, i) => ({
    ...pantry,
    key: `folder:shelf-${i}`,
    folder: { ...pantry.folder, id: `shelf-${i}`, name: `Shelf ${i}` },
  }));
  const folders = new Map([["kitchen", { ...previewFolderNode, children: shelves }]]);
  act(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <PortalProvider>
          <FolderPreviewProvider {...previewData} folders={folders}>
            <FolderRowHoverCard folderId="kitchen" name="Kitchen" hasContents>
              <button type="button">Kitchen row</button>
            </FolderRowHoverCard>
          </FolderPreviewProvider>
          <FloatingPanelPortalHost />
        </PortalProvider>
      </QueryClientProvider>,
    ),
  );
  await userEvent.hover(page.getByText("Kitchen row"));
  const list = page.getByTestId("folder-rail-preview-list-kitchen");
  await expect.element(list).toHaveTextContent("Shelf 10");
  expect(list.element().textContent).not.toContain("Shelf 60");
  const panel = list.element().getBoundingClientRect();
  expect(panel.height).toBeLessThan(list.element().scrollHeight);

  await expect
    .poll(
      () => {
        list.element().scrollTop = list.element().scrollHeight;
        return list.element().textContent;
      },
      // Two more batches of rows are drawn on the way, which a loaded machine takes seconds for.
      { timeout: 15_000 },
    )
    .toContain("Shelf 119");
});
