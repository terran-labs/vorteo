import {
  fallbackFactoryRoleForSystemRole,
  isSystemFactoryRole,
} from "@/workspace/lifecycle/system-workspace";
import { splitFactoryWorkspaces, factoryOverviewTargets } from "@/workspace/lifecycle/grouping";
import { describe, expect, it } from "vitest";
import type { Agent, WorkspaceDescriptor } from "@/stores/session-store";
import type { WorkspaceStructureProject } from "@/projects/workspace-structure";
import { buildWorkspaceAgentActivityIndex } from "@/utils/workspace-agent-activity";
import {
  factoryCardModels,
  factoryIssueRows,
  groupFactoryMembers,
} from "@/components/sidebar/factory-card-model";
import {
  appendMissingOrderKeys,
  applyStoredOrdering,
  buildSidebarWorkspaceEntries,
  buildSidebarWorkspacePlacementModel,
  collectManagedWorkspacePlacements,
  type SidebarHierarchySession,
  buildSidebarProjectsFromStructure,
  computeSidebarOrderUpdates,
  createSidebarWorkspacePlacementSelector,
  createSidebarWorkspaceEntry,
  deriveProjectStatusBucket,
  deriveSidebarLoadingState,
  shouldShowSidebarHostLabels,
  type ProjectStatusSession,
  type SidebarProjectEntry,
  type SidebarWorkspacePlacement,
} from "./sidebar-workspaces-view-model";

function workspaceWithForge(forge: string | undefined, prUrl: string): WorkspaceDescriptor {
  return {
    createdAt: null,
    lastUserMessageAt: null,
    id: "ws-1",
    projectId: "proj",
    projectDisplayName: "repo",
    projectRootPath: "/repo",
    workspaceDirectory: "/repo",
    projectKind: "git",
    workspaceKind: "worktree",
    name: "feature",
    title: null,
    status: "done",
    statusEnteredAt: null,
    archivingAt: null,
    diffStat: null,
    scripts: [],
    forge,
    githubRuntime: {
      featuresEnabled: true,
      pullRequest: {
        url: prUrl,
        title: "Change",
        state: "open",
        baseRefName: "main",
        headRefName: "feature",
        isMerged: false,
      },
      error: null,
    },
  };
}

describe("createSidebarWorkspaceEntry forge threading", () => {
  it("threads a gitlab summary forge onto the prHint", () => {
    const entry = createSidebarWorkspaceEntry({
      serverId: "srv",
      workspace: workspaceWithForge("gitlab", "https://gitlab.com/group/proj/-/merge_requests/7"),
    });
    expect(entry.prHint).toMatchObject({ number: 7, forge: "gitlab" });
  });

  it("falls back to github when the summary omits forge (old daemon)", () => {
    const entry = createSidebarWorkspaceEntry({
      serverId: "srv",
      workspace: workspaceWithForge(undefined, "https://github.com/acme/repo/pull/42"),
    });
    expect(entry.prHint).toMatchObject({ number: 42, forge: "github" });
  });
});

describe("createSidebarWorkspaceEntry workspace directory label", () => {
  it("uses the daemon-provided slug for a Paseo-owned worktree", () => {
    const descriptor = workspaceWithForge(undefined, "https://github.com/acme/repo/pull/42");
    descriptor.workspaceDirectory = "/worktrees/feature/packages/app";
    descriptor.worktreeSlug = "feature";

    const entry = createSidebarWorkspaceEntry({
      serverId: "srv",
      workspace: descriptor,
    });

    expect(entry.workspaceDirectoryLabel).toBe("feature");
  });

  it("shortens the workspace path when the daemon omits a worktree slug", () => {
    const descriptor = workspaceWithForge(undefined, "https://github.com/acme/repo/pull/42");
    descriptor.workspaceDirectory = "/home/alice/external/feature";

    const entry = createSidebarWorkspaceEntry({
      serverId: "srv",
      workspace: descriptor,
    });

    expect(entry.workspaceDirectoryLabel).toBe("~/external/feature");
  });
});

interface OrderedItem {
  key: string;
}

function item(key: string): OrderedItem {
  return { key };
}

function project(input: {
  projectKey: string;
  projectName?: string;
  projectKind?: WorkspaceStructureProject["projectKind"];
  iconWorkingDir?: string;
  workspaceKeys: string[];
  hosts?: Array<
    Omit<WorkspaceStructureProject["hosts"][number], "projectId"> & {
      projectId?: string;
    }
  >;
}): WorkspaceStructureProject {
  return {
    viewKey: input.projectKey,
    projectKey: input.projectKey,
    projectName: input.projectName ?? input.projectKey,
    projectKind: input.projectKind ?? "git",
    iconWorkingDir: input.iconWorkingDir ?? input.projectKey,
    hosts: Array.from(
      input.hosts ?? [
        {
          serverId: "srv",
          iconWorkingDir: input.iconWorkingDir ?? input.projectKey,
          worktreeSupport: "supported" as const,
        },
      ],
      (host) =>
        Object.assign({}, host, {
          projectId: host.projectId ?? input.projectKey,
        }),
    ),
    workspaceKeys: input.workspaceKeys,
  };
}

function sidebarProject(input: {
  projectKey: string;
  workspaceKeys: string[];
}): SidebarProjectEntry {
  const projects = buildSidebarProjectsFromStructure({
    projects: [
      project({
        projectKey: input.projectKey,
        workspaceKeys: input.workspaceKeys,
      }),
    ],
  });
  const result = projects[0];
  if (!result) {
    throw new Error("expected a project entry");
  }
  return result;
}

function workspace(input: {
  id: string;
  name: string;
  projectId: string;
  projectDisplayName: string;
  status?: WorkspaceDescriptor["status"];
  statusEnteredAt?: Date | null;
}): WorkspaceDescriptor {
  return {
    createdAt: null,
    lastUserMessageAt: null,
    id: input.id,
    projectId: input.projectId,
    projectDisplayName: input.projectDisplayName,
    projectRootPath: `/repo/${input.projectId}`,
    workspaceDirectory: `/repo/${input.projectId}/${input.id}`,
    projectKind: "git",
    workspaceKind: input.name === "main" ? "local_checkout" : "worktree",
    name: input.name,
    status: input.status ?? "done",
    statusEnteredAt: input.statusEnteredAt ?? null,
    archivingAt: null,
    diffStat: null,
    scripts: [],
  };
}

describe("applyStoredOrdering", () => {
  it("keeps unknown items on the baseline while applying stored order", () => {
    const result = applyStoredOrdering({
      items: [item("new"), item("a"), item("b")],
      storedOrder: ["b", "a"],
      getKey: (entry) => entry.key,
    });

    expect(result.map((entry) => entry.key)).toEqual(["new", "b", "a"]);
  });

  it("ignores stale and duplicate stored keys", () => {
    const result = applyStoredOrdering({
      items: [item("x"), item("y")],
      storedOrder: ["missing", "y", "y", "x"],
      getKey: (entry) => entry.key,
    });

    expect(result.map((entry) => entry.key)).toEqual(["y", "x"]);
  });

  it("returns baseline when there is no persisted order", () => {
    const baseline = [item("first"), item("second")];
    const result = applyStoredOrdering({
      items: baseline,
      storedOrder: [],
      getKey: (entry) => entry.key,
    });

    expect(result).toBe(baseline);
  });
});

describe("appendMissingOrderKeys", () => {
  it("appends unseen keys while preserving existing order", () => {
    const result = appendMissingOrderKeys({
      currentOrder: ["project-b", "project-a"],
      visibleKeys: ["project-a", "project-b", "project-c"],
    });

    expect(result).toEqual(["project-b", "project-a", "project-c"]);
  });

  it("returns the same array when there are no unseen keys", () => {
    const currentOrder = ["project-a", "project-b"];

    const result = appendMissingOrderKeys({
      currentOrder,
      visibleKeys: ["project-b", "project-a"],
    });

    expect(result).toBe(currentOrder);
  });
});

