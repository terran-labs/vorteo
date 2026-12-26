import React, { act, Profiler, useCallback, useMemo, useState, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { View } from "react-native";
import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { applyVortonWeb } from "@/appearance/vorton-web.web";
import { WorkspaceRowInner } from "@/components/sidebar-workspace-list";
import { SIDEBAR_WORKSPACE_HOVER_GROUP } from "@/components/sidebar/row-tone";
import { SidebarWidthContext } from "@/components/sidebar/sidebar-width";
import { SidebarWorkspaceRowContent } from "@/components/sidebar/sidebar-workspace-row-content";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import { DEFAULT_CLIENT_SETTINGS, type AppSettings } from "@/hooks/use-settings";
import { APP_SETTINGS_QUERY_KEY } from "@/hooks/use-settings/storage";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { useSidebarThreadOrderStore } from "@/stores/sidebar-thread-order-store";
import { useSidebarThreadFoldStore } from "@/stores/sidebar-thread-fold-store";
import {
  WorkspaceThreadFoldToggle,
  WorkspaceThreadLine,
  WorkspaceThreadLines,
} from "@/components/sidebar/workspace-thread-rows";
import { activeRelativeTimeTickerCount } from "@/utils/relative-time-ticker";
import { describeStartTime, formatMessageTimestamp } from "@/utils/time";

const navigation = vi.hoisted(() => ({ opened: [] as string[] }));

vi.mock("lucide-react-native", async (importOriginal) => {
  const actual = await importOriginal<typeof import("lucide-react-native")>();
  const svgIcon =
    (d: string) =>
    ({ size = 14, color = "currentColor" }: { size?: number; color?: string }) => (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke={color}
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d={d} />
      </svg>
    );
  return {
    ...actual,
    ChevronRight: svgIcon("m9 18 6-6-6-6"),
    ChevronDown: svgIcon("m6 9 6 6 6-6"),
    MoreVertical: ({ size = 14, color = "currentColor" }: { size?: number; color?: string }) => (
      <svg width={size} height={size} viewBox="0 0 24 24" fill={color}>
        <circle cx={12} cy={5} r={1.8} />
        <circle cx={12} cy={12} r={1.8} />
        <circle cx={12} cy={19} r={1.8} />
      </svg>
    ),
    CircleAlert: ({
      size = 14,
      color = "#ffffff",
      fill = "#d97706",
    }: {
      size?: number;
      color?: string;
      fill?: string;
    }) => (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill={fill}
        stroke={color}
        strokeWidth={2}
      >
        <circle cx={12} cy={12} r={10} />
        <line x1={12} y1={8} x2={12} y2={12} />
        <line x1={12} y1={16} x2={12.01} y2={16} />
      </svg>
    ),
    CircleX: ({
      size = 14,
      color = "#ffffff",
      fill = "#dc2626",
    }: {
      size?: number;
      color?: string;
      fill?: string;
    }) => (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill={fill}
        stroke={color}
        strokeWidth={2}
      >
        <circle cx={12} cy={12} r={10} />
        <path d="m15 9-6 6" />
        <path d="m9 9 6 6" />
      </svg>
    ),
    MessageCircleQuestion: svgIcon(
      "M7.9 20A9 9 0 1 0 4 16.1L2 22Z M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3 M12 17h.01",
    ),
  };
});
vi.mock("expo-router", () => {
  const router = { push: () => undefined, replace: () => undefined, back: () => undefined };
  return {
    router,
    useRouter: () => router,
    usePathname: () => "/",
    useLocalSearchParams: () => ({}),
    useGlobalSearchParams: () => ({}),
    useSegments: () => [],
    useRootNavigationState: () => ({ key: "root" }),
    useNavigationContainerRef: () => ({ current: null }),
    useFocusEffect: () => undefined,
    Stack: () => null,
    Redirect: () => null,
    ExpoRoot: () => null,
    Link: ({ children }: { children?: React.ReactNode }) => children ?? null,
  };
});
vi.mock("react-native-draggable-flatlist", () => ({
  NestableScrollContainer: ({ children }: { children?: React.ReactNode }) => children ?? null,
}));
vi.mock("@/hooks/use-archive-agent", () => ({
  ARCHIVE_AGENT_PENDING_QUERY_KEY: ["archive-agent-pending"],
  toArchiveKey: ({ serverId, agentId }: { serverId: string; agentId: string }) =>
    `${serverId}:${agentId}`,
  readPendingState: () => ({}),
  selectPendingArchiveAgentIds: () => new Set<string>(),
  setAgentArchiving: () => undefined,
  isAgentArchiving: () => false,
  removeAgentFromListPayload: (value: unknown) => value,
  removeAgentFromCachedLists: () => undefined,
  markAgentArchivedInHistoryPayload: (value: unknown) => value,
  markAgentArchivedInHistoryCache: () => undefined,
  clearArchiveAgentPending: () => undefined,
  applyArchivedAgentCloseResults: () => undefined,
  usePendingArchiveState: () => ({}),
  usePendingArchiveAgentKeys: () => new Set<string>(),
  usePendingArchiveAgentIds: () => new Set<string>(),
  useArchiveAgent: () => ({ mutate: () => undefined, isPending: false }),
}));
vi.mock("@/utils/navigate-to-agent", () => ({
  navigateToAgent: ({ agentId }: { agentId: string }) => {
    navigation.opened.push(agentId);
    return agentId;
  },
}));
const STATE_WORDS: Record<string, string> = {
  "sidebar.statusBucket.needsInput": "Needs input",
  "sidebar.statusBucket.working": "Working",
  "sidebar.statusBucket.done": "Done",
  "sidebar.statusBucket.attention": "Attention",
  "sidebar.statusBucket.failed": "Failed",
  "sidebar.workspace.actions.menu": "Workspace actions",
  "sidebar.workspace.actions.more": "Workspace actions",
};
vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => undefined },
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      const value = params?.count ?? params?.time;
      return STATE_WORDS[key] ?? (value === undefined ? key : `${key}:${String(value)}`);
    },
  }),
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
  useSidebarThreadFoldStore.setState({ openWorkspaceKeys: new Set() });
});

