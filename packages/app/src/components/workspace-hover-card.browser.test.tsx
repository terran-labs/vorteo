import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";

const state = vi.hoisted(() => ({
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
vi.mock("@/components/sidebar/sidebar-width", () => ({
  useSidebarWidth: () => 320,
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
}));
vi.mock("@/message-queue/workspace-queue-count", () => ({
  useWorkspaceQueueCount: () => state.queuedMessages,
}));
vi.mock("@/subagents/workspace-count", () => ({
  useWorkspaceSubagentCount: () => state.activeSubagents,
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
      };
      return map[key] ?? key;
    },
  }),
}));

import { WorkspaceHoverHostRow, WorkspaceHoverIconRows } from "./workspace-hover-icon-rows";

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

  it("explains every active sidebar row icon with a matching icon row", () => {
    state.scheduled = "paused";
    state.openQuestions = 1;
    state.queuedMessages = 2;
    state.activeSubagents = 8;
    state.checklistProgress = { completed: 3, active: 1, blocked: 0, credit: 3, total: 5 };

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      act(() =>
        root.render(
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
              ],
            })}
            showPinMarker
          />,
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

  it("explains the leading mark when the workspace is loading or a project icon is shown", () => {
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
          <WorkspaceHoverIconRows
            workspace={makeWorkspace({ statusBucket: "attention" })}
            showProjectIcon
          />,
        ),
      );
      expect(container.querySelector('[aria-current="true"]')?.getAttribute("data-testid")).toBe(
        "sidebar-status-key-attention",
      );
      expect(
        container.querySelector('[data-testid="hover-card-icon-status-attention"]'),
      ).not.toBeNull();
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });
});