describe("buildSidebarProjectsFromStructure", () => {
  it("creates structural workspace rows from ordered workspace keys", () => {
    const projects = buildSidebarProjectsFromStructure({
      projects: [
        project({
          projectKey: "project-1",
          projectName: "Project 1",
          iconWorkingDir: "/repo/main",
          workspaceKeys: ["ws-main"],
        }),
      ],
    });

    expect(projects).toHaveLength(1);
    expect(projects[0]?.projectName).toBe("Project 1");
    expect(projects[0]?.workspaces[0]).toMatchObject({
      workspaceKey: "srv:ws-main",
      serverId: "srv",
      workspaceId: "ws-main",
      projectRootPath: "/repo/main",
      projectKind: "git",
    });
  });

  it("preserves the structure hook project order", () => {
    const projects = buildSidebarProjectsFromStructure({
      projects: [
        project({ projectKey: "project-b", workspaceKeys: ["ws-b"] }),
        project({ projectKey: "project-a", workspaceKeys: ["ws-a"] }),
      ],
    });

    expect(projects.map((entry) => entry.viewKey)).toEqual(["project-b", "project-a"]);
  });

  it("preserves the structure hook workspace order", () => {
    const projects = buildSidebarProjectsFromStructure({
      projects: [
        project({
          projectKey: "project-1",
          workspaceKeys: ["feature", "main"],
        }),
      ],
    });

    expect(projects[0]?.workspaces.map((placement) => placement.workspaceId)).toEqual([
      "feature",
      "main",
    ]);
  });

  it("resolves workspace keys by known host prefix when server ids contain colons", () => {
    const projects = buildSidebarProjectsFromStructure({
      projects: [
        project({
          projectKey: "project-1",
          hosts: [
            {
              serverId: "relay:paseo-host",
              iconWorkingDir: "/repo/project-1",
              worktreeSupport: "supported" as const,
            },
          ],
          workspaceKeys: ["relay:paseo-host:ws-main"],
        }),
      ],
    });

    expect(projects[0]?.workspaces[0]).toMatchObject({
      workspaceKey: "relay:paseo-host:ws-main",
      serverId: "relay:paseo-host",
      workspaceId: "ws-main",
    });
  });
});

describe("shared sidebar workspace model", () => {
  it("feeds project placement and status grouping from the same cross-host workspace identities", () => {
    const model = buildSidebarWorkspacePlacementModel({
      projects: [
        project({
          projectKey: "getpaseo/paseo",
          projectName: "getpaseo/paseo",
          iconWorkingDir: "/repo/getpaseo/paseo",
          hosts: [
            {
              serverId: "host-a",
              iconWorkingDir: "/repo/getpaseo/paseo",
              worktreeSupport: "supported" as const,
            },
            {
              serverId: "host-b",
              iconWorkingDir: "/repo/getpaseo/paseo",
              worktreeSupport: "supported" as const,
            },
          ],
          workspaceKeys: ["host-a:main", "host-b:feature"],
        }),
      ],
    });
    const workspaceEntries = buildSidebarWorkspaceEntries({
      placements: model.workspaces,
      sessions: [
        {
          serverId: "host-a",
          workspaceAgentActivity: new Map(),
          workspaces: new Map([
            [
              "main",
              workspace({
                id: "main",
                name: "main",
                projectId: "getpaseo/paseo",
                projectDisplayName: "getpaseo/paseo",
                status: "done",
              }),
            ],
          ]),
        },
        {
          serverId: "host-b",
          workspaceAgentActivity: new Map(),
          workspaces: new Map([
            [
              "feature",
              workspace({
                id: "feature",
                name: "feature/status-flow",
                projectId: "getpaseo/paseo",
                projectDisplayName: "getpaseo/paseo",
                status: "running",
                statusEnteredAt: new Date("2026-06-10T00:00:00.000Z"),
              }),
            ],
          ]),
        },
      ],
    });

    expect(model.workspaces.map((entry) => entry.workspaceKey)).toEqual([
      "host-a:main",
      "host-b:feature",
    ]);
    expect(model.projects).toEqual([
      expect.objectContaining({
        viewKey: "getpaseo/paseo",
        hosts: [
          {
            serverId: "host-a",
            projectId: "getpaseo/paseo",
            iconWorkingDir: "/repo/getpaseo/paseo",
            worktreeSupport: "supported" as const,
          },
          {
            serverId: "host-b",
            projectId: "getpaseo/paseo",
            iconWorkingDir: "/repo/getpaseo/paseo",
            worktreeSupport: "supported" as const,
          },
        ],
        workspaces: [
          expect.objectContaining({
            workspaceKey: "host-a:main",
            serverId: "host-a",
            name: "main",
          }),
          expect.objectContaining({
            workspaceKey: "host-b:feature",
            serverId: "host-b",
            name: "feature",
          }),
        ],
      }),
    ]);
    expect(
      Array.from(workspaceEntries.values()).map((entry) => [
        entry.workspaceKey,
        entry.statusBucket,
        entry.name,
      ]),
    ).toEqual([
      ["host-a:main", "done", "main"],
      ["host-b:feature", "running", "feature/status-flow"],
    ]);
    expect(model.projectNamesByViewKey).toEqual(new Map([["getpaseo/paseo", "getpaseo/paseo"]]));
  });

  it("preserves the collection when a retained sidebar reconnects to unchanged entries", () => {
    const model = buildSidebarWorkspacePlacementModel({
      projects: [
        project({
          projectKey: "project",
          workspaceKeys: ["srv:one", "srv:two"],
        }),
      ],
    });
    const one = workspace({
      id: "one",
      name: "one",
      projectId: "project",
      projectDisplayName: "project",
    });
    const two = workspace({
      id: "two",
      name: "two",
      projectId: "project",
      projectDisplayName: "project",
    });
    const sessions = [
      {
        serverId: "srv",
        workspaceAgentActivity: new Map(),
        workspaces: new Map([
          ["one", one],
          ["two", two],
        ]),
      },
    ];
    const previousEntries = buildSidebarWorkspaceEntries({
      placements: model.workspaces,
      sessions,
    });
    expect(
      buildSidebarWorkspaceEntries({
        placements: model.workspaces,
        sessions,
        previousEntries,
      }),
    ).toBe(previousEntries);
    const reordered = buildSidebarWorkspaceEntries({
      placements: model.workspaces.toReversed(),
      sessions,
      previousEntries,
    });
    expect([...reordered.keys()]).toEqual(["srv:two", "srv:one"]);
    const removed = buildSidebarWorkspaceEntries({
      placements: model.workspaces.slice(0, 1),
      sessions,
      previousEntries,
    });
    expect([...removed.keys()]).toEqual(["srv:one"]);
  });

  it("preserves unchanged row identities when another workspace updates", () => {
    const model = buildSidebarWorkspacePlacementModel({
      projects: [
        project({
          projectKey: "project",
          workspaceKeys: ["srv:one", "srv:two"],
        }),
      ],
    });
    const one = workspace({
      id: "one",
      name: "one",
      projectId: "project",
      projectDisplayName: "project",
    });
    const two = workspace({
      id: "two",
      name: "two",
      projectId: "project",
      projectDisplayName: "project",
    });
    const previousEntries = buildSidebarWorkspaceEntries({
      placements: model.workspaces,
      sessions: [
        {
          serverId: "srv",
          workspaceAgentActivity: new Map(),
          workspaces: new Map([
            ["one", one],
            ["two", two],
          ]),
        },
      ],
    });
    const nextEntries = buildSidebarWorkspaceEntries({
      placements: model.workspaces,
      sessions: [
        {
          serverId: "srv",
          workspaceAgentActivity: new Map(),
          workspaces: new Map([
            ["one", one],
            ["two", { ...two, status: "running" }],
          ]),
        },
      ],
      previousEntries,
    });

    expect(nextEntries.get("srv:one")).toBe(previousEntries.get("srv:one"));
    expect(nextEntries.get("srv:two")).not.toBe(previousEntries.get("srv:two"));
  });

  it("keeps a structurally disambiguated project key in status entries", () => {
    const projectKey = "host:srv:project:prj_a";
    const model = buildSidebarWorkspacePlacementModel({
      projects: [
        project({
          projectKey,
          projectName: "Clone A",
          workspaceKeys: ["srv:clone-a"],
        }),
      ],
    });
    const entries = buildSidebarWorkspaceEntries({
      placements: model.workspaces,
      sessions: [
        {
          serverId: "srv",
          workspaceAgentActivity: new Map(),
          workspaces: new Map([
            [
              "clone-a",
              workspace({
                id: "clone-a",
                name: "main",
                projectId: "prj_a",
                projectDisplayName: "acme/app",
              }),
            ],
          ]),
        },
      ],
    });

    expect(entries.get("srv:clone-a")?.projectViewKey).toBe(projectKey);
  });
});

