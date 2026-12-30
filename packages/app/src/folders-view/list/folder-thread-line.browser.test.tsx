import React, { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text } from "react-native";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { NO_OPEN_THREAD } from "@/components/sidebar/thread-outline-model";
import { SIDEBAR_INDENT_UNIT, SIDEBAR_ROW_INSET } from "@/components/sidebar/indent";
import { DEFAULT_CLIENT_SETTINGS } from "@/hooks/use-settings";
import { APP_SETTINGS_QUERY_KEY } from "@/hooks/use-settings/storage";
import {
  reportSidebarScrollOffsetFromNode,
  reportSidebarTopBlockEnd,
  useSidebarScrollTop,
} from "@/components/sidebar/list-reach";
import { SidebarModelProvider } from "@/components/sidebar/sidebar-model";
import { ThreadSectionHeading } from "@/components/sidebar/thread-sections";
import { SidebarWidthContext } from "@/components/sidebar/sidebar-width";
import { PressHighlight } from "@/components/ui/press-highlight";
import { SidebarFocusProvider } from "@/sidebar-focus/context";
import { FolderRow } from "./folder-row";
import { FolderThreadLine } from "./folder-thread-line";

const navigation = vi.hoisted(() => ({ opened: [] as string[] }));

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
vi.mock("@/utils/navigate-to-agent", () => ({
  shownWorkspaceIdOf: () => null,
  navigateToAgent: ({ agentId }: { agentId: string }) => {
    navigation.opened.push(agentId);
    return agentId;
  },
}));

// App sources compile against the classic JSX runtime, which expects React on the global.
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
  navigation.opened.length = 0;
});

const row = {
  agentId: "cabinet",
  title: "Cabinet measurements",
  state: "done" as const,
  openQuestions: 0,
  enteredAt: new Date("2026-12-01T00:00:00.000Z"),
};

const pressed: string[] = [];

function pressMenu() {
  pressed.push("menu");
}

function renderMenu(title: string) {
  return (
    <PressHighlight
      accessibilityRole="button"
      accessibilityLabel={`Move ${title}`}
      onPress={pressMenu}
      testID="folder-thread-menu"
    >
      <Text>Move</Text>
    </PressHighlight>
  );
}

it("L1 a control in the thread line's trailing slot is not inside the line's button and never opens the thread", async () => {
  // The existing thread line reads the query client for its archive action.
  const container = mount(
    <QueryClientProvider client={new QueryClient()}>
      <PortalProvider>
        <FolderThreadLine
          serverId="host"
          workspaceId="oak"
          open={NO_OPEN_THREAD}
          row={row}
          indentLevel={1}
          placeKey={null}
          placeName=""
          renderMenu={renderMenu}
        />
      </PortalProvider>
    </QueryClientProvider>,
  );

  const line = container.querySelector('[data-testid="sidebar-workspace-thread-cabinet"]');
  const rowEl = container.querySelector('[data-testid="folder-thread-row-cabinet"]')!;
  expect(line?.querySelector('[data-testid="folder-thread-menu"]')).toBeNull();
  await userEvent.hover(rowEl);
  await userEvent.click(page.getByTestId("folder-thread-menu"));
  expect(pressed).toEqual(["menu"]);
  expect(navigation.opened).toEqual([]);
  await userEvent.click(page.getByTestId("sidebar-workspace-thread-cabinet"));
  expect(navigation.opened).toEqual(["cabinet"]);
});

const noop = () => {};
const lifeFolder = { id: "life", name: "Life", parentId: null, createdAt: "" };
const lifeParent = {
  threadKey: "t:host:cabinet",
  folded: true,
  focused: false,
  count: 2,
  needYou: 0,
  working: 0,
};
const lifeNewButton = (
  <PressHighlight onPress={noop} testID="folder-sidebar-new-life">
    <Text>+</Text>
  </PressHighlight>
);
const renderLifeMenu = () => (
  <PressHighlight onPress={noop} testID="folder-sidebar-menu-life">
    <Text>⋮</Text>
  </PressHighlight>
);
const focusValue = { focus: null, focusOn: noop };
const narrowHeadingBox = { width: 220 } as const;
const veryNarrowHeadingBox = { width: 120 } as const;

