import React, { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text } from "react-native";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { NO_OPEN_THREAD } from "@/components/sidebar/thread-outline-model";
import { PressHighlight } from "@/components/ui/press-highlight";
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