describe("shouldShowSidebarHostLabels", () => {
  it("is false with no visible projects", () => {
    expect(shouldShowSidebarHostLabels([])).toBe(false);
  });

  it("is false when every project lives on a single host", () => {
    const projects = buildSidebarProjectsFromStructure({
      projects: [
        project({ projectKey: "project-a", workspaceKeys: ["ws-1"] }),
        project({ projectKey: "project-b", workspaceKeys: ["ws-2"] }),
      ],
    });

    expect(shouldShowSidebarHostLabels(projects)).toBe(false);
  });

  it("is true when projects span separate hosts", () => {
    const projects = buildSidebarProjectsFromStructure({
      projects: [
        project({
          projectKey: "project-a",
          hosts: [
            {
              serverId: "host-a",
              iconWorkingDir: "/repo/project-a",
              worktreeSupport: "supported" as const,
            },
          ],
          workspaceKeys: ["host-a:ws-1"],
        }),
        project({
          projectKey: "project-b",
          hosts: [
            {
              serverId: "host-b",
              iconWorkingDir: "/repo/project-b",
              worktreeSupport: "supported" as const,
            },
          ],
          workspaceKeys: ["host-b:ws-2"],
        }),
      ],
    });

    expect(shouldShowSidebarHostLabels(projects)).toBe(true);
  });

  it("is true for a single project shared across hosts", () => {
    const projects = buildSidebarProjectsFromStructure({
      projects: [
        project({
          projectKey: "getpaseo/paseo",
          hosts: [
            {
              serverId: "host-a",
              iconWorkingDir: "/repo/paseo",
              worktreeSupport: "supported" as const,
            },
            {
              serverId: "host-b",
              iconWorkingDir: "/repo/paseo",
              worktreeSupport: "supported" as const,
            },
          ],
          workspaceKeys: ["host-a:main", "host-b:feature"],
        }),
      ],
    });

    expect(shouldShowSidebarHostLabels(projects)).toBe(true);
  });
});

describe("computeSidebarOrderUpdates", () => {
  it("returns no updates when there are no visible projects", () => {
    const updates = computeSidebarOrderUpdates({
      projects: [],
      persistedProjectOrder: ["stale-project"],
    });

    expect(updates).toEqual({ projectOrder: null, workspaceOrders: [] });
  });

  it("appends unseen projects without changing saved project order", () => {
    const projects = [
      sidebarProject({
        projectKey: "project-a",
        workspaceKeys: ["ws-1", "ws-2"],
      }),
      sidebarProject({ projectKey: "project-b", workspaceKeys: ["ws-3"] }),
    ];

    const updates = computeSidebarOrderUpdates({
      projects,
      persistedProjectOrder: ["project-a"],
    });

    expect(updates.projectOrder).toEqual(["project-a", "project-b"]);
  });

  it("returns no project-order update when persisted order already covers visible keys", () => {
    const projects = [
      sidebarProject({ projectKey: "project-a", workspaceKeys: ["ws-1"] }),
      sidebarProject({ projectKey: "project-b", workspaceKeys: ["ws-2"] }),
    ];

    const updates = computeSidebarOrderUpdates({
      projects,
      persistedProjectOrder: ["project-b", "project-a"],
    });

    expect(updates.projectOrder).toBeNull();
  });
});

describe("deriveSidebarLoadingState", () => {
  it("reports initial-load while active and unhydrated with no projects", () => {
    expect(
      deriveSidebarLoadingState({
        isActive: true,
        serverIds: ["srv"],
        hydratedServerIds: [],
        hasProjects: false,
      }),
    ).toEqual({ isLoading: true, isInitialLoad: true, isRevalidating: false });
  });

  it("stays loading but not initial once projects are visible", () => {
    expect(
      deriveSidebarLoadingState({
        isActive: true,
        serverIds: ["srv"],
        hydratedServerIds: [],
        hasProjects: true,
      }),
    ).toEqual({ isLoading: true, isInitialLoad: false, isRevalidating: false });
  });

  it("clears loading once workspaces have hydrated", () => {
    expect(
      deriveSidebarLoadingState({
        isActive: true,
        serverIds: ["srv"],
        hydratedServerIds: ["srv"],
        hasProjects: true,
      }),
    ).toEqual({
      isLoading: false,
      isInitialLoad: false,
      isRevalidating: false,
    });
  });

  it("does not wait for a Host that cannot be reached once another has loaded", () => {
    const load = (hydratedServerIds: string[]) =>
      deriveSidebarLoadingState({
        isActive: true,
        serverIds: ["home", "garage"],
        hydratedServerIds,
        unreachedServerIds: ["garage"],
        hasProjects: false,
      }).isInitialLoad;
    expect(load([])).toBe(true);
    expect(load(["home"])).toBe(false);
  });

  it("short-circuits to idle when inactive", () => {
    expect(
      deriveSidebarLoadingState({
        isActive: false,
        serverIds: ["srv"],
        hydratedServerIds: [],
        hasProjects: false,
      }),
    ).toEqual({
      isLoading: false,
      isInitialLoad: false,
      isRevalidating: false,
    });
  });
});

function workspacePlacement(input: {
  serverId?: string;
  workspaceId: string;
  projectViewKey?: string;
}): SidebarWorkspacePlacement {
  const serverId = input.serverId ?? "srv";
  const projectViewKey = input.projectViewKey ?? "project-a";
  return {
    workspaceKey: `${serverId}:${input.workspaceId}`,
    serverId,
    workspaceId: input.workspaceId,
    projectViewKey,
    projectName: projectViewKey,
    projectKind: "git",
    workspaceKind: "worktree",
    name: input.workspaceId,
  };
}

function agent(input: {
  id: string;
  workspaceId: string;
  status: Agent["status"];
  updatedAt?: Date;
  parentAgentId?: string | null;
  archivedAt?: Date | null;
}): Agent {
  return {
    serverId: "srv",
    id: input.id,
    provider: "claude" as Agent["provider"],
    status: input.status,
    turn:
      input.status === "running"
        ? {
            phase: "open",
            turnId: null,
            startedAt: null,
            cancellationRequestId: null,
          }
        : { phase: "idle", cancellationRequestId: null },
    createdAt: new Date(0),
    updatedAt: input.updatedAt ?? new Date(1_000),
    lastUserMessageAt: null,
    lastActivityAt: new Date(1_000),
    capabilities: {} as Agent["capabilities"],
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: null,
    cwd: "/repo",
    workspaceId: input.workspaceId,
    model: null,
    parentAgentId: input.parentAgentId ?? null,
    archivedAt: input.archivedAt ?? null,
    labels: {},
  };
}

function sessionWith(input: {
  workspaces: WorkspaceDescriptor[];
  agents?: Agent[];
}): ProjectStatusSession {
  const agents = new Map((input.agents ?? []).map((entry) => [entry.id, entry]));
  return {
    workspaces: new Map(input.workspaces.map((entry) => [entry.id, entry])),
    workspaceAgentActivity: buildWorkspaceAgentActivityIndex(agents),
    ...(input.agents ? { agents } : {}),
  };
}

/** A thread that finished and is ready to review, or, with a review item, waits on someone else. */
function finishedThread(id: string, workspaceId: string, waitsOnReview: boolean): Agent {
  return {
    ...agent({ id, workspaceId, status: "idle" }),
    requiresAttention: true,
    attentionReason: "finished",
    ...(waitsOnReview
      ? {
          tasks: [
            { id: `${id}-review`, text: "Wait for review", status: "review", completed: false },
          ],
        }
      : {}),
  } as Agent;
}

function projectWorkspace(id: string, status: WorkspaceDescriptor["status"]): WorkspaceDescriptor {
  return workspace({
    id,
    name: id,
    projectId: "project-a",
    projectDisplayName: "project-a",
    status,
  });
}