it("hides inline New and Focus buttons on touch sidebar rows, leaving only the ⋮ menu", async () => {
  await page.viewport(390, 844);
  const container = mount(
    <QueryClientProvider client={new QueryClient()}>
      <PortalProvider>
        <SidebarFocusProvider value={focusValue}>
          <FolderRow
            folder={lifeFolder}
            isProject={false}
            collapsed={false}
            hasChildren
            depth={0}
            state={null}
            threadCount={3}
            summary={null}
            wantsYou={false}
            placeKey={null}
            placeName=""
            onToggle={noop}
            newButton={lifeNewButton}
            renderMenu={renderLifeMenu}
          />
          <FolderThreadLine
            serverId="host"
            workspaceId="oak"
            open={NO_OPEN_THREAD}
            row={row}
            indentLevel={0}
            placeKey={null}
            placeName=""
            parent={lifeParent}
            renderMenu={renderMenu}
          />
        </SidebarFocusProvider>
      </PortalProvider>
    </QueryClientProvider>,
  );

  expect(container.querySelector('[data-testid="folder-sidebar-menu-life"]')).not.toBeNull();
  expect(container.querySelector('[data-testid="folder-sidebar-new-life"]')).toBeNull();
  expect(container.querySelector('[data-testid="folder-sidebar-focus-life"]')).toBeNull();
  expect(container.querySelector('[data-testid="folder-thread-menu"]')).not.toBeNull();
  expect(container.querySelector('[data-testid="folder-thread-focus-cabinet"]')).toBeNull();
});

it("keeps the Threads heading fading beside Active / All at 220px and centers Active / All only when even icon + toggle cannot fit", async () => {
  await page.viewport(1280, 800);
  const narrow = mount(
    <QueryClientProvider client={new QueryClient()}>
      <SidebarModelProvider>
        <SidebarWidthContext.Provider value={236}>
          <div style={narrowHeadingBox}>
            <ThreadSectionHeading />
          </div>
        </SidebarWidthContext.Provider>
      </SidebarModelProvider>
    </QueryClientProvider>,
  );

  await vi.waitFor(() => {
    const heading = narrow.querySelector('[data-testid="thread-section-heading"]')!;
    expect(heading.textContent).toContain("Threads");
    expect(narrow.querySelector('[data-testid="thread-section-choice"]')).not.toBeNull();
  });

  const veryNarrow = mount(
    <QueryClientProvider client={new QueryClient()}>
      <SidebarModelProvider>
        <SidebarWidthContext.Provider value={140}>
          <div style={veryNarrowHeadingBox}>
            <ThreadSectionHeading />
          </div>
        </SidebarWidthContext.Provider>
      </SidebarModelProvider>
    </QueryClientProvider>,
  );

  await vi.waitFor(() => {
    const heading = veryNarrow.querySelector('[data-testid="thread-section-heading"]')!;
    expect(heading.textContent).not.toContain("Threads");
    expect(veryNarrow.querySelector('[data-testid="thread-section-choice"]')).not.toBeNull();
  });
});

const nestedFolder = { id: "nested", name: "Cabinetry", parentId: "life", createdAt: "" };
const openTrimThread = { agentId: "trim", ancestorIds: new Set<string>() };
const nestedRow = {
  agentId: "trim",
  title: "Trim list",
  state: "done" as const,
  openQuestions: 0,
  enteredAt: new Date("2026-12-01T00:00:00.000Z"),
};
const indentListBox = { width: 280 } as const;

