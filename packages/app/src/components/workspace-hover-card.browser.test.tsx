import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SidebarWidthContext } from "./sidebar/sidebar-width";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";

const state = vi.hoisted(() => ({
  emptyArchiveSet: new Set<string>(),
  hosts: [
    { serverId: "srv-host", label: "Host: full account access" },
    { serverId: "srv-dev", label: "Dev container" },
    { serverId: "srv-remote", label: "Remote build box" },
  ],
  envKinds: new Map<string, "host" | "container">([
    ["srv-host", "host"],
    ["srv-dev", "container"],
  ]),
  scheduled: null as "active" | "paused" | null,
  factoryMembership: null as { installationId: string } | null,
  systemManaged: false,
  openQuestions: 0,
  queuedMessages: 0,
  activeSubagents: 0,
  threadCount: 0,
  checklistProgress: null as {
    completed: number;
    active: number;
    blocked: number;
    credit: number;
    total: number;
  } | null,
  reviewTasks: [] as { id: string; text: string; status: "review"; description?: string }[],
}));

vi.mock("@/runtime/host-runtime", () => ({
  useHosts: () => state.hosts,
  useHostRuntimeIsConnected: () => true,
}));
vi.mock("@/execution-installation/policy", () => ({
  readExecutionInstallation: () => ({
    origin: "https://example.test",
    environments: [
      { kind: "host", serverId: "srv-host" },
      { kind: "container", serverId: "srv-dev" },
    ],
  }),
  findInstallationEnvironment: (_inst: unknown, serverId: string) => {
    const kind = state.envKinds.get(serverId);
    return kind ? { kind, serverId } : null;
  },
}));
vi.mock("@/sidebar-folders/actions", () => ({
  useSidebarFoldersSupported: () => false,
}));
vi.mock("@/hooks/use-archive-agent", () => ({
  usePendingArchiveAgentIds: () => state.emptyArchiveSet,
}));
vi.mock("@/folders-view/state/thread-checklist-progress", () => ({
  selectThreadChecklistProgress: () => state.checklistProgress,
}));
vi.mock("@/sidebar-folders/store", () => ({
  EMPTY_SIDEBAR_FOLDER_STATE: { folders: {}, order: [] },
  useSidebarFolderStore: () => ({ folders: {}, order: [] }),
}));
vi.mock("@/sidebar-folders/tree", () => ({
  sidebarWorkspaceAncestry: ({ projectName }: { projectName: string }) => [projectName],
}));
vi.mock("@/hooks/use-settings", () => ({
  useAppSettings: () => ({
    settings: {
      workspaceStatusLine: "never",
      sidebarRowItems: { activityBadges: true, labels: true },
    },
  }),
}));
vi.mock("@/components/sidebar/factory-status", () => ({
  FactoryStatusLine: () => null,
  useWorkspaceStatusLine: () => null,
}));
vi.mock("@/components/sidebar/factory-instructions", () => ({
  useProjectFactory: () => ({ data: undefined }),
}));
vi.mock("@/components/sidebar-workspace-list", () => ({
  PrBadge: () => null,
}));
vi.mock("@/components/workspace-preview-rows", () => ({
  WorkspacePreviewRows: () => null,
}));
vi.mock("@/workspace/lifecycle/scheduled", () => ({
  useWorkspaceScheduleState: () => state.scheduled,
}));
vi.mock("@/workspace/lifecycle/factory-membership", () => ({
  FACTORY_MANAGED_EXPLANATION: "Managed by Factory.",
  useFactoryMembership: () => state.factoryMembership,
}));
vi.mock("@/workspace/lifecycle/system-membership", () => ({
  SYSTEM_MANAGED_EXPLANATION: "Managed by Vorteo System",
  useSystemManaged: () => state.systemManaged,
}));
vi.mock("@/open-questions/workspace-count", () => ({
  useWorkspaceOpenQuestionCount: () => state.openQuestions,
  useWorkspaceOldestQuestion: () => null,
}));
vi.mock("@/message-queue/workspace-queue-count", () => ({
  useWorkspaceQueueCount: () => state.queuedMessages,
}));
vi.mock("@/subagents/workspace-count", () => ({
  useWorkspaceSubagentCount: () => state.activeSubagents,
}));
vi.mock("@/components/sidebar/workspace-thread-rows", () => ({
  MIN_FOLDABLE_THREADS: 2,
  useWorkspaceThreadCount: () => state.threadCount,
  // The hover card's status reads the thread rows too; these cases have none.
  useWorkspaceThreadRows: () => [],
}));
vi.mock("@/task-checklist/workspace-progress", () => ({
  useWorkspaceChecklistProgress: () => state.checklistProgress,
}));
vi.mock("@/task-checklist/use-workspace-review-tasks", () => ({
  useWorkspaceReviewTasks: () => state.reviewTasks,
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      const map: Record<string, string> = {
        "sidebar.statusBucket.working": "Working",
        "sidebar.statusBucket.needsInput": "Needs input",
        "sidebar.statusBucket.readyToReview": "Ready to review",
        "sidebar.statusBucket.failed": "Failed",
        "workspace.hoverCard.copyBranchName": "Copy branch",
        "workspace.hoverCard.copyPath": "Copy path",
        "sidebar.workspace.status.serviceRunning": `Running: ${String(params?.name ?? "")}`,
        "sidebar.workspace.status.serviceUnhealthy": `Unhealthy: ${String(params?.name ?? "")}`,
        "message.todo.tasksProgress": `${String(params?.completed ?? 0)}/${String(params?.total ?? 0)} tasks`,
        "message.todo.activeCount": `${String(params?.count ?? 0)} active`,
        "message.todo.blockedCount": `${String(params?.count ?? 0)} blocked`,
        "sidebar.threads.foldHint": `${String(params?.count ?? 0)} threads. Press the count to fold them out under this workspace.`,
      };
      return map[key] ?? key;
    },
  }),
}));