const OPEN_TURN = { phase: "open", turnId: "t", startedAt: null, cancellationRequestId: null };
const IDLE_TURN = { phase: "idle", cancellationRequestId: null };

function thread(id: string, workspaceId: string, overrides: Partial<Agent> = {}): Agent {
  return {
    id,
    workspaceId,
    title: id,
    status: "idle",
    turn: IDLE_TURN,
    pendingPermissions: [],
    requiresAttention: false,
    attentionReason: null,
    attentionTimestamp: null,
    archivedAt: null,
    parentAgentId: null,
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    labels: {},
    ...overrides,
  } as unknown as Agent;
}

function seed(agents: Agent[]): void {
  useSessionStore.setState(
    (state) =>
      ({
        sessions: {
          ...state.sessions,
          srv: {
            projects: new Map(),
            workspaces: new Map(),
            agents: new Map(agents.map((agent) => [agent.id, agent])),
          },
        },
      }) as never,
  );
}

function workspace(workspaceId: string): SidebarWorkspaceEntry {
  return {
    serverId: "srv",
    workspaceId,
    workspaceKey: `srv:${workspaceId}`,
  } as unknown as SidebarWorkspaceEntry;
}

/** The workspace row's pre-navigation callback: on a phone it hides the sidebar. */
function hideSidebar(): void {
  navigation.opened.push("sidebar hidden");
}

function Row({ entry }: { entry: SidebarWorkspaceEntry }) {
  return (
    <>
      <WorkspaceThreadFoldToggle workspace={entry} />
      <WorkspaceThreadLines workspace={entry} onBeforeNavigate={hideSidebar} />
    </>
  );
}

/** React commits per profiled workspace row, for the re-render test. */
const commits: Record<string, number> = { a: 0, b: 0 };

function countCommit(id: string): void {
  commits[id] = (commits[id] ?? 0) + 1;
}

/** A thread line archives through the app's query client, which root-app.tsx provides. */
function mountRows(node: ReactElement): HTMLDivElement {
  return mount(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>);
}