describe("deriveProjectStatusBucket", () => {
  // A folded project once showed Ready to review over workspaces whose finished threads only
  // waited on someone else's review, while each workspace row showed the Waiting hourglass.
  it("shows Waiting, not Ready to review, when its workspaces only wait or are idle", () => {
    expect(
      deriveProjectStatusBucket({
        workspaces: [
          workspacePlacement({ workspaceId: "ws-1" }),
          workspacePlacement({ workspaceId: "ws-2" }),
        ],
        sessions: {
          srv: sessionWith({
            workspaces: [projectWorkspace("ws-1", "attention"), projectWorkspace("ws-2", "done")],
            agents: [finishedThread("waiting", "ws-1", true)],
          }),
        },
      }),
    ).toBe("waiting");
  });

  it("keeps Ready to review when one thread is ready beside a thread that waits", () => {
    expect(
      deriveProjectStatusBucket({
        workspaces: [workspacePlacement({ workspaceId: "ws-1" })],
        sessions: {
          srv: sessionWith({
            workspaces: [projectWorkspace("ws-1", "attention")],
            agents: [
              finishedThread("ready", "ws-1", false),
              finishedThread("waiting", "ws-1", true),
            ],
          }),
        },
      }),
    ).toBe("attention");
  });

  // Finished sub-threads in Spaces of their own once filled Ready to review, though the thread that
  // started each one reads its result.
  it.each([
    { holds: "only a started thread", threads: ["started"], state: "done" },
    { holds: "the owner's own unread thread too", threads: ["started", "own"], state: "attention" },
    { holds: "a thread whose starter is archived", threads: ["orphan"], state: "attention" },
    { holds: "a finished terminal too", threads: ["started"], terminal: true, state: "attention" },
  ])("reads $state for the owner when a workspace holds $holds", ({ threads, terminal, state }) => {
    const inWorkspace: Record<string, Agent> = {
      started: { ...finishedThread("started", "ws-1", false), parentAgentId: "starter" },
      orphan: { ...finishedThread("orphan", "ws-1", false), parentAgentId: "gone" },
      own: finishedThread("own", "ws-1", false),
    };
    const session = sessionWith({
      workspaces: [{ ...projectWorkspace("ws-1", "attention"), terminalFinished: terminal }],
      agents: [
        agent({ id: "starter", workspaceId: "elsewhere", status: "idle" }),
        agent({ id: "gone", workspaceId: "elsewhere", status: "idle", archivedAt: new Date(1) }),
        ...threads.map((id) => inWorkspace[id]),
      ],
    });
    const status = (workspaceTerminalFinished: boolean) =>
      deriveProjectStatusBucket({
        workspaces: [workspacePlacement({ workspaceId: "ws-1" })],
        sessions: {
          srv: {
            ...session,
            serverInfo: {
              serverId: "srv",
              hostname: null,
              version: null,
              features: { workspaceTerminalFinished },
            },
          },
        },
        startedThreadsReadDone: true,
      });
    expect(status(true)).toBe(state);
    // An older Host cannot say that a terminal finished, so its workspaces read as before.
    expect(status(false)).toBe("attention");
  });

  // The workspace's own status follows its newest thread, so an idle newest thread once hid an
  // older thread that was still working.
  it("shows Working when a thread works while the workspace's status reads idle", () => {
    expect(
      deriveProjectStatusBucket({
        workspaces: [workspacePlacement({ workspaceId: "ws-1" })],
        sessions: {
          srv: sessionWith({
            workspaces: [projectWorkspace("ws-1", "done")],
            agents: [
              finishedThread("waiting", "ws-1", true),
              agent({ id: "builder", workspaceId: "ws-1", status: "running" }),
            ],
          }),
        },
      }),
    ).toBe("running");
  });

  it("is done when the project has no workspaces", () => {
    expect(deriveProjectStatusBucket({ workspaces: [], sessions: {} })).toBe("done");
  });

  it("is done when every workspace is done", () => {
    expect(
      deriveProjectStatusBucket({
        workspaces: [
          workspacePlacement({ workspaceId: "ws-1" }),
          workspacePlacement({ workspaceId: "ws-2" }),
        ],
        sessions: {
          srv: sessionWith({
            workspaces: [projectWorkspace("ws-1", "done"), projectWorkspace("ws-2", "done")],
          }),
        },
      }),
    ).toBe("done");
  });

  it("surfaces the most urgent workspace status in the project", () => {
    expect(
      deriveProjectStatusBucket({
        workspaces: [
          workspacePlacement({ workspaceId: "ws-1" }),
          workspacePlacement({ workspaceId: "ws-2" }),
          workspacePlacement({ workspaceId: "ws-3" }),
        ],
        sessions: {
          srv: sessionWith({
            workspaces: [
              projectWorkspace("ws-1", "done"),
              projectWorkspace("ws-2", "running"),
              projectWorkspace("ws-3", "needs_input"),
            ],
          }),
        },
      }),
    ).toBe("needs_input");
  });

  it("keeps a working project on running when a finished workspace also awaits review", () => {
    expect(
      deriveProjectStatusBucket({
        workspaces: [
          workspacePlacement({ workspaceId: "ws-1" }),
          workspacePlacement({ workspaceId: "ws-2" }),
        ],
        sessions: {
          srv: sessionWith({
            workspaces: [
              projectWorkspace("ws-1", "running"),
              projectWorkspace("ws-2", "attention"),
            ],
          }),
        },
      }),
    ).toBe("running");
  });

  it("surfaces needs_input over a concurrently running workspace", () => {
    expect(
      deriveProjectStatusBucket({
        workspaces: [
          workspacePlacement({ workspaceId: "ws-1" }),
          workspacePlacement({ workspaceId: "ws-2" }),
        ],
        sessions: {
          srv: sessionWith({
            workspaces: [
              projectWorkspace("ws-1", "needs_input"),
              projectWorkspace("ws-2", "running"),
            ],
          }),
        },
      }),
    ).toBe("needs_input");
  });

  it("surfaces failed over a concurrently running workspace", () => {
    expect(
      deriveProjectStatusBucket({
        workspaces: [
          workspacePlacement({ workspaceId: "ws-1" }),
          workspacePlacement({ workspaceId: "ws-2" }),
        ],
        sessions: {
          srv: sessionWith({
            workspaces: [projectWorkspace("ws-1", "failed"), projectWorkspace("ws-2", "running")],
          }),
        },
      }),
    ).toBe("failed");
  });

  it("keeps a project on attention when only one workspace awaits review", () => {
    expect(
      deriveProjectStatusBucket({
        workspaces: [
          workspacePlacement({ workspaceId: "ws-1" }),
          workspacePlacement({ workspaceId: "ws-2" }),
        ],
        sessions: {
          srv: sessionWith({
            workspaces: [projectWorkspace("ws-1", "attention"), projectWorkspace("ws-2", "done")],
          }),
        },
      }),
    ).toBe("attention");
  });

  it("aggregates across the hosts a project spans", () => {
    expect(
      deriveProjectStatusBucket({
        workspaces: [
          workspacePlacement({ serverId: "srv", workspaceId: "ws-1" }),
          workspacePlacement({ serverId: "other", workspaceId: "ws-9" }),
        ],
        sessions: {
          srv: sessionWith({ workspaces: [projectWorkspace("ws-1", "done")] }),
          other: sessionWith({
            workspaces: [projectWorkspace("ws-9", "running")],
          }),
        },
      }),
    ).toBe("running");
  });

  it("skips workspaces whose session has not hydrated yet", () => {
    expect(
      deriveProjectStatusBucket({
        workspaces: [
          workspacePlacement({ workspaceId: "ws-1" }),
          workspacePlacement({ serverId: "offline", workspaceId: "ws-2" }),
        ],
        sessions: {
          srv: sessionWith({
            workspaces: [projectWorkspace("ws-1", "running")],
          }),
        },
      }),
    ).toBe("running");
  });

  it("lifts a done workspace when one of its root agents is still working", () => {
    expect(
      deriveProjectStatusBucket({
        workspaces: [workspacePlacement({ workspaceId: "ws-1" })],
        sessions: {
          srv: sessionWith({
            workspaces: [projectWorkspace("ws-1", "done")],
            agents: [agent({ id: "a1", workspaceId: "ws-1", status: "running" })],
          }),
        },
      }),
    ).toBe("running");
  });

  it.each([
    { label: "ignores an archived running thread", subagents: [], expected: "done" },
    {
      label: "shows work underway in a same-workspace subagent",
      subagents: [
        agent({ id: "subagent", workspaceId: "ws-1", status: "running", parentAgentId: "a1" }),
      ],
      expected: "running",
    },
  ])("$label", ({ subagents, expected }) => {
    expect(
      deriveProjectStatusBucket({
        workspaces: [workspacePlacement({ workspaceId: "ws-1" })],
        sessions: {
          srv: sessionWith({
            workspaces: [projectWorkspace("ws-1", "done")],
            agents: [
              agent({ id: "a1", workspaceId: "ws-1", status: "idle" }),
              agent({
                id: "archived",
                workspaceId: "ws-1",
                status: "running",
                archivedAt: new Date(2_000),
              }),
              ...subagents,
            ],
          }),
        },
      }),
    ).toBe(expected);
  });

  it("treats a running child whose parent is missing or archived as a root agent", () => {
    expect(
      deriveProjectStatusBucket({
        workspaces: [workspacePlacement({ workspaceId: "ws-1" })],
        sessions: {
          srv: sessionWith({
            workspaces: [projectWorkspace("ws-1", "done")],
            agents: [
              agent({
                id: "archived-parent",
                workspaceId: "ws-1",
                status: "idle",
                archivedAt: new Date(2_000),
              }),
              agent({
                id: "orphan-subagent",
                workspaceId: "ws-1",
                status: "running",
                parentAgentId: "archived-parent",
              }),
            ],
          }),
        },
      }),
    ).toBe("running");

    expect(
      deriveProjectStatusBucket({
        workspaces: [workspacePlacement({ workspaceId: "ws-1" })],
        sessions: {
          srv: sessionWith({
            workspaces: [projectWorkspace("ws-1", "done")],
            agents: [
              agent({
                id: "missing-parent-subagent",
                workspaceId: "ws-1",
                status: "running",
                parentAgentId: "missing-parent",
              }),
            ],
          }),
        },
      }),
    ).toBe("running");
  });

  it("ignores agents belonging to workspaces outside the project", () => {
    expect(
      deriveProjectStatusBucket({
        workspaces: [workspacePlacement({ workspaceId: "ws-1" })],
        sessions: {
          srv: sessionWith({
            workspaces: [projectWorkspace("ws-1", "done"), projectWorkspace("ws-other", "done")],
            agents: [agent({ id: "a1", workspaceId: "ws-other", status: "running" })],
          }),
        },
      }),
    ).toBe("done");
  });
});