it("indents folder and thread background highlight surfaces at their indent level in both mark and word modes", async () => {
  await page.viewport(1280, 800);

  for (const sidebarRows of ["mark", "word"] as const) {
    const queryClient = new QueryClient();
    queryClient.setQueryData(APP_SETTINGS_QUERY_KEY, {
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarRows,
    });

    const container = mount(
      <QueryClientProvider client={queryClient}>
        <PortalProvider>
          <SidebarFocusProvider value={focusValue}>
            <div style={indentListBox} data-testid="indent-list">
              <FolderRow
                folder={lifeFolder}
                isProject={false}
                collapsed={false}
                hasChildren
                depth={1}
                state={null}
                threadCount={2}
                summary={null}
                wantsYou={false}
                placeKey={null}
                placeName=""
                onToggle={noop}
                newButton={null}
              />
              <FolderRow
                folder={nestedFolder}
                isProject={false}
                collapsed={false}
                hasChildren
                depth={2}
                state={null}
                threadCount={1}
                summary={null}
                wantsYou={false}
                placeKey={null}
                placeName=""
                onToggle={noop}
                onOpen={noop}
                newButton={null}
              />
              <FolderThreadLine
                serverId="host"
                workspaceId="oak"
                open={NO_OPEN_THREAD}
                row={row}
                indentLevel={1}
                placeKey={null}
                placeName=""
              />
              <FolderThreadLine
                serverId="host"
                workspaceId="oak"
                open={openTrimThread}
                row={nestedRow}
                indentLevel={2}
                placeKey={null}
                placeName=""
              />
            </div>
          </SidebarFocusProvider>
        </PortalProvider>
      </QueryClientProvider>,
    );

    const listLeft = container
      .querySelector('[data-testid="indent-list"]')!
      .getBoundingClientRect().left;
    const level1FolderSurface = container.querySelector(
      '[data-testid="folder-sidebar-folder-life"]',
    )!.parentElement!;
    const level2FolderSurface = container.querySelector(
      '[data-testid="folder-sidebar-folder-nested"]',
    )!.parentElement!;
    const level2Arrow = container.querySelector('[data-testid="folder-sidebar-arrow-nested"]')!;
    const level1ThreadSurface = container.querySelector(
      '[data-testid="folder-thread-row-cabinet"]',
    )!;
    const level2ThreadSurface = container.querySelector('[data-testid="folder-thread-row-trim"]')!;
    const level2ThreadInner = container.querySelector(
      '[data-testid="sidebar-workspace-thread-trim"]',
    )!;

    expect(Math.round(level1FolderSurface.getBoundingClientRect().left - listLeft)).toBe(
      SIDEBAR_INDENT_UNIT,
    );
    expect(Math.round(level2FolderSurface.getBoundingClientRect().left - listLeft)).toBe(
      2 * SIDEBAR_INDENT_UNIT,
    );
    // Space arrow sits over the leading icon inside the already-indented floating folder row.
    expect(
      Math.round(
        level2Arrow.getBoundingClientRect().left - level2FolderSurface.getBoundingClientRect().left,
      ),
    ).toBeLessThanOrEqual(SIDEBAR_ROW_INSET);

    expect(Math.round(level1ThreadSurface.getBoundingClientRect().left - listLeft)).toBe(
      SIDEBAR_INDENT_UNIT,
    );
    expect(Math.round(level2ThreadSurface.getBoundingClientRect().left - listLeft)).toBe(
      2 * SIDEBAR_INDENT_UNIT,
    );
    // Inner thread button starts right after the row's own inset (plus Strata's 16px tree rail in
    // mark mode) and never double-indents beyond the row surface's left edge.
    expect(
      Math.round(
        level2ThreadInner.getBoundingClientRect().left -
          level2ThreadSurface.getBoundingClientRect().left,
      ),
    ).toBe(sidebarRows === "mark" ? SIDEBAR_ROW_INSET + 10 + SIDEBAR_ROW_INSET : SIDEBAR_ROW_INSET);
  }
});

it("tracks when scrolling passes the top block boundary", () => {
  const panel = { isConnected: true, offsetTop: 0, offsetHeight: 280 } as HTMLElement;
  try {
    reportSidebarTopBlockEnd(280);

    reportSidebarScrollOffsetFromNode({ scrollTop: 0 } as HTMLElement, panel);
    expect(useSidebarScrollTop.getState().pastTopBlock).toBe(false);

    reportSidebarScrollOffsetFromNode({ scrollTop: 279 } as HTMLElement, panel);
    expect(useSidebarScrollTop.getState().pastTopBlock).toBe(false);

    reportSidebarScrollOffsetFromNode({ scrollTop: 280 } as HTMLElement, panel);
    expect(useSidebarScrollTop.getState().pastTopBlock).toBe(true);
  } finally {
    reportSidebarTopBlockEnd(0);
  }
});
