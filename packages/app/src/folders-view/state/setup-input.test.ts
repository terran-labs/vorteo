import { expect, it } from "vitest";
import type { ProjectDescriptor, WorkspaceDescriptor } from "@/stores/session-store";
import { setupInputForDaemon, type RawDaemon } from "./setup-input";

const host = "host-a";
const project: ProjectDescriptor = {
  projectId: "repo",
  projectKey: "redwood",
  projectDisplayName: "Redwood Homes",
  projectCustomName: null,
  projectRootPath: "/redwood",
  projectKind: "git",
};

function space(id: string, overrides?: Partial<WorkspaceDescriptor>): WorkspaceDescriptor {
  return {
    id,
    projectId: project.projectId,
    projectDisplayName: project.projectDisplayName,
    projectRootPath: project.projectRootPath,
    projectKind: project.projectKind,
    workspaceDirectory: `/redwood/${id}`,
    workspaceKind: "local_checkout",
    name: id,
    status: "done",
    statusEnteredAt: null,
    archivingAt: null,
    diffStat: null,
    createdAt: null,
    lastUserMessageAt: null,
    scripts: [],
    ...overrides,
  };
}

function daemon(serverId: string, workspaces: WorkspaceDescriptor[]): RawDaemon {
  return { serverId, projects: [project], workspaces };
}

it("excludes Factory and system Spaces and the Projects they would create", () => {
  const factory = space("factory", {
    factoryMembership: {
      installationId: "factory",
      projectId: "repo",
      serverId: host,
      role: "factory",
    },
  });
  const system = space("system", { systemMembership: { role: "optimization-runner" } });
  const daemons = [daemon(host, [factory, system])];
  expect(setupInputForDaemon({ serverId: host, daemons })).toEqual({ projects: [], spaces: [] });
});

it("excludes a Space represented by a present owner on another daemon", () => {
  const mirror = space("mirror", {
    projectMembership: {
      key: "redwood",
      name: "Redwood Homes",
      environmentOwner: { serverId: "host-b", workspaceId: "owner" },
    },
  });
  const daemons = [daemon(host, [mirror]), daemon("host-b", [space("owner")])];
  expect(setupInputForDaemon({ serverId: host, daemons })).toEqual({ projects: [], spaces: [] });
});

it("excludes a Space without a resolvable Project", () => {
  const daemons = [daemon(host, [space("orphan", { projectId: "absent" })])];
  expect(setupInputForDaemon({ serverId: host, daemons })).toEqual({ projects: [], spaces: [] });
});

it("projects an ordinary Space with the sidebar's Project key", () => {
  const ordinary = space("Oak St Kitchen", { pinnedAt: "2026-12-01T00:00:00.000Z" });
  const daemons = [daemon(host, [ordinary])];
  expect(setupInputForDaemon({ serverId: host, daemons })).toEqual({
    projects: [{ key: "redwood", name: "Redwood Homes", directory: "/redwood" }],
    spaces: [
      {
        id: ordinary.id,
        name: ordinary.name,
        projectKey: "redwood",
        directory: ordinary.workspaceDirectory,
        pinned: true,
      },
    ],
  });
});

it("keeps the daemon eligible for setup while a registered owner is offline", () => {
  const mirror = space("mirror", {
    projectMembership: {
      key: "redwood",
      name: "Redwood Homes",
      environmentOwner: { serverId: "host-b", workspaceId: "owner" },
    },
  });
  const daemons = [daemon(host, [mirror]), daemon("host-b", [space("owner")])];
  const input = { serverId: host, daemons, offlineServerIds: new Set(["host-b"]) };
  expect(setupInputForDaemon(input)).toBeNull();
  expect(
    setupInputForDaemon({
      serverId: host,
      daemons: [daemon(host, [mirror]), daemon("host-b", [])],
    }),
  ).toMatchObject({ spaces: [{ id: "mirror" }] });
});

it("keeps a Project that has no Space, as the sidebar before folders listed it", () => {
  const empty: ProjectDescriptor = {
    ...project,
    projectId: "empty",
    projectKey: "birch",
    projectDisplayName: "Birch",
    projectRootPath: "/birch",
  };
  // An empty Vorteo System project has no sidebar row, so it gets no folder either.
  const system = { ...empty, projectId: "system", projectKey: `system:${host}` };
  const projects = [system, empty, project];
  const daemons = [{ serverId: host, projects, workspaces: [space("Kitchen")] }];
  const input = setupInputForDaemon({ serverId: host, daemons })!;
  expect(input.projects.map(({ key, directory }) => [key, directory])).toEqual([
    ["redwood", "/redwood"],
    ["birch", "/birch"],
  ]);
});

it("leaves a Project that is empty here to the daemon that has Spaces in it", () => {
  const daemons = [daemon(host, []), daemon("host-b", [space("Kitchen")])];
  expect(setupInputForDaemon({ serverId: host, daemons })!.projects).toEqual([]);
  expect(setupInputForDaemon({ serverId: "host-b", daemons })!.projects).toHaveLength(1);
});

it("keeps a Project whose only Space was moved into another Project", () => {
  const moved = space("Kitchen", { projectMembership: { key: "apple", name: "Apple" } });
  const { projects } = setupInputForDaemon({ serverId: host, daemons: [daemon(host, [moved])] })!;
  expect(projects.map(({ name }) => name).sort()).toEqual(["Apple", "Redwood Homes"]);
});