describe("folding a workspace's threads out in the sidebar", () => {
  it("shows the thread count, folds the threads out in order of need, and opens one", () => {
    seed([
      thread("working", "w", { status: "running", turn: OPEN_TURN as Agent["turn"] }),
      thread("asking", "w", {
        pendingPermissions: [
          { id: "p", provider: "codex", name: "shell", kind: "tool", input: {} },
        ],
      } as Partial<Agent>),
      thread("quiet", "w"),
    ]);
    const container = mountRows(<Row entry={workspace("w")} />);
    const toggle = container.querySelector(
      '[data-testid="sidebar-workspace-threads-toggle-srv:w"]',
    ) as HTMLElement | null;
    expect(toggle?.textContent).toContain("3");
    expect(toggle?.getAttribute("aria-label")).toBe("sidebar.threads.show:3");

    act(() => toggle?.click());
    const lines = [
      ...container.querySelectorAll('[data-testid^="sidebar-workspace-thread-"]'),
    ].filter((element) =>
      /^sidebar-workspace-thread-[a-z]+$/.test(element.getAttribute("data-testid") ?? ""),
    );
    expect(lines.map((line) => line.getAttribute("data-testid"))).toEqual([
      "sidebar-workspace-thread-asking",
      "sidebar-workspace-thread-working",
      "sidebar-workspace-thread-quiet",
    ]);
    expect(
      lines.map((line) =>
        line
          .querySelector('[data-testid^="sidebar-workspace-thread-mark-"]')
          ?.getAttribute("data-testid"),
      ),
    ).toEqual([
      "sidebar-workspace-thread-mark-needs_input",
      "sidebar-workspace-thread-mark-running",
      "sidebar-workspace-thread-mark-done",
    ]);
    expect(toggle?.getAttribute("aria-label")).toBe("sidebar.threads.hide");

    // Like the workspace row, a line lets the sidebar close before the thread opens.
    act(() => (lines[0] as HTMLElement).click());
    expect(navigation.opened).toEqual(["sidebar hidden", "asking"]);
  });

  it("keeps threads in creation order through a turn and can switch to recent activity", async () => {
    const client = new QueryClient();
    client.setQueryData(APP_SETTINGS_QUERY_KEY, {
      ...DEFAULT_CLIENT_SETTINGS,
      threadOrder: "newest",
    });
    const order = useSidebarThreadOrderStore.getState();
    const older = thread("older", "w", { createdAt: new Date("2025-12-01T00:00:00.000Z") });
    const newer = thread("newer", "w", { createdAt: new Date("2025-12-02T00:00:00.000Z") });
    const working = {
      ...older,
      turn: OPEN_TURN as Agent["turn"],
      status: "running",
      lastActivityAt: new Date("2026-01-02T00:00:00.000Z"),
    } satisfies Agent;
    try {
      order.setMode("created");
      seed([working, newer]);
      useSidebarThreadFoldStore.setState({ openWorkspaceKeys: new Set(["srv:w"]) });
      const container = mount(
        <QueryClientProvider client={client}>
          <Row entry={workspace("w")} />
        </QueryClientProvider>,
      );
      const threadIds = () =>
        Array.from(
          container.querySelectorAll(
            '[data-testid="sidebar-workspace-thread-older"], [data-testid="sidebar-workspace-thread-newer"]',
          ),
          (line) => line.getAttribute("data-testid"),
        );
      const expected = ["sidebar-workspace-thread-newer", "sidebar-workspace-thread-older"];
      expect(threadIds()).toEqual(expected);
      await act(async () => {
        seed([{ ...working, turn: older.turn, status: "idle" }, newer]);
      });
      expect(threadIds()).toEqual(expected);
      await act(async () => {
        order.toggleMode();
      });
      expect(threadIds()).toEqual(expected.toReversed());
    } finally {
      await act(async () => {
        order.setMode(order.mode);
      });
    }
  });

  // Rows for every workspace are rebuilt when any agent on the host changes. A row must keep
  // its previous list while it shows the same thing, or one title edit re-renders the sidebar.
  it("re-renders only the workspace whose thread changed", () => {
    const threads = [thread("a1", "a"), thread("a2", "a"), thread("b1", "b"), thread("b2", "b")];
    seed(threads);
    mountRows(
      <>
        <Profiler id="a" onRender={countCommit}>
          <Row entry={workspace("a")} />
        </Profiler>
        <Profiler id="b" onRender={countCommit}>
          <Row entry={workspace("b")} />
        </Profiler>
      </>,
    );
    commits.a = 0;
    commits.b = 0;

    act(() => seed([thread("a1", "a", { title: "Renamed" }), ...threads.slice(1)]));

    expect(commits.a).toBeGreaterThan(0);
    expect(commits.b).toBe(0);
  });

  it("offers nothing to fold for a workspace with one thread", () => {
    seed([thread("only", "solo")]);
    const container = mountRows(<Row entry={workspace("solo")} />);
    expect(container.querySelector('[data-testid^="sidebar-workspace-threads-"]')).toBeNull();
  });
});