import { WorkspaceHoverHostRow, WorkspaceHoverIconRows } from "./workspace-hover-icon-rows";
import { STATUS_EXPLANATION } from "./sidebar/explanations";

const UNFINISHED_THREAD = {
  agentId: "agent-1",
  title: "Prepare an architectural implementation plan",
  state: "unfinished" as const,
  openQuestions: 2,
  migratedFromDev: true,
  isPinned: true,
};

function makeWorkspace(overrides: Partial<SidebarWorkspaceEntry> = {}): SidebarWorkspaceEntry {
  return {
    workspaceKey: "srv-host:ws-1",
    serverId: "srv-host",
    workspaceId: "ws-1",
    name: "Council Updates",
    projectId: "proj-1",
    projectViewKey: "proj-1",
    projectName: "Vorton",
    workspaceKind: "local_checkout",
    workspaceDirectory: "/workspace/vorton",
    workspaceDirectoryLabel: "~/dev/vorton",
    currentBranch: "main",
    statusBucket: "done",
    statusEnteredAt: null,
    diffStat: null,
    prHint: null,
    scripts: [],
    labels: [],
    protected: false,
    archivingAt: null,
    factoryMembership: null,
    systemMembership: null,
    ...overrides,
  } as unknown as SidebarWorkspaceEntry;
}