function workerSidebarFixture() {
  const origin = projectWorkspace("origin", "done");
  origin.projectId = "origin-project";
  const execution = projectWorkspace("execution", "running");
  execution.projectId = "worker-project";
  execution.workspaceDirectory = "/isolated/worker";
  const parent = agent({
    id: "parent",
    workspaceId: origin.id,
    status: "idle",
  });
  const worker = agent({
    id: "worker",
    workspaceId: execution.id,
    status: "running",
    parentAgentId: parent.id,
  });
  const agents = new Map([
    [parent.id, parent],
    [worker.id, worker],
  ]);
  const session: SidebarHierarchySession = {
    serverId: "srv",
    agents,
    workspaces: new Map([
      [origin.id, origin],
      [execution.id, execution],
    ]),
    hasHydratedAgents: true,
    client: null,
    isConnected: false,
    supportsWorkspaceTerminals: true,
  };
  const projects = [
    project({ projectKey: "origin-project", workspaceKeys: ["srv:origin"] }),
    project({ projectKey: "worker-project", workspaceKeys: ["srv:execution"] }),
  ];
  return { session, projects, origin, execution, parent, worker, agents };
}

describe("managed worker sidebar placement", () => {
  it("keeps a protected worker in its native project", () => {
    const fixture = workerSidebarFixture();
    fixture.execution.protected = true;
    const managed = collectManagedWorkspacePlacements({
      projects: fixture.projects,
      sessions: [fixture.session],
    });
    expect(managed).toEqual([]);
    const model = buildSidebarWorkspacePlacementModel({
      projects: fixture.projects,
      managedWorkspaces: managed,
    });
    expect(
      model.workspaces.find((entry) => entry.workspaceId === "execution")?.projectViewKey,
    ).toBe("worker-project");
  });
  it("keeps an explicitly moved worker in its chosen project across hydration", () => {
    const fixture = workerSidebarFixture();
    fixture.execution.projectMembership = { key: "misc-dev", name: "Misc Dev" };
    fixture.projects[1] = project({
      projectKey: "misc-dev",
      projectName: "Misc Dev",
      workspaceKeys: ["srv:execution"],
      hosts: [
        {
          serverId: "dev",
          projectId: "dev-project",
          iconWorkingDir: "/dev",
          worktreeSupport: "unsupported",
        },
      ],
    });
    for (const hydrated of [false, true, false, true]) {
      fixture.session.hasHydratedAgents = hydrated;
      const model = buildSidebarWorkspacePlacementModel({
        projects: fixture.projects,
        managedWorkspaces: collectManagedWorkspacePlacements({
          projects: fixture.projects,
          sessions: [fixture.session],
        }),
      });
      expect(model.projects.map((entry) => entry.viewKey)).toEqual(["origin-project", "misc-dev"]);
      expect(model.projects[1]?.workspaces.map((entry) => entry.workspaceId)).toEqual([
        "execution",
      ]);
      expect(
        model.workspaces.find((entry) => entry.workspaceId === "execution")?.projectViewKey,
      ).toBe("misc-dev");
    }
  });

  it("keeps a worker visible in its parent's chosen project", () => {
    const fixture = workerSidebarFixture();
    const membership = { key: "origin-project", name: "Origin" };
    fixture.origin.projectMembership = membership;
    fixture.execution.projectMembership = membership;
    fixture.projects[0] = project({
      projectKey: membership.key,
      workspaceKeys: ["srv:origin", "srv:execution"],
    });
    fixture.projects[1] = project({
      projectKey: "worker-project",
      workspaceKeys: [],
    });
    const model = buildSidebarWorkspacePlacementModel({
      projects: fixture.projects,
      managedWorkspaces: collectManagedWorkspacePlacements({
        projects: fixture.projects,
        sessions: [fixture.session],
      }),
    });
    expect(model.workspaces.map((entry) => entry.workspaceId)).toEqual(["origin", "execution"]);
    expect(model.workspaces[0]?.managedWorkspaceIds).toEqual(["execution"]);
  });
  it("keeps a worker-only worktree visible under its originating project", () => {
    const fixture = workerSidebarFixture();
    const managedWorkspaces = collectManagedWorkspacePlacements({
      projects: fixture.projects,
      sessions: [fixture.session],
    });
    const model = buildSidebarWorkspacePlacementModel({
      projects: fixture.projects,
      managedWorkspaces,
    });
    expect(model.projects.map((entry) => entry.viewKey)).toEqual(["origin-project"]);
    expect(model.workspaces.map((entry) => entry.workspaceKey)).toEqual([
      "srv:origin",
      "srv:execution",
    ]);
    expect(model.workspaces[0]?.managedWorkspaceIds).toEqual(["execution"]);
    expect(fixture.session.agents.get("worker")).toBe(fixture.worker);
    expect(fixture.worker.workspaceId).toBe("execution");
    expect(fixture.session.workspaces.get("execution")?.workspaceDirectory).toBe(
      "/isolated/worker",
    );
    const activity = buildWorkspaceAgentActivityIndex(fixture.session.agents);
    const entries = buildSidebarWorkspaceEntries({
      placements: model.workspaces,
      sessions: [
        {
          serverId: "srv",
          workspaces: fixture.session.workspaces,
          workspaceAgentActivity: activity,
        },
      ],
    });
    expect(entries.get("srv:origin")?.statusBucket).toBe("running");
    expect(
      deriveProjectStatusBucket({
        workspaces: model.workspaces,
        sessions: {
          srv: {
            workspaces: fixture.session.workspaces,
            workspaceAgentActivity: activity,
          },
        },
      }),
    ).toBe("running");
  });
  it("keeps a worker workspace visible with stopped script definitions", () => {
    const fixture = workerSidebarFixture();
    fixture.execution.scripts = [
      "app",
      "daemon",
      "desktop",
      "ios-simulator",
      "preview",
      "typecheck",
    ].map((scriptName) => ({
      scriptName,
      type: "service",
      hostname: scriptName,
      port: null,
      proxyUrl: null,
      lifecycle: "stopped",
      health: null,
      exitCode: null,
      terminalId: null,
    }));
    const model = buildSidebarWorkspacePlacementModel({
      projects: fixture.projects,
      managedWorkspaces: collectManagedWorkspacePlacements({
        projects: fixture.projects,
        sessions: [fixture.session],
      }),
    });
    expect(model.workspaces.map((entry) => entry.workspaceId)).toEqual(["origin", "execution"]);
    expect(fixture.execution.scripts).toHaveLength(6);
  });
  it.each([
    { lifecycle: "running" as const, terminalId: null },
    { lifecycle: "stopped" as const, terminalId: "script-terminal" },
  ])("retains script access for $lifecycle with terminal $terminalId", (script) => {
    const fixture = workerSidebarFixture();
    fixture.execution.scripts = [
      {
        scriptName: "app",
        type: "service",
        hostname: "app",
        port: null,
        proxyUrl: null,
        health: null,
        exitCode: null,
        ...script,
      },
    ];
    const model = buildSidebarWorkspacePlacementModel({
      projects: fixture.projects,
      managedWorkspaces: collectManagedWorkspacePlacements({
        projects: fixture.projects,
        sessions: [fixture.session],
      }),
    });
    expect(model.workspaces.map((entry) => entry.workspaceId)).toEqual(["origin", "execution"]);
    expect(model.workspaces[1]?.projectViewKey).toBe("origin-project");
  });
  it("keeps an independent task's worker worktree row under the originating project", () => {
    const fixture = workerSidebarFixture();
    fixture.agents.set(
      "independent",
      agent({ id: "independent", workspaceId: "execution", status: "idle" }),
    );
    const managedWorkspaces = collectManagedWorkspacePlacements({
      projects: fixture.projects,
      sessions: [fixture.session],
    });
    const model = buildSidebarWorkspacePlacementModel({
      projects: fixture.projects,
      managedWorkspaces,
    });
    expect(model.projects.map((entry) => entry.viewKey)).toEqual(["origin-project"]);
    expect(model.workspaces.map((entry) => entry.workspaceId)).toEqual(["origin", "execution"]);
    expect(model.workspaces[1]?.projectViewKey).toBe("origin-project");
    expect(fixture.agents.get("independent")?.workspaceId).toBe("execution");
    expect(fixture.worker.parentAgentId).toBe("parent");
  });
  it("does not relocate an independent local workspace containing a managed worker", () => {
    const fixture = workerSidebarFixture();
    fixture.execution.workspaceKind = "local_checkout";
    fixture.agents.set(
      "independent",
      agent({ id: "independent", workspaceId: "execution", status: "idle" }),
    );
    expect(
      collectManagedWorkspacePlacements({
        projects: fixture.projects,
        sessions: [fixture.session],
      }),
    ).toEqual([]);
    const model = buildSidebarWorkspacePlacementModel({
      projects: fixture.projects,
    });
    expect(model.projects.map((entry) => entry.viewKey)).toEqual([
      "origin-project",
      "worker-project",
    ]);
    expect(model.workspaces.map((entry) => entry.workspaceId)).toEqual(["origin", "execution"]);
  });
  it("keeps the retained worktree visible after its last managed worker is removed", () => {
    const fixture = workerSidebarFixture();
    fixture.agents.delete("worker");
    fixture.agents.set(
      "independent",
      agent({ id: "independent", workspaceId: "execution", status: "idle" }),
    );
    expect(
      collectManagedWorkspacePlacements({
        projects: fixture.projects,
        sessions: [fixture.session],
      }),
    ).toEqual([]);
  });
  it("does not choose a project when workers belong to different originating tasks", () => {
    const fixture = workerSidebarFixture();
    const other = projectWorkspace("other", "running");
    fixture.session.workspaces.set(other.id, other);
    fixture.agents.set(
      "other-parent",
      agent({ id: "other-parent", workspaceId: other.id, status: "idle" }),
    );
    fixture.agents.set(
      "other-worker",
      agent({
        id: "other-worker",
        workspaceId: "execution",
        status: "idle",
        parentAgentId: "other-parent",
      }),
    );
    fixture.projects.push(project({ projectKey: "other-project", workspaceKeys: ["srv:other"] }));
    expect(
      collectManagedWorkspacePlacements({
        projects: fixture.projects,
        sessions: [fixture.session],
      }),
    ).toEqual([]);
  });
  it.each(["missing", "archived", "workspace-missing"])(
    "preserves visibility when the parent is %s",
    (state) => {
      const fixture = workerSidebarFixture();
      if (state === "missing") fixture.agents.delete("parent");
      if (state === "archived") fixture.parent.archivedAt = new Date(1);
      if (state === "workspace-missing") fixture.session.workspaces.delete("origin");
      expect(
        collectManagedWorkspacePlacements({
          projects: fixture.projects,
          sessions: [fixture.session],
        }),
      ).toEqual([]);
      expect(
        buildSidebarWorkspacePlacementModel({
          projects: fixture.projects,
        }).workspaces.map((entry) => entry.workspaceId),
      ).toContain("execution");
    },
  );
  it("keeps nested execution workspaces visible under the same originating project", () => {
    const fixture = workerSidebarFixture();
    const nested = projectWorkspace("nested", "running");
    nested.projectId = "nested-project";
    fixture.session.workspaces.set(nested.id, nested);
    fixture.agents.set(
      "grandchild",
      agent({
        id: "grandchild",
        workspaceId: nested.id,
        status: "running",
        parentAgentId: "worker",
      }),
    );
    fixture.projects.push(project({ projectKey: "nested-project", workspaceKeys: ["srv:nested"] }));
    const managedWorkspaces = collectManagedWorkspacePlacements({
      projects: fixture.projects,
      sessions: [fixture.session],
    });
    expect(managedWorkspaces.map((entry) => entry.parentWorkspaceKey)).toEqual([
      "srv:origin",
      "srv:origin",
    ]);
    const model = buildSidebarWorkspacePlacementModel({
      projects: fixture.projects,
      managedWorkspaces,
    });
    expect(model.projects.map((entry) => entry.viewKey)).toEqual(["origin-project"]);
    expect(model.workspaces.map((entry) => entry.workspaceId)).toEqual([
      "origin",
      "execution",
      "nested",
    ]);
    expect(model.workspaces[0]?.managedWorkspaceIds).toEqual(["execution", "nested"]);
  });
  it("retains original placement while the agent directory is incomplete", () => {
    const fixture = workerSidebarFixture();
    fixture.session.hasHydratedAgents = false;
    expect(
      collectManagedWorkspacePlacements({
        projects: fixture.projects,
        sessions: [fixture.session],
      }),
    ).toEqual([]);
  });
});