describe("sidebar rows as glyphs", () => {
  function mountWithSettings(settings: Partial<AppSettings>): HTMLDivElement {
    const client = new QueryClient();
    client.setQueryData(APP_SETTINGS_QUERY_KEY, { ...DEFAULT_CLIENT_SETTINGS, ...settings });
    seed([
      thread("working", "w", { status: "running", turn: OPEN_TURN as Agent["turn"] }),
      thread("quiet", "w"),
    ]);
    useSidebarThreadFoldStore.setState({ openWorkspaceKeys: new Set(["srv:w"]) });
    return mount(
      <QueryClientProvider client={client}>
        <Row entry={workspace("w")} />
      </QueryClientProvider>,
    );
  }
  function line(container: HTMLDivElement): HTMLElement {
    const found = container.querySelector<HTMLElement>(
      '[data-testid="sidebar-workspace-thread-working"]',
    );
    if (!found) throw new Error("The working thread's line is not rendered");
    return found;
  }

  it("keeps the state word on the line when the setting asks for words", () => {
    const container = mountWithSettings({ sidebarRows: "word" });
    expect(line(container).textContent).toContain("Working");
    expect(container.querySelector('[data-testid^="sidebar-guide-"]')).toBeNull();
  });

  it("draws the state as a mark alone on a tree line by default, and still says it to a reader", () => {
    const container = mountWithSettings({});
    expect(line(container).textContent).not.toContain("Working");
    expect(line(container).getAttribute("aria-label")).toContain("Working");
    expect(
      line(container).querySelector('[data-testid="sidebar-workspace-thread-mark-running"]'),
    ).not.toBeNull();
    // Every line hangs off the tree line; none is lit while no thread of this workspace is open.
    expect(container.querySelector('[data-testid="sidebar-guide-working"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sidebar-guide-quiet"]')).not.toBeNull();
    expect(container.querySelector('[data-testid^="sidebar-selected-guide-"]')).toBeNull();
    // The line still opens its thread.
    act(() => line(container).click());
    expect(navigation.opened).toEqual(["sidebar hidden", "working"]);
  });
});

function fullWorkspace(
  workspaceId: string,
  name: string,
  statusBucket: SidebarWorkspaceEntry["statusBucket"] = "done",
): SidebarWorkspaceEntry {
  return {
    serverId: "srv",
    workspaceId,
    workspaceKey: `srv:${workspaceId}`,
    projectId: "proj-harbor",
    projectViewKey: "srv:/workspace/harbor",
    projectName: "Harbor",
    projectRootPath: "/workspace/harbor",
    workspaceKind: "local_checkout",
    workspaceDirectory: `/workspace/harbor/${workspaceId}`,
    workspaceDirectoryLabel: `~/dev/harbor/${workspaceId}`,
    name,
    currentBranch: "main",
    statusBucket,
    statusEnteredAt: null,
    diffStat: null,
    scripts: [],
    labels: [],
    prHint: null,
    protected: false,
    archivingAt: null,
    factoryMembership: null,
    systemMembership: null,
  } as unknown as SidebarWorkspaceEntry;
}

const rowHoverGroupClass = `vorteo-hover-${SIDEBAR_WORKSPACE_HOVER_GROUP}`;
// Stands in for the sidebar's edge, which cuts off whatever leaves the row.
const clippedRowStyle = { overflow: "clip" } as const;
const noopArchive = (): void => undefined;