describe("WorkspaceHoverCardContent sidebar icon parity", () => {
  afterEach(() => {
    state.scheduled = null;
    state.factoryMembership = null;
    state.systemManaged = false;
    state.openQuestions = 0;
    state.queuedMessages = 0;
    state.activeSubagents = 0;
    state.threadCount = 0;
    state.checklistProgress = null;
    state.reviewTasks = [];
  });

  it("uses the monitor-with-key icon for Host full account access and Box for Dev container", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => root.render(<WorkspaceHoverHostRow serverId="srv-host" />));
      expect(
        container.querySelector('[data-testid="execution-environment-host-icon"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('[data-testid="hover-card-workspace-host"]')?.textContent,
      ).toBe("Host: full account access");

      act(() => root.render(<WorkspaceHoverHostRow serverId="srv-dev" />));
      expect(
        container.querySelector('[data-testid="execution-environment-container-icon"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('[data-testid="hover-card-workspace-host"]')?.textContent,
      ).toBe("Dev container");

      act(() => root.render(<WorkspaceHoverHostRow serverId="srv-remote" />));
      expect(container.querySelector('[data-testid="execution-environment-host-icon"]')).toBeNull();
      expect(
        container.querySelector('[data-testid="execution-environment-container-icon"]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-testid="hover-card-workspace-host"]')?.textContent,
      ).toBe("Remote build box");
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  // Grouped rows share this card but have no thread count to press.
  it("does not explain the thread count on a row without one", () => {
    state.threadCount = 3;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() => root.render(<WorkspaceHoverIconRows workspace={makeWorkspace()} />));
      expect(container.querySelector('[data-testid="hover-card-icon-threads"]')).toBeNull();
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it("explains configured marks even when the sidebar is too narrow to display them", () => {
    state.scheduled = "paused";
    state.openQuestions = 1;
    state.queuedMessages = 2;
    state.activeSubagents = 8;
    state.threadCount = 3;
    state.checklistProgress = { completed: 3, active: 1, blocked: 0, credit: 3, total: 5 };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() =>
        root.render(
          <SidebarWidthContext.Provider value={279}>
            <WorkspaceHoverIconRows
              workspace={makeWorkspace({
                protected: true,
                statusBucket: "needs_input",
                scripts: [
                  {
                    scriptName: "web",
                    type: "service",
                    lifecycle: "running",
                    health: "healthy",
                  } as SidebarWorkspaceEntry["scripts"][number],
                  {
                    scriptName: "docs",
                    type: "service",
                    lifecycle: "running",
                    health: "healthy",
                    publicProxyUrl: "https://docs.example.test",
                  } as SidebarWorkspaceEntry["scripts"][number],
                ],
              })}
              showPinMarker
              showThreadFold
            />
          </SidebarWidthContext.Provider>,
        ),
      );

      expect(container.querySelector('[data-testid="hover-card-icon-paused"]')?.textContent).toBe(
        "Paused",
      );
      expect(container.querySelector('[data-testid="hover-card-icon-pinned"]')?.textContent).toBe(
        "Pinned",
      );
      expect(
        container.querySelector('[data-testid="hover-card-icon-protected"]')?.textContent,
      ).toBe("Protected");
      expect(
        container.querySelector('[data-testid="hover-card-icon-status-needs-input"]')?.textContent,
      ).toBe("Needs input");
      expect(
        container.querySelector('[data-testid="hover-card-icon-open-questions"]')?.textContent,
      ).toBe("1 open question");
      // The row's thread count ("3 ⌄") is explained with the same count and caret.
      expect(
        container.querySelector('[data-testid="hover-card-icon-threads"]')?.textContent,
      ).toContain("3 threads. Press the count to fold them out under this workspace.");
      expect(
        container.querySelector('[data-testid="hover-card-icon-queue"]')?.textContent,
      ).toContain("2 queued messages");
      expect(
        container.querySelector('[data-testid="hover-card-icon-subagents"]')?.textContent,
      ).toContain("8 active subagents");
      expect(
        container.querySelector('[data-testid="hover-card-icon-checklist"]')?.textContent,
      ).toContain("3/5 tasks");
      expect(container.querySelector('[data-testid="hover-card-icon-service"]')?.textContent).toBe(
        "Running: web",
      );
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it("explains the leading mark when the workspace is loading or waits for a review", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    state.reviewTasks = [{ id: "review", text: "Check the draft", status: "review" }];

    try {
      act(() => root.render(<WorkspaceHoverIconRows workspace={makeWorkspace()} loading />));
      expect(container.querySelector('[aria-current="true"]')?.getAttribute("data-testid")).toBe(
        "sidebar-status-key-running",
      );
      expect(
        container.querySelector('[data-testid="hover-card-icon-status-running"]'),
      ).not.toBeNull();

      act(() =>
        root.render(
          <WorkspaceHoverIconRows workspace={makeWorkspace({ statusBucket: "attention" })} />,
        ),
      );
      expect(container.querySelector('[aria-current="true"]')?.getAttribute("data-testid")).toBe(
        "sidebar-status-key-waiting",
      );
      expect(
        container.querySelector('[data-testid="hover-card-icon-status-review"]'),
      ).not.toBeNull();
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it("merges thread status explanation, open questions, and Dev migration details into the hover card", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() =>
        root.render(
          <WorkspaceHoverIconRows
            workspace={makeWorkspace({ statusBucket: "done" })}
            thread={UNFINISHED_THREAD}
            showPinMarker
          />,
        ),
      );

      const unfinishedRow = container.querySelector(
        '[data-testid="hover-card-icon-status-unfinished"]',
      );
      expect(unfinishedRow?.textContent).toContain(STATUS_EXPLANATION.unfinished);
      expect(
        container.querySelector('[data-testid="hover-card-icon-migrated-from-dev"]'),
      ).not.toBeNull();
      expect(
        container.querySelector('[data-testid="hover-card-icon-open-questions"]')?.textContent,
      ).toBe("2 open questions");
      expect(container.querySelector('[data-testid="hover-card-icon-pinned"]')?.textContent).toBe(
        "Pinned",
      );
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });
});