it("places exact native Factory members once when the host supports membership", () => {
  const base = workspaceWithForge(undefined, "https://github.com/acme/repo/pull/42");
  const member = createSidebarWorkspaceEntry({
    serverId: "one",
    workspace: {
      ...base,
      factoryMembership: {
        installationId: "project-factory:installation",
        projectId: base.projectId,
        serverId: "one",
        role: "factory",
      },
    },
  });
  const entries = new Map([[member.workspaceKey, member]]);
  expect(splitFactoryWorkspaces([member], entries, new Map([["one", true]]))).toEqual({
    factory: [member],
    work: [],
  });
  expect(splitFactoryWorkspaces([member], entries, new Map())).toEqual({
    factory: [],
    work: [member],
  });
});

it("rejects Factory placement for a relationship from another host or project", () => {
  const base = workspaceWithForge(undefined, "https://github.com/acme/repo/pull/42");
  for (const identity of [
    { serverId: "other", projectId: base.projectId },
    { serverId: "one", projectId: "other" },
  ]) {
    const member = createSidebarWorkspaceEntry({
      serverId: "one",
      workspace: {
        ...base,
        factoryMembership: {
          installationId: "installation",
          ...identity,
          role: "worker",
        },
      },
    });
    const entries = new Map([[member.workspaceKey, member]]);
    expect(splitFactoryWorkspaces([member], entries, new Map([["one", true]]))).toEqual({
      factory: [],
      work: [member],
    });
  }
});

it("updates retained PR rows when merging starts and stops without a daemon update", () => {
  const descriptor = workspaceWithForge("github", "https://github.com/acme/repo/pull/42");
  const initial = createSidebarWorkspaceEntry({
    serverId: "srv",
    workspace: descriptor,
  });
  const input = {
    placements: [initial],
    sessions: [
      {
        serverId: "srv",
        workspaces: new Map([[descriptor.id, descriptor]]),
        workspaceAgentActivity: new Map(),
      },
    ],
  };
  const idle = buildSidebarWorkspaceEntries(input);
  const merging = buildSidebarWorkspaceEntries({
    ...input,
    previousEntries: idle,
    isPrMergePending: (serverId, cwd) => serverId === "srv" && cwd === "/repo",
  });
  expect(merging.get(initial.workspaceKey)?.prHint?.activity).toBe("merging");
  expect(merging.get(initial.workspaceKey)).not.toBe(idle.get(initial.workspaceKey));
  const finished = buildSidebarWorkspaceEntries({
    ...input,
    previousEntries: merging,
  });
  expect(finished.get(initial.workspaceKey)?.prHint?.activity).toBeUndefined();
  expect(finished.get(initial.workspaceKey)).not.toBe(merging.get(initial.workspaceKey));
  const unchanged = buildSidebarWorkspaceEntries({
    ...input,
    previousEntries: finished,
  });
  expect(unchanged.get(initial.workspaceKey)).toBe(finished.get(initial.workspaceKey));
});