function ProductionSidebarRows({
  alpha,
  harbor,
  width = 320,
  indentLevel = 0,
}: {
  alpha: SidebarWorkspaceEntry;
  harbor: SidebarWorkspaceEntry;
  width?: number;
  indentLevel?: number;
}) {
  const [selectedId, setSelectedId] = useState(alpha.workspaceId);
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  );
  const frameStyle = useMemo(() => ({ width }), [width]);
  const panelStyle = useMemo(
    () => ({
      width,
      padding: 12,
      backgroundColor: "#f7f7f8",
      gap: 4,
    }),
    [width],
  );
  const selectAlpha = useCallback(() => setSelectedId(alpha.workspaceId), [alpha.workspaceId]);
  const selectHarbor = useCallback(() => setSelectedId(harbor.workspaceId), [harbor.workspaceId]);
  return (
    <PortalProvider>
      <QueryClientProvider client={queryClient}>
        <SidebarWidthContext.Provider value={width}>
          <div
            data-testid="production-sidebar-capture"
            data-selected-workspace={selectedId}
            style={frameStyle}
          >
            <View style={panelStyle}>
              <div className={rowHoverGroupClass}>
                <WorkspaceRowInner
                  workspace={alpha}
                  selected={selectedId === alpha.workspaceId}
                  shortcutNumber={null}
                  showShortcutBadge={false}
                  onPress={selectAlpha}
                  isDragging={false}
                  isArchiving={false}
                  menuController={null}
                  archiveLabel="Archive"
                  onArchive={noopArchive}
                  indentLevel={0}
                />
                <WorkspaceThreadLines workspace={alpha} indentLevel={0} />
              </div>
              <div className={rowHoverGroupClass} style={clippedRowStyle}>
                <WorkspaceRowInner
                  workspace={harbor}
                  selected={selectedId === harbor.workspaceId}
                  shortcutNumber={null}
                  showShortcutBadge={false}
                  onPress={selectHarbor}
                  isDragging={false}
                  isArchiving={false}
                  menuController={null}
                  archiveLabel="Archive"
                  onArchive={noopArchive}
                  indentLevel={indentLevel}
                />
                <WorkspaceThreadLines
                  workspace={harbor}
                  indentLevel={0}
                  onBeforeNavigate={hideSidebar}
                />
              </div>
            </View>
          </div>
        </SidebarWidthContext.Provider>
      </QueryClientProvider>
    </PortalProvider>
  );
}

describe("a row that stands outside its project", () => {
  it("shows on its project icon the state it is grouped under in the status view", () => {
    // Its turn ended, so its own status still reads Ready to review; the thread waits for an answer.
    const kitchen = fullWorkspace("kitchen", "Kitchen", "attention");
    const task = { id: "tiles", text: "Order the tiles", completed: false, source: "vorteo" };
    const question = { id: "q", status: "open", question: "Which tile?", blocks: ["tiles"] };
    const waiting = { requiresAttention: true, tasks: [task], questions: [question] };
    seed([thread("tiler", "kitchen", waiting as unknown as Partial<Agent>)]);

    const container = mountRows(
      <SidebarWorkspaceRowContent
        workspace={kitchen}
        leadingProjectName="House"
        backdrop="surfaceSidebar"
        isLoading={false}
      />,
    );
    const icon = container.querySelector('[data-testid="sidebar-row-project-icon-srv:kitchen"]');
    const marks = icon?.querySelectorAll('[data-testid^="status-mark-"]') ?? [];
    expect(Array.from(marks, (mark) => mark.getAttribute("data-testid"))).toEqual([
      "status-mark-waiting",
    ]);
  });
});

describe("production workspace row thread fold interaction", () => {
  let stopWebStyles: (() => void) | null = null;

  beforeEach(async () => {
    await page.viewport(900, 600);
    window.visualViewport?.dispatchEvent(new Event("resize"));
    window.dispatchEvent(new Event("resize"));
    stopWebStyles = applyVortonWeb(false);
  });

  afterEach(() => {
    stopWebStyles?.();
    stopWebStyles = null;
  });

  it("keeps count and caret visible and clickable beside hover actions without changing selected workspace", async () => {
    const alpha = fullWorkspace("alpha", "Alpha workspace", "done");
    const harbor = fullWorkspace("harbor", "Harbor workspace", "needs_input");
    seed([
      thread("alpha-main", "alpha", { title: "Main review" }),
      thread("asking", "harbor", {
        title: "Approve release notes",
        pendingPermissions: [
          { id: "p1", provider: "codex", name: "shell", kind: "tool", input: {} },
        ],
      } as Partial<Agent>),
      thread("working", "harbor", {
        title: "Run integration checks",
        status: "running",
        turn: OPEN_TURN as Agent["turn"],
      }),
      thread("quiet", "harbor", { title: "Update docs" }),
    ]);

    const container = mount(<ProductionSidebarRows alpha={alpha} harbor={harbor} />);
    const fixture = container.querySelector(
      '[data-testid="production-sidebar-capture"]',
    ) as HTMLElement;
    const harborRow = container.querySelector(
      '[data-testid="sidebar-workspace-row-srv:harbor"]',
    ) as HTMLElement;
    const harborNav = harborRow.querySelector(
      '[data-testid="sidebar-workspace-navigation"]',
    ) as HTMLElement;
    const alphaNav = container.querySelector(
      '[data-testid="sidebar-workspace-row-srv:alpha"] [data-testid="sidebar-workspace-navigation"]',
    ) as HTMLElement;
    const toggle = container.querySelector(
      '[data-testid="sidebar-workspace-threads-toggle-srv:harbor"]',
    ) as HTMLElement;
    await expect
      .poll(() => harborRow.querySelector('[data-testid="sidebar-menu-backdrop"]'))
      .not.toBeNull();
    const menuBackdrop = harborRow.querySelector(
      '[data-testid="sidebar-menu-backdrop"]',
    ) as HTMLElement;

    expect(harborRow).not.toBeNull();
    expect(harborNav).not.toBeNull();
    expect(alphaNav).not.toBeNull();
    expect(toggle).not.toBeNull();
    expect(menuBackdrop).not.toBeNull();
    expect(fixture.getAttribute("data-selected-workspace")).toBe("alpha");

    // Hover the production workspace row so the trailing hover actions become visible.
    await userEvent.hover(harborRow);
    await expect
      .poll(() => Number(window.getComputedStyle(menuBackdrop).opacity))
      .toBeGreaterThan(0);

    const toggleRect = toggle.getBoundingClientRect();
    const menuRect = menuBackdrop.getBoundingClientRect();
    const toggleStyle = window.getComputedStyle(toggle);
    expect(toggleRect.width).toBeGreaterThan(0);
    expect(toggleRect.height).toBeGreaterThan(0);
    expect(toggleStyle.visibility).not.toBe("hidden");
    expect(Number(toggleStyle.opacity)).toBeGreaterThan(0);
    expect(menuRect.width).toBeGreaterThan(0);
    // The count + caret and hover menu never overlap.
    const disjoint = toggleRect.right <= menuRect.left + 1 || menuRect.right <= toggleRect.left + 1;
    expect(disjoint).toBe(true);
    const hit = document.elementFromPoint(
      toggleRect.left + toggleRect.width / 2,
      toggleRect.top + toggleRect.height / 2,
    );
    expect(hit && toggle.contains(hit)).toBe(true);
    expect(toggle.querySelector("svg")).not.toBeNull();
    expect(toggle.textContent).toContain("3");

    // Clicking the count opens the folded thread lines while keeping Alpha selected.
    await userEvent.click(toggle);

    const lines = [
      ...container.querySelectorAll('[data-testid^="sidebar-workspace-thread-"]'),
    ].filter((element) =>
      /^sidebar-workspace-thread-[a-z]+$/.test(element.getAttribute("data-testid") ?? ""),
    );
    expect(lines.map((line) => line.getAttribute("data-testid"))).toEqual([
      "sidebar-workspace-thread-asking",
      "sidebar-workspace-thread-working",
      "sidebar-workspace-thread-quiet",
    ]);
    expect(fixture.getAttribute("data-selected-workspace")).toBe("alpha");

    // Clicking the workspace row itself still selects Harbor, proving row press wiring is live.
    await userEvent.click(harborRow);
    expect(fixture.getAttribute("data-selected-workspace")).toBe("harbor");
  });

  it("shortens a long name before its last activity, and keeps the menu in reach in a deep folder", async () => {
    const alpha = fullWorkspace("alpha", "Alpha workspace");
    const harbor = fullWorkspace(
      "harbor",
      "Harbor launch support for every packaged release channel",
    );
    harbor.protected = true;
    harbor.statusEnteredAt = new Date();
    seed([thread("one", "harbor"), thread("two", "harbor")]);

    const shallow = mount(<ProductionSidebarRows alpha={alpha} harbor={harbor} />);
    const time = shallow.querySelector('[data-testid="sidebar-workspace-timestamp"]');
    // Text wider than its box is cut off.
    expect(time?.scrollWidth).toBeLessThanOrEqual(time?.clientWidth ?? 0);

    // A deep folder leaves no room for the time. Hovering the menu fails if it left the row.
    const deep = mount(<ProductionSidebarRows alpha={alpha} harbor={harbor} indentLevel={12} />);
    const row = page.elementLocator(deep).getByTestId("sidebar-workspace-row-srv:harbor");
    await userEvent.hover(row.getByRole("button", { name: "Workspace actions" }), {
      timeout: 2000,
    });
  });

  it("keeps count and caret uncovered by the narrow-sidebar hover overlay menu", async () => {
    const alpha = fullWorkspace("alpha", "Alpha workspace", "done");
    const harbor = fullWorkspace("harbor", "Harbor workspace", "needs_input");
    seed([
      thread("alpha-main", "alpha", { title: "Main review" }),
      thread("asking", "harbor", {
        title: "Approve release notes",
        pendingPermissions: [
          { id: "p1", provider: "codex", name: "shell", kind: "tool", input: {} },
        ],
      } as Partial<Agent>),
      thread("working", "harbor", {
        title: "Run integration checks",
        status: "running",
        turn: OPEN_TURN as Agent["turn"],
      }),
    ]);

    const container = mount(<ProductionSidebarRows alpha={alpha} harbor={harbor} width={220} />);
    const harborRow = container.querySelector(
      '[data-testid="sidebar-workspace-row-srv:harbor"]',
    ) as HTMLElement;
    const toggle = container.querySelector(
      '[data-testid="sidebar-workspace-threads-toggle-srv:harbor"]',
    ) as HTMLElement;
    await expect
      .poll(() => harborRow.querySelector('[data-testid="sidebar-menu-backdrop"]'))
      .not.toBeNull();
    const menuBackdrop = harborRow.querySelector(
      '[data-testid="sidebar-menu-backdrop"]',
    ) as HTMLElement;

    await userEvent.hover(harborRow);
    await expect
      .poll(() => Number(window.getComputedStyle(menuBackdrop).opacity))
      .toBeGreaterThan(0);

    const toggleRect = toggle.getBoundingClientRect();
    const menuRect = menuBackdrop.getBoundingClientRect();
    expect(toggleRect.width).toBeGreaterThan(0);
    expect(toggleRect.right <= menuRect.left + 1 || menuRect.right <= toggleRect.left + 1).toBe(
      true,
    );
    const hit = document.elementFromPoint(
      toggleRect.left + toggleRect.width / 2,
      toggleRect.top + toggleRect.height / 2,
    );
    expect(hit && toggle.contains(hit)).toBe(true);
  });
});