it("deduplicates Factory overview routes while retaining exact host/project identity", () => {
  const base = workspaceWithForge(undefined, "https://github.com/acme/repo/pull/42");
  const members = ["one", "one", "two"].map((serverId, index) =>
    createSidebarWorkspaceEntry({
      serverId,
      workspace: {
        ...base,
        id: `member-${index}`,
        factoryMembership: {
          installationId: "installation",
          serverId,
          projectId: base.projectId,
          role: index === 0 ? "factory" : "builds",
        },
      },
    }),
  );
  const entries = new Map(members.map((member) => [member.workspaceKey, member]));
  expect(factoryOverviewTargets(members, entries, new Set(["one", "two"]))).toEqual([
    {
      installationId: "installation",
      serverId: "one",
      projectId: base.projectId,
    },
    {
      installationId: "installation",
      serverId: "two",
      projectId: base.projectId,
    },
  ]);
  expect(
    factoryOverviewTargets(members, entries, new Set(["two"])).map((target) => target.serverId),
  ).toEqual(["two"]);
});

it("suppresses ambiguous installations and unavailable Factory overview surfaces", () => {
  const base = workspaceWithForge(undefined, "https://github.com/acme/repo/pull/42");
  const members = ["first", "second"].map((installationId, index) =>
    createSidebarWorkspaceEntry({
      serverId: "one",
      workspace: {
        ...base,
        id: `member-${index}`,
        factoryMembership: {
          installationId,
          serverId: "one",
          projectId: base.projectId,
          role: "worker",
        },
      },
    }),
  );
  const entries = new Map(members.map((member) => [member.workspaceKey, member]));
  expect(factoryOverviewTargets(members, entries, new Set(["one"]))).toEqual([]);
  expect(factoryOverviewTargets([members[0]!], entries, new Set())).toEqual([]);
});

it("does not treat a custom Factory label as built-in Factory membership", () => {
  const base = workspaceWithForge(undefined, "https://github.com/acme/repo/pull/42");
  const tagged = createSidebarWorkspaceEntry({
    serverId: "one",
    workspace: {
      ...base,
      labels: [" factory "],
      protected: true,
    },
  });
  const entries = new Map([[tagged.workspaceKey, tagged]]);
  expect(splitFactoryWorkspaces([tagged], entries, new Map())).toEqual({
    factory: [],
    work: [tagged],
  });
  expect(tagged.factoryMembership).toBeUndefined();
  expect(tagged.protected).toBe(true);
  tagged.labels = ["Factory research"];
  expect(splitFactoryWorkspaces([tagged], entries, new Map()).factory).toEqual([]);
});

it("retains unrelated projects and keyed row placements when one project reorders", () => {
  const select = createSidebarWorkspacePlacementSelector();
  const a = project({ projectKey: "a", workspaceKeys: ["srv:a1", "srv:a2"] });
  const b = project({ projectKey: "b", workspaceKeys: ["srv:b1"] });
  const before = select([a, b]);
  const after = select([{ ...a, workspaceKeys: ["srv:a2", "srv:a1"] }, b]);
  expect(after.projects[1]).toBe(before.projects[1]);
  expect(after.projects[0].workspaces[0]).toBe(before.projects[0].workspaces[1]);
  expect(after.projects[0].workspaces[1]).toBe(before.projects[0].workspaces[0]);
});

it("prepends newly discovered manual workspaces without dropping filtered saved keys", () => {
  const projects = [sidebarProject({ projectKey: "p", workspaceKeys: ["new", "b", "a"] })];
  expect(
    computeSidebarOrderUpdates({
      projects,
      persistedProjectOrder: ["p"],
      getWorkspaceOrder: () => ["srv:hidden", "srv:a", "srv:b"],
    }),
  ).toEqual({
    projectOrder: null,
    workspaceOrders: [
      {
        projectViewKey: "p",
        order: ["srv:new", "srv:hidden", "srv:a", "srv:b"],
      },
    ],
  });
  expect(
    computeSidebarOrderUpdates({ projects, persistedProjectOrder: ["p"] }).workspaceOrders,
  ).toEqual([]);
});

it("orders project Factory roles and places the system Mechanic after Releases", () => {
  const base = workspaceWithForge(undefined, "https://github.com/acme/repo/pull/42");
  const roles = ["worker", "Releases", "Foreman", "Builds", "Triage"].map((name) =>
    createSidebarWorkspaceEntry({
      serverId: "one",
      workspace: {
        ...base,
        id: name,
        title: `Project :: ${name}`,
        factoryMembership: {
          installationId: "project-factory:project",
          projectId: base.projectId,
          serverId: "one",
          role: "factory",
        },
      },
    }),
  );
  const mechanic = createSidebarWorkspaceEntry({
    serverId: "one",
    workspace: {
      ...base,
      id: "mechanic",
      title: "Mechanic",
      systemMembership: { role: "optimization-runner" },
    },
  });
  const entries = new Map([...roles, mechanic].map((entry) => [entry.workspaceKey, entry]));
  const grouped = splitFactoryWorkspaces([...roles, mechanic], entries, new Map([["one", true]]));
  expect(grouped.factory.map((entry) => entry.workspaceId)).toEqual([
    "Triage",
    "Foreman",
    "Builds",
    "Releases",
    "mechanic",
    "worker",
  ]);
  // Authoritative workspace IDs win even when user-set titles no longer name the role.
  const renamedEntries = new Map(
    [...entries].map(([key, entry]) => [key, { ...entry, title: "Renamed role" }]),
  );
  const daemonOrder = [roles[3], roles[4], roles[2], roles[1], mechanic];
  const ordered = splitFactoryWorkspaces(
    [...roles, mechanic],
    renamedEntries,
    new Map([["one", true]]),
    [
      {
        serverId: "one",
        projectId: base.projectId,
        state: "on",
        roles: daemonOrder.map((entry) => ({ workspaceId: entry.workspaceId })),
      },
    ],
  );
  expect(ordered.factory).toEqual(daemonOrder);
  expect(ordered.work.map((entry) => entry.workspaceId)).toEqual(["worker"]);
  const withoutMembers = splitFactoryWorkspaces([mechanic], entries, new Map([["one", true]]));
  expect(withoutMembers.factory).toEqual([]);
  expect(withoutMembers.work).toEqual([mechanic]);

  // Fallback grouping & ordering also places a system builds-runner workspace in the Builds slot.
  const systemBuilds = createSidebarWorkspaceEntry({
    serverId: "one",
    workspace: {
      ...base,
      id: "system-builds",
      title: "Vorteo :: Builds",
      systemMembership: { role: "builds-runner" },
    },
  });
  const nonBuildsRoles = roles.filter((entry) => entry.workspaceId !== "Builds");
  const systemEntries = new Map(
    [...nonBuildsRoles, systemBuilds, mechanic].map((entry) => [entry.workspaceKey, entry]),
  );
  const groupedWithSystemBuilds = splitFactoryWorkspaces(
    [...nonBuildsRoles, mechanic, systemBuilds],
    systemEntries,
    new Map([["one", true]]),
  );
  expect(groupedWithSystemBuilds.factory.map((entry) => entry.workspaceId)).toEqual([
    "Triage",
    "Foreman",
    "system-builds",
    "Releases",
    "mechanic",
    "worker",
  ]);
  expect(isSystemFactoryRole("builds-runner")).toBe(true);
  expect(isSystemFactoryRole("optimization-runner")).toBe(true);
  expect(isSystemFactoryRole("unknown")).toBe(false);
  expect(fallbackFactoryRoleForSystemRole("builds-runner")).toBe("factory-builds");
  expect(fallbackFactoryRoleForSystemRole("optimization-runner")).toBe("factory-mechanic");
  expect(fallbackFactoryRoleForSystemRole("unknown")).toBeNull();
});

it("keeps only reported roles in Factory, including an adopted Mechanic", () => {
  const base = workspaceWithForge(undefined, "https://github.com/acme/repo/pull/42");
  const mechanic = createSidebarWorkspaceEntry({
    serverId: "one",
    workspace: { ...base, id: "adopted", title: "Maintenance" },
  });
  const other = createSidebarWorkspaceEntry({
    serverId: "one",
    workspace: { ...base, id: "other" },
  });
  const work = createSidebarWorkspaceEntry({
    serverId: "one",
    workspace: { ...base, id: "work" },
  });
  const otherHost = createSidebarWorkspaceEntry({
    serverId: "two",
    workspace: { ...base, id: "other" },
  });
  const entries = new Map(
    [other, work, mechanic, otherHost].map((entry) => [entry.workspaceKey, entry]),
  );
  const states = [
    {
      serverId: "one",
      projectId: base.projectId,
      state: "on" as const,
      roles: [{ workspaceId: mechanic.workspaceId }],
    },
  ];
  expect(
    splitFactoryWorkspaces([other, work, mechanic, otherHost], entries, new Map(), states),
  ).toEqual({ factory: [mechanic], work: [other, work, otherHost] });
  expect(factoryOverviewTargets([other, mechanic], entries, new Set(["one"]), states)).toEqual([
    {
      serverId: "one",
      projectId: base.projectId,
      installationId: `project-factory:${base.projectId}`,
    },
  ]);
  const offState = [
    {
      serverId: "one",
      projectId: base.projectId,
      state: "off" as const,
      roles: [{ workspaceId: mechanic.workspaceId }],
    },
  ];
  expect(splitFactoryWorkspaces([other, work, mechanic], entries, new Map(), offState)).toEqual({
    factory: [],
    work: [other, work, mechanic],
  });
  expect(factoryOverviewTargets([other, mechanic], entries, new Set(["one"]), offState)).toEqual(
    [],
  );
  expect(splitFactoryWorkspaces([other, work, mechanic], entries, new Map())).toEqual({
    factory: [],
    work: [other, work, mechanic],
  });
});

it("keeps an older Factory controller out of the crew", () => {
  const base = workspaceWithForge(undefined, "https://github.com/acme/repo/pull/42");
  const member = createSidebarWorkspaceEntry({
    serverId: "one",
    workspace: {
      ...base,
      id: "foreman",
      title: "Project :: Foreman",
      factoryMembership: {
        installationId: "project-factory:project",
        projectId: base.projectId,
        serverId: "one",
        role: "factory",
      },
    },
  });
  const legacy = createSidebarWorkspaceEntry({
    serverId: "one",
    workspace: {
      ...base,
      id: "old",
      factoryMembership: {
        installationId: "legacy",
        projectId: base.projectId,
        serverId: "one",
        role: "factory",
      },
    },
  });
  const entries = new Map([legacy, member].map((entry) => [entry.workspaceKey, entry]));
  expect(splitFactoryWorkspaces([legacy, member], entries, new Map([["one", true]]))).toEqual({
    factory: [member],
    work: [legacy],
  });
  expect(factoryOverviewTargets([legacy, member], entries, new Set(["one"]))).toEqual([
    { serverId: "one", projectId: base.projectId, installationId: "project-factory:project" },
  ]);
});

it("lists a Dev issue worker under the Host Factory its labels name, without the unread green (#683)", () => {
  const base = workspaceWithForge(undefined, "https://github.com/acme/repo/pull/42");
  const worker = (id: string, workspaceId: string, labels: Record<string, string>) => ({
    ...agent({ id, workspaceId, status: "closed" }),
    requiresAttention: true,
    attentionReason: "finished" as const,
    labels,
  });
  const issueLabels = { "factory.issue": "345", "factory.installation": "host/vorteo" };
  const agents = new Map([
    ["a", worker("a", "ws-issue", issueLabels)],
    // A workspace with any agent outside the issue stays ordinary.
    ["b", worker("b", "ws-mixed", issueLabels)],
    ["c", worker("c", "ws-mixed", {})],
  ]);
  const activity = buildWorkspaceAgentActivityIndex(agents);
  const entry = (id: string) =>
    createSidebarWorkspaceEntry({
      serverId: "dev",
      workspace: { ...base, id, projectId: "dev-vorteo", status: "attention" },
      workspaceAgentActivity: activity,
    });
  const issue = entry("ws-issue");
  const mixed = entry("ws-mixed");
  expect(issue.factoryIssue).toEqual({ issue: 345, installation: "host/vorteo" });
  expect(issue.statusBucket).toBe("done");
  expect(mixed.factoryIssue).toBeUndefined();
  expect(mixed.statusBucket).toBe("attention");
  const entries = new Map([
    [issue.workspaceKey, issue],
    [mixed.workspaceKey, mixed],
  ]);
  const hostFactory = { serverId: "host", projectId: "vorteo", state: "on" as const, roles: [] };
  const groups = splitFactoryWorkspaces([issue, mixed], entries, new Map([["host", true]]), [
    hostFactory,
  ]);
  expect(groups.factory).toEqual([issue]);
  expect(groups.work).toEqual([mixed]);
  // Its Host Factory has no card on this client while Dev runs a Factory of its own: the worker
  // stays visible on a card for its own Factory, never on Dev's, and no two cards read the same
  // Factory.
  const cards = factoryCardModels({
    members: [issue],
    entries,
    states: [{ serverId: "dev", projectId: "dev-vorteo", state: "on", roles: [] }],
    plugins: [{ id: "factory", serverId: "dev", surfaces: [] }],
  });
  expect(cards.map((card) => [card.serverId, card.projectId, card.members])).toEqual([
    ["dev", "dev-vorteo", []],
    ["host", "vorteo", [issue]],
  ]);
  const pairs = cards.map((card) => `${card.serverId}/${card.projectId}`);
  expect(new Set(pairs).size).toBe(pairs.length);
  // A membership no reported role claims, kept from an older Factory, is not crew.
  const stale = createSidebarWorkspaceEntry({
    serverId: "host",
    workspace: {
      ...base,
      id: "ws-stale",
      projectId: "vorteo",
      factoryMembership: {
        installationId: "project-factory:vorteo",
        projectId: "vorteo",
        serverId: "host",
        role: "factory",
      },
    },
  });
  const staleGroups = splitFactoryWorkspaces(
    [stale],
    new Map([[stale.workspaceKey, stale]]),
    new Map([["host", true]]),
    [hostFactory],
  );
  expect(staleGroups.factory).toEqual([]);
  expect(staleGroups.work).toEqual([stale]);
});

it("lists every workspace of one Factory issue, opening the newest from its Runners row (#683)", () => {
  const member = (id: string, statusBucket: "running" | "done", enteredAt: number) => ({
    id,
    factoryIssue: { issue: 345, installation: null },
    statusBucket,
    statusEnteredAt: new Date(enteredAt),
  });
  const repair = member("repair", "done", 2_000);
  const first = member("first", "done", 1_000);
  const { byIssue } = groupFactoryMembers([first, repair]);
  // Not running: both list as Idle.
  expect(factoryIssueRows(byIssue, new Set()).idle).toEqual([repair, first]);
  // Running: the row opens the newest, and the other still lists as Idle.
  const rows = factoryIssueRows(byIssue, new Set([345]));
  expect(rows.opened.get(345)).toBe(repair);
  expect(rows.idle).toEqual([first]);
});

it("folds only reported roles into Factory, leaving a system workspace visible in its project", () => {
  const base = workspaceWithForge(undefined, "https://github.com/acme/repo/pull/275");
  const member = (id: string, fields: Partial<typeof base> = {}) =>
    createSidebarWorkspaceEntry({ serverId: "one", workspace: { ...base, id, ...fields } });
  const lead = member("lead");
  const mechanic = member("mechanic", { systemMembership: { role: "optimization-runner" } });
  // A system role no Factory role claims has no chip, so it must stay in the list.
  const builds = member("builds", { systemMembership: { role: "builds-runner" }, protected: true });
  const ordinary = member("ordinary");
  const members = [lead, mechanic, builds, ordinary];
  const entries = new Map(members.map((row) => [row.workspaceKey, row]));
  const roles = [lead, mechanic].map(({ workspaceId }) => ({ workspaceId }));
  // The Factory may run on this host or on another host of the same project.
  for (const serverId of ["one", "two"]) {
    const states = [{ serverId, projectId: base.projectId, state: "on" as const, roles }];
    const groups = splitFactoryWorkspaces(members, entries, new Map([["one", true]]), states);
    expect(new Set(groups.factory)).toEqual(new Set([lead, mechanic]));
    expect(groups.work).toEqual([builds, ordinary]);
  }
});