const RUN_STARTED = new Date(2026, 4, 13, 20, 5);
const RUN_ROW = {
  agentId: "run",
  title: "Nightly",
  state: "running" as const,
  openQuestions: 0,
  enteredAt: RUN_STARTED,
  run: { runId: "run", state: "working", startedAt: RUN_STARTED.toISOString() },
};

describe("when a run in the sidebar started", () => {
  afterEach(() => vi.useRealTimers());

  it("says the same day on the line, in its tooltip and aloud after midnight", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval"] });
    vi.setSystemTime(new Date(2026, 4, 13, 23, 30));
    mountRows(
      <PortalProvider>
        <WorkspaceThreadLine serverId="srv" row={RUN_ROW} indentLevel={0} />
      </PortalProvider>,
    );
    const line = page.getByTestId("sidebar-workspace-thread-run");
    await userEvent.hover(line);
    const said = () => ({
      line: page.getByTestId("sidebar-run-start-run").element().textContent,
      aloud: line.element().getAttribute("aria-label")?.split("startedAt:")[1],
      tooltip: page.getByRole("tooltip").element().textContent?.split("startedAt:")[1],
    });
    const now = () => ({
      line: describeStartTime(RUN_STARTED).label,
      aloud: formatMessageTimestamp(RUN_STARTED),
      tooltip: formatMessageTimestamp(RUN_STARTED),
    });
    const today = now();
    expect(said()).toEqual(today);

    act(() => vi.advanceTimersByTime(60 * 60_000));
    expect(now()).not.toEqual(today);
    expect(said()).toEqual(now());
    expect(activeRelativeTimeTickerCount()).toBe(1);
  });
});
