import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { SidebarStateSchema } from "@getpaseo/protocol/sidebar-state";
import { SidebarStateStore } from "./store.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

test("devices share ordering and independent expansion changes durably", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sidebar-state-"));
  directories.push(directory);
  const file = path.join(directory, "sidebar.json");
  const store = new SidebarStateStore(file);
  expect((await store.read()).state).toBeNull();
  await store.change({ type: "initialize", state: { projectOrder: ["a", "b"] } });
  await store.change({ type: "initialize", state: { projectOrder: ["stale"] } });
  await Promise.all([
    store.change({
      type: "patch",
      patch: { projectOrder: ["b", "a"], workspaceOrderByProject: { a: ["two", "one"] } },
    }),
    store.change({ type: "patch", patch: { collapsedProjects: { a: true } } }),
    store.change({ type: "patch", patch: { collapsedProjects: { b: true } } }),
  ]);
  const saved = await store.read();
  expect(saved.state?.projectOrder).toEqual(["b", "a"]);
  expect(saved.state?.workspaceOrderByProject).toEqual({ a: ["two", "one"] });
  expect(saved.state?.collapsedProjects).toEqual({ a: true, b: true });
  expect(await new SidebarStateStore(file).read()).toEqual(saved);
});

test("folder patches are repaired and malformed folders are rejected with a clear error", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sidebar-state-"));
  directories.push(directory);
  const store = new SidebarStateStore(path.join(directory, "sidebar.json"));
  const createdAt = "2026-10-22T00:00:00.000Z";
  const root = { kind: "root" } as const;
  await store.change({ type: "initialize", state: { projectOrder: ["a", "b"] } });
  await store.change({
    type: "patch",
    patch: {
      sidebarFolders: {
        outer: { id: "outer", name: "Outer", parentId: null, scope: root, createdAt },
        inner: { id: "inner", name: "Inner", parentId: "outer", scope: root, createdAt },
      },
      itemFolder: { a: "inner", b: "outer" },
      childOrder: { root: ["folder:outer"], "folder:outer": ["folder:inner", "b"] },
    },
  });
  const cyclic = await store.change({
    type: "patch",
    patch: {
      sidebarFolders: {
        outer: { id: "outer", name: "Outer", parentId: "inner", scope: root, createdAt },
      },
    },
  });
  expect(cyclic.state?.sidebarFolders?.outer?.parentId).toBeNull();
  await expect(
    store.change({
      type: "patch",
      patch: {
        sidebarFolders: {
          loop: { id: "loop", name: "Loop", parentId: "loop", scope: root, createdAt },
        },
      },
    }),
  ).rejects.toThrow("Sidebar folder loop cannot be its own parent.");
  const removed = await store.change({ type: "patch", patch: { sidebarFolders: { outer: null } } });
  expect(removed.state?.sidebarFolders?.inner?.parentId).toBeNull();
  expect(removed.state?.itemFolder).toEqual({ a: "inner" });
  expect(removed.state?.childOrder).toEqual({ root: ["folder:inner", "b"] });
  expect(await new SidebarStateStore(path.join(directory, "sidebar.json")).read()).toEqual(removed);
});

test("project keys under a Projects folder alias move to the logical root once, after a backup", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sidebar-state-"));
  directories.push(directory);
  const file = path.join(directory, "sidebar.json");
  const OLD = "/Users/guest/dev";
  const ROOT = "/Users/owner/dev";
  const old = (suffix = "") => `host:srv_dev:${OLD}${suffix}`;
  const now = (suffix = "") => `host:srv_dev:${ROOT}${suffix}`;
  const createdAt = "2026-10-22T00:00:00.000Z";
  const saved = {
    revision: 7,
    state: {
      projectOrder: [old("/vorton"), "remote:github.com/a/b", now("/vorton"), old(), old("/freed")],
      pinnedWorkspaceOrder: ["srv_dev:wks_1"],
      workspaceOrderByProject: {
        [old("/vorton")]: ["srv_dev:wks_old"],
        [now("/vorton")]: ["srv_dev:wks_new"],
        [old()]: ["srv_dev:wks_root"],
      },
      collapsedProjects: { [old()]: true, [`${OLD}/bare`]: true },
      collapsedWorkspaceGroups: { [`standing:${old("/vorton")}`]: true, system: true },
      collapsedPinned: false,
      groupMode: "project",
      hostFilters: ["srv_dev"],
      projectFilters: [old("/vorton")],
      labelFilters: [],
      sidebarFolders: {
        f1: {
          id: "f1",
          name: "In project",
          parentId: null,
          scope: { kind: "project", projectKey: old("/vorton") },
          createdAt,
        },
      },
      itemFolder: { "srv_dev:wks_old": "f1" },
      childOrder: {
        root: [old("/vorton"), old("/freed")],
        [`project:${old("/vorton")}`]: ["folder:f1", "srv_dev:wks_old"],
      },
    },
  };
  await writeFile(file, JSON.stringify(saved));
  const open = () =>
    new SidebarStateStore(file, {
      projectsFolder: { root: ROOT, aliases: [OLD], keepPaths: [`${OLD}/freed`] },
      now: () => new Date(createdAt),
    });

  const migrated = await open().read();
  expect(migrated.revision).toBe(8);
  expect(migrated.state).toMatchObject({
    // The new key keeps its place and value; the old duplicate is dropped. Kept paths stay.
    projectOrder: ["remote:github.com/a/b", now("/vorton"), now(), old("/freed")],
    pinnedWorkspaceOrder: ["srv_dev:wks_1"],
    workspaceOrderByProject: {
      [now("/vorton")]: ["srv_dev:wks_new"],
      [now()]: ["srv_dev:wks_root"],
    },
    collapsedProjects: { [now()]: true, [`${ROOT}/bare`]: true },
    collapsedWorkspaceGroups: { [`standing:${now("/vorton")}`]: true, system: true },
    hostFilters: ["srv_dev"],
    projectFilters: [now("/vorton")],
    itemFolder: { "srv_dev:wks_old": "f1" },
    childOrder: {
      root: [now("/vorton"), old("/freed")],
      [`project:${now("/vorton")}`]: ["folder:f1", "srv_dev:wks_old"],
    },
  });
  expect(migrated.state?.sidebarFolders?.f1?.scope).toEqual({
    kind: "project",
    projectKey: now("/vorton"),
  });
  const backups = (await readdir(directory)).filter((name) => name.includes("before-projects"));
  expect(backups).toHaveLength(1);
  expect(JSON.parse(await readFile(path.join(directory, backups[0]!), "utf8"))).toEqual(saved);

  // Opening again changes nothing and writes no second backup.
  expect(await open().read()).toEqual(migrated);
  expect((await readdir(directory)).filter((name) => name.includes("before-projects"))).toEqual(
    backups,
  );
});

test("a store without Projects folder aliases leaves saved keys alone", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sidebar-state-"));
  directories.push(directory);
  const file = path.join(directory, "sidebar.json");
  const store = new SidebarStateStore(file, {
    projectsFolder: { root: "/Users/owner/dev", aliases: [] },
  });
  await store.change({ type: "initialize", state: { projectOrder: ["/Users/guest/dev/a"] } });
  expect((await new SidebarStateStore(file).read()).state?.projectOrder).toEqual([
    "/Users/guest/dev/a",
  ]);
});

test("onChanged fires on renameProjectKey and alias migration, skips no-op patches, and isolates listener errors", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sidebar-state-"));
  directories.push(directory);
  const file = path.join(directory, "sidebar.json");
  const events: number[] = [];
  let shouldThrow = false;
  const store = new SidebarStateStore(file, {
    onChanged: (snapshot) => {
      events.push(snapshot.revision);
      if (shouldThrow) throw new Error("listener boom");
    },
  });

  await store.change({ type: "initialize", state: { projectOrder: ["old-key"] } });
  // No-op patch does not increment revision or emit onChanged.
  await store.change({ type: "patch", patch: { projectOrder: ["old-key"] } });
  expect(events).toEqual([1]);

  // renameProjectKey emits onChanged and a throwing listener does not break persistence.
  shouldThrow = true;
  const renamed = await store.renameProjectKey("old-key", "new-key");
  expect(renamed.revision).toBe(2);
  expect(renamed.state?.projectOrder).toEqual(["new-key"]);
  expect(events).toEqual([1, 2]);
  expect((await store.read()).state?.projectOrder).toEqual(["new-key"]);

  // Opening a store with a Projects folder alias emits onChanged during migration.
  const migratedEvents: number[] = [];
  const aliasFile = path.join(directory, "alias-sidebar.json");
  await writeFile(
    aliasFile,
    JSON.stringify({
      revision: 3,
      state: {
        projectOrder: ["host:srv:/Users/guest/dev/app"],
        pinnedWorkspaceOrder: [],
        workspaceOrderByProject: {},
        collapsedProjects: {},
        collapsedWorkspaceGroups: {},
        collapsedPinned: false,
        groupMode: "project",
        hostFilters: [],
        projectFilters: [],
        labelFilters: [],
      },
    }),
  );
  const migratedStore = new SidebarStateStore(aliasFile, {
    projectsFolder: { root: "/Users/owner/dev", aliases: ["/Users/guest/dev"], keepPaths: [] },
    now: () => new Date("2026-11-30T00:00:00.000Z"),
    onChanged: (snapshot) => migratedEvents.push(snapshot.revision),
  });
  const migrated = await migratedStore.read();
  expect(migrated.revision).toBe(4);
  expect(migratedEvents).toEqual([4]);
});

test("reconcileWithRegistries migrates legacy tuple keys, prunes deleted projects and archived/unpinned workspaces, strips false flags, preserves remote hosts, and drops retired connections", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sidebar-state-hygiene-"));
  directories.push(directory);
  const file = path.join(directory, "sidebar.json");
  const serverId = "srv_local";
  const remoteServerId = "srv_remote";
  // A paired host that is merely offline keeps its state; a retired connection loses it.
  const retiredServerId = "srv_retired";
  const activeProjectKey = `host:${serverId}:/work/active`;
  const retiredProjectKey = `host:${retiredServerId}:/work/dev`;
  const deletedProjectKey = `host:${serverId}:/work/deleted`;
  const remoteProjectKey = `host:${remoteServerId}:/work/remote`;
  const legacyActiveTuple = JSON.stringify([serverId, "prj_active"]);
  const legacyDeletedTuple = JSON.stringify([serverId, "prj_deleted"]);
  const remoteTuple = JSON.stringify([remoteServerId, "prj_other"]);

  const initial = {
    revision: 12,
    state: {
      projectOrder: [
        legacyActiveTuple,
        activeProjectKey,
        legacyDeletedTuple,
        deletedProjectKey,
        remoteProjectKey,
        remoteTuple,
        retiredProjectKey,
      ],
      pinnedWorkspaceOrder: [
        `${serverId}:wks_pinned`,
        `${serverId}:wks_unpinned`,
        `${serverId}:wks_archived`,
        `${remoteServerId}:wks_remote_pinned`,
        `${retiredServerId}:wks_dev_pinned`,
      ],
      workspaceOrderByProject: {
        [legacyActiveTuple]: [`${serverId}:wks_pinned`, `${serverId}:wks_archived`],
        [activeProjectKey]: [`${serverId}:wks_unpinned`, `${serverId}:wks_archived`],
        [legacyDeletedTuple]: [`${serverId}:wks_archived`],
        [deletedProjectKey]: [`${serverId}:wks_archived`],
        [remoteProjectKey]: [`${remoteServerId}:wks_remote_pinned`],
        [retiredProjectKey]: [`${retiredServerId}:wks_dev_pinned`],
      },
      collapsedProjects: {
        [activeProjectKey]: false,
        [deletedProjectKey]: false,
        [legacyDeletedTuple]: true,
        [remoteProjectKey]: true,
        [retiredProjectKey]: true,
        [`system:${serverId}`]: false,
      },
      collapsedWorkspaceGroups: {
        [`standing:${activeProjectKey}`]: true,
        [`factory:${activeProjectKey}`]: false,
        [`standing:${deletedProjectKey}`]: true,
        [`standing:${retiredProjectKey}`]: true,
      },
      collapsedPinned: false,
      groupMode: "project" as const,
      hostFilters: [serverId],
      projectFilters: [legacyActiveTuple, deletedProjectKey, remoteProjectKey, retiredProjectKey],
      labelFilters: [],
      childOrder: {
        root: [
          legacyActiveTuple,
          activeProjectKey,
          deletedProjectKey,
          remoteProjectKey,
          retiredProjectKey,
        ],
        [`project:${legacyActiveTuple}`]: [`${serverId}:wks_pinned`, `${serverId}:wks_archived`],
        [`project:${activeProjectKey}`]: [`${serverId}:wks_unpinned`, `${serverId}:wks_archived`],
        [`project:${deletedProjectKey}`]: [`${serverId}:wks_archived`],
        [`project:${retiredProjectKey}`]: [`${retiredServerId}:wks_dev_pinned`],
      },
    },
  };
  await writeFile(file, JSON.stringify(initial));

  const store = new SidebarStateStore(file, {
    now: () => new Date("2026-12-14T00:00:00.000Z"),
  });
  const projects = [
    {
      projectId: "prj_active",
      rootPath: "/work/active",
      kind: "git" as const,
      displayName: "active",
      projectKey: activeProjectKey,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      archivedAt: null,
    },
  ];
  const workspaces = [
    {
      workspaceId: "wks_pinned",
      projectId: "prj_active",
      cwd: "/work/active",
      kind: "directory" as const,
      displayName: "Pinned",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      pinnedAt: "2026-12-02T00:00:00.000Z",
      archivedAt: null,
    },
    {
      workspaceId: "wks_unpinned",
      projectId: "prj_active",
      cwd: "/work/active",
      kind: "directory" as const,
      displayName: "Unpinned",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      pinnedAt: null,
      archivedAt: null,
    },
    {
      workspaceId: "wks_archived",
      projectId: "prj_active",
      cwd: "/work/active",
      kind: "directory" as const,
      displayName: "Archived",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-02T00:00:00.000Z",
      pinnedAt: null,
      archivedAt: "2026-12-02T00:00:00.000Z",
    },
  ];

  const cleaned = await store.reconcileWithRegistries({
    serverId,
    projects,
    workspaces,
    retiredServerIds: [retiredServerId],
  });

  expect(cleaned.revision).toBe(13);
  expect(cleaned.state).toMatchObject({
    projectOrder: [activeProjectKey, remoteProjectKey, remoteTuple],
    pinnedWorkspaceOrder: [`${serverId}:wks_pinned`, `${remoteServerId}:wks_remote_pinned`],
    workspaceOrderByProject: {
      [activeProjectKey]: [`${serverId}:wks_unpinned`, `${serverId}:wks_pinned`],
      [remoteProjectKey]: [`${remoteServerId}:wks_remote_pinned`],
    },
    collapsedProjects: { [remoteProjectKey]: true },
    collapsedWorkspaceGroups: { [`standing:${activeProjectKey}`]: true },
    projectFilters: [activeProjectKey, remoteProjectKey],
    childOrder: {
      root: [activeProjectKey, remoteProjectKey],
      [`project:${activeProjectKey}`]: [`${serverId}:wks_unpinned`, `${serverId}:wks_pinned`],
    },
  });

  // The retired connection keeps nothing, while the offline paired host keeps everything.
  const retiredTraces = JSON.stringify(cleaned.state).includes(retiredServerId);
  expect(retiredTraces).toBe(false);
  expect(cleaned.state.pinnedWorkspaceOrder).toContain(`${remoteServerId}:wks_remote_pinned`);

  const backups = (await readdir(directory)).filter((name) => name.includes("before-hygiene"));
  expect(backups).toHaveLength(1);

  // Re-running with the same registries is idempotent and writes no second backup.
  const second = await store.reconcileWithRegistries({ serverId, projects, workspaces });
  expect(second.revision).toBe(13);
  expect((await readdir(directory)).filter((name) => name.includes("before-hygiene"))).toEqual(
    backups,
  );
});

test("reconcileWithRegistries preserves remote:* project keys archived locally and joined host:* keys holding remote workspaces", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sidebar-state-multihost-"));
  directories.push(directory);
  const file = path.join(directory, "sidebar.json");
  const localServerId = "srv_host";
  const devServerId = "srv_dev";
  const remoteRepoKey = "remote:github.com/acme/shared-app";
  const joinedHostKey = `host:${localServerId}:/projects/shared-non-git`;
  const joinedFolderHostKey = `host:${localServerId}:/projects/shared-folder-only`;
  const localDeletedHostKey = `host:${localServerId}:/projects/local-only-deleted`;

  await writeFile(
    file,
    JSON.stringify({
      revision: 5,
      state: {
        projectOrder: [remoteRepoKey, joinedHostKey, joinedFolderHostKey, localDeletedHostKey],
        pinnedWorkspaceOrder: [
          `${localServerId}:wks_local_archived`,
          `${devServerId}:wks_dev_remote`,
        ],
        workspaceOrderByProject: {
          [joinedHostKey]: [`${localServerId}:wks_local_archived`, `${devServerId}:wks_dev_joined`],
          [localDeletedHostKey]: [`${localServerId}:wks_local_archived`],
        },
        collapsedProjects: {
          [remoteRepoKey]: true,
          [joinedHostKey]: true,
          [joinedFolderHostKey]: true,
          [localDeletedHostKey]: true,
        },
        collapsedWorkspaceGroups: {
          [`standing:${remoteRepoKey}`]: true,
        },
        collapsedPinned: false,
        groupMode: "project" as const,
        hostFilters: [],
        projectFilters: [remoteRepoKey, joinedHostKey, joinedFolderHostKey, localDeletedHostKey],
        labelFilters: [],
        sidebarFolders: {
          fld_remote: {
            id: "fld_remote",
            name: "Shared",
            scope: { kind: "project", projectKey: remoteRepoKey },
            parentId: null,
            createdAt: "2026-12-01T00:00:00.000Z",
          },
          fld_joined: {
            id: "fld_joined",
            name: "Dev workspaces",
            scope: { kind: "project", projectKey: joinedFolderHostKey },
            parentId: null,
            createdAt: "2026-12-01T00:00:00.000Z",
          },
        },
        itemFolder: {
          [`${localServerId}:wks_local_archived`]: "fld_remote",
          [`${devServerId}:wks_dev_in_folder`]: "fld_joined",
        },
        childOrder: {
          root: [remoteRepoKey, joinedHostKey, joinedFolderHostKey, localDeletedHostKey],
          [`project:${remoteRepoKey}`]: [
            "folder:fld_remote",
            `${localServerId}:wks_local_archived`,
          ],
          [`project:${joinedHostKey}`]: [
            `${localServerId}:wks_local_archived`,
            `${devServerId}:wks_dev_joined`,
          ],
          [`project:${joinedFolderHostKey}`]: ["folder:fld_joined"],
          "folder:fld_joined": [`${devServerId}:wks_dev_in_folder`],
          [`project:${localDeletedHostKey}`]: [`${localServerId}:wks_local_archived`],
        },
      },
    }),
  );

  const store = new SidebarStateStore(file, {
    now: () => new Date("2026-12-14T01:00:00.000Z"),
  });
  const cleaned = await store.reconcileWithRegistries({
    serverId: localServerId,
    projects: [
      {
        projectId: "prj_remote_archived_locally",
        rootPath: "/projects/shared-app",
        kind: "git",
        displayName: "shared-app",
        projectKey: remoteRepoKey,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-02T00:00:00.000Z",
        archivedAt: "2026-12-02T00:00:00.000Z",
      },
    ],
    workspaces: [
      {
        workspaceId: "wks_local_archived",
        projectId: "prj_remote_archived_locally",
        cwd: "/projects/shared-app",
        kind: "local_checkout",
        displayName: "main",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-02T00:00:00.000Z",
        pinnedAt: null,
        archivedAt: "2026-12-02T00:00:00.000Z",
      },
    ],
  });

  expect(cleaned.revision).toBe(6);
  expect(cleaned.state?.projectOrder).toEqual([remoteRepoKey, joinedHostKey, joinedFolderHostKey]);
  expect(cleaned.state?.pinnedWorkspaceOrder).toEqual([`${devServerId}:wks_dev_remote`]);
  expect(cleaned.state?.workspaceOrderByProject).toEqual({
    [joinedHostKey]: [`${devServerId}:wks_dev_joined`],
  });
  expect(cleaned.state?.collapsedProjects).toEqual({
    [remoteRepoKey]: true,
    [joinedHostKey]: true,
    [joinedFolderHostKey]: true,
  });
  expect(cleaned.state?.collapsedWorkspaceGroups).toEqual({
    [`standing:${remoteRepoKey}`]: true,
  });
  expect(cleaned.state?.projectFilters).toEqual([
    remoteRepoKey,
    joinedHostKey,
    joinedFolderHostKey,
  ]);
  expect(cleaned.state?.sidebarFolders?.fld_remote).toBeDefined();
  expect(cleaned.state?.sidebarFolders?.fld_joined).toBeDefined();
  expect(cleaned.state?.itemFolder).toEqual({
    [`${devServerId}:wks_dev_in_folder`]: "fld_joined",
  });
  expect(cleaned.state?.childOrder?.[`project:${remoteRepoKey}`]).toEqual(["folder:fld_remote"]);
  expect(cleaned.state?.childOrder?.[`project:${joinedHostKey}`]).toEqual([
    `${devServerId}:wks_dev_joined`,
  ]);
  expect(cleaned.state?.childOrder?.[`project:${localDeletedHostKey}`]).toBeUndefined();
});

// The startup clean-up removes only keys it reads as this host's projects or workspaces. Entries
// and containers added by later layout work, such as `thread:` rows and `tree` containers, pass
// through untouched.
test("reconcileWithRegistries leaves keys it does not know untouched", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sidebar-state-unknown-"));
  directories.push(directory);
  const file = path.join(directory, "sidebar.json");
  const serverId = "srv_host";
  const projectKey = `host:${serverId}:/projects/app`;
  await writeFile(
    file,
    JSON.stringify({
      revision: 1,
      state: {
        projectOrder: [projectKey],
        pinnedWorkspaceOrder: [],
        workspaceOrderByProject: { [projectKey]: [`${serverId}:wks_live`] },
        collapsedProjects: {},
        collapsedWorkspaceGroups: {},
        collapsedPinned: false,
        groupMode: "project" as const,
        hostFilters: [],
        projectFilters: [],
        labelFilters: [],
        sidebarFolders: {
          fld_a: {
            id: "fld_a",
            name: "Kitchen",
            scope: { kind: "project", projectKey },
            parentId: null,
            createdAt: "2026-12-01T00:00:00.000Z",
          },
        },
        itemFolder: { "thread:thr_1": "fld_a" },
        childOrder: {
          root: [projectKey],
          [`project:${projectKey}`]: ["folder:fld_a", `${serverId}:wks_live`, "thread:thr_2"],
          "folder:fld_a": ["thread:thr_1"],
          "tree:thr_2": ["thread:thr_3"],
        },
      },
    }),
  );
  const store = new SidebarStateStore(file, { now: () => new Date("2026-12-19T01:00:00.000Z") });
  const cleaned = await store.reconcileWithRegistries({
    serverId,
    projects: [
      {
        projectId: "prj_app",
        rootPath: "/projects/app",
        kind: "directory",
        displayName: "app",
        projectKey,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
        archivedAt: null,
      },
    ],
    workspaces: [
      {
        workspaceId: "wks_live",
        projectId: "prj_app",
        cwd: "/projects/app",
        kind: "directory",
        displayName: "main",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
        pinnedAt: null,
        archivedAt: null,
      },
    ],
  });
  expect(cleaned.state?.itemFolder).toEqual({ "thread:thr_1": "fld_a" });
  expect(cleaned.state?.childOrder?.[`project:${projectKey}`]).toEqual([
    "folder:fld_a",
    `${serverId}:wks_live`,
    "thread:thr_2",
  ]);
  expect(cleaned.state?.childOrder?.["folder:fld_a"]).toEqual(["thread:thr_1"]);
  expect(cleaned.state?.childOrder?.["tree:thr_2"]).toEqual(["thread:thr_3"]);
});

// Every stored key that the folder sidebar added. The guard below fails when the protocol gains a
// key that is in neither list, so a new key is sorted before the clean-up meets it.
const SIDEBAR_KEYS_BEFORE_FOLDER_TREE = new Set([
  "projectOrder",
  "pinnedWorkspaceOrder",
  "workspaceOrderByProject",
  "collapsedProjects",
  "collapsedWorkspaceGroups",
  "collapsedPinned",
  "groupMode",
  "hostFilters",
  "projectFilters",
  "labelFilters",
  "sidebarFolders",
  "itemFolder",
  "childOrder",
  "collapsedFolders",
]);
const FOLDER_TREE_KEYS = [
  "folderPlaces",
  "folderPlacesByServer",
  "startingPlaces",
  "folderForward",
  "treeFolders",
  "treeOrder",
  "treeCollapsed",
  "treePinned",
  "treeArchived",
  "treeSpots",
  "treeSetup",
  "sidebarViewMode",
  "appliedEdits",
] as const;

test("the startup clean-up keeps every folder-tree key as stored", async () => {
  expect(
    Object.keys(SidebarStateSchema.shape).filter(
      (key) => !SIDEBAR_KEYS_BEFORE_FOLDER_TREE.has(key),
    ),
  ).toEqual([...FOLDER_TREE_KEYS]);

  const directory = await mkdtemp(path.join(os.tmpdir(), "sidebar-state-tree-"));
  directories.push(directory);
  const file = path.join(directory, "sidebar.json");
  const serverId = "srv_host";
  const liveProjectKey = `host:${serverId}:/projects/app`;
  const deletedProjectKey = `host:${serverId}:/projects/gone`;
  const createdAt = "2026-12-19T00:00:00.000Z";
  const tree = {
    folderPlaces: {
      "p:app": { serverId, path: "/projects/app" },
      fld_gone: { serverId, path: "/projects/gone" },
    },
    folderPlacesByServer: { "p:app": { srv_other: { path: "/work/app" } } },
    startingPlaces: { [serverId]: { path: "/projects" }, srv_other: { path: "/work" } },
    folderForward: { fld_old: "p:app", fld_older: null },
    treeFolders: {
      "p:app": { id: "p:app", name: "app", parentId: null, createdAt },
      "p:gone": { id: "p:gone", name: "gone", parentId: null, createdAt },
      fld_kitchen: { id: "fld_kitchen", name: "Kitchen", parentId: "p:app", createdAt },
    },
    treeOrder: {
      root: ["folder:p:app", "folder:p:gone", `thread:${serverId}:thr_top`],
      "folder:p:app": ["folder:fld_kitchen", `thread:${serverId}:thr_app`],
      "folder:p:gone": [`thread:${serverId}:thr_gone`],
      "folder:fld_kitchen": ["thread:srv_other:thr_remote"],
    },
    treeCollapsed: { "p:gone": true, fld_kitchen: false },
    treePinned: { fld_kitchen: true },
    treeArchived: { "p:gone": { at: createdAt, threads: [`thread:${serverId}:thr_gone`] } },
    treeSpots: {
      [`thread:${serverId}:thr_app`]: {
        container: "folder:p:app",
        below: "fld_kitchen",
        at: 0,
      },
    },
    treeSetup: { [serverId]: { at: createdAt }, srv_other: { at: createdAt } },
    sidebarViewMode: "folders",
    appliedEdits: ["edit-create-kitchen", "edit-remove-old"],
  };
  await writeFile(
    file,
    JSON.stringify({
      revision: 3,
      state: {
        projectOrder: [liveProjectKey, deletedProjectKey],
        pinnedWorkspaceOrder: [],
        workspaceOrderByProject: { [deletedProjectKey]: [`${serverId}:wks_gone`] },
        collapsedProjects: { [deletedProjectKey]: true },
        collapsedWorkspaceGroups: {},
        collapsedPinned: false,
        groupMode: "project" as const,
        hostFilters: [],
        projectFilters: [],
        labelFilters: [],
        ...tree,
      },
    }),
  );
  const store = new SidebarStateStore(file, { now: () => new Date("2026-12-20T00:00:00.000Z") });
  const cleaned = await store.reconcileWithRegistries({
    serverId,
    projects: [
      {
        projectId: "prj_app",
        rootPath: "/projects/app",
        kind: "directory",
        displayName: "app",
        projectKey: liveProjectKey,
        createdAt,
        updatedAt: createdAt,
        archivedAt: null,
      },
    ],
    workspaces: [],
  });

  // The clean-up ran: it pruned the deleted project from today's lists.
  expect(cleaned.revision).toBe(4);
  expect(cleaned.state?.projectOrder).toEqual([liveProjectKey]);
  for (const key of FOLDER_TREE_KEYS) expect(cleaned.state?.[key]).toEqual(tree[key]);
  expect((await new SidebarStateStore(file).read()).state).toEqual(cleaned.state);
});

test("a file written with places and forwards is read back whole", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sidebar-state-"));
  directories.push(directory);
  const file = path.join(directory, "sidebar.json");
  const store = new SidebarStateStore(file);
  const createdAt = "2026-12-19T00:00:00.000Z";
  const root = { kind: "root" } as const;
  await store.change({
    type: "initialize",
    state: {
      sidebarFolders: {
        kept: { id: "kept", name: "Kept", parentId: null, scope: root, createdAt },
        gone: { id: "gone", name: "Gone", parentId: "kept", scope: root, createdAt },
      },
      childOrder: { "folder:gone": ["thread:srv:t1"] },
      folderPlaces: { kept: { serverId: "srv", path: "/work/site" } },
      startingPlaces: { srv: { path: "/work" } },
    },
  });
  await store.change({ type: "patch", patch: { sidebarFolders: { gone: null } } });
  const saved = await new SidebarStateStore(file).read();
  expect(saved.state?.folderPlaces).toEqual({ kept: { serverId: "srv", path: "/work/site" } });
  expect(saved.state?.startingPlaces).toEqual({ srv: { path: "/work" } });
  expect(saved.state?.folderForward).toEqual({ gone: "kept" });
  expect(saved.state?.childOrder).toEqual({ "folder:kept": ["thread:srv:t1"] });
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual(saved);
});

test("the first set-up of the folder sidebar keeps a dated copy of the file", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sidebar-state-"));
  directories.push(directory);
  const file = path.join(directory, "sidebar.json");
  const store = new SidebarStateStore(file, { now: () => new Date("2026-12-19T10:20:30.000Z") });
  const at = "2026-12-19T00:00:00.000Z";
  const setup = (id: string) => ({
    at,
    treeFolders: { [id]: { id, name: id, parentId: null, createdAt: at } },
  });
  const copies = async () =>
    (await readdir(directory)).filter((name) => name.includes(".before-folders-"));

  await store.change({ type: "initialize", state: { projectOrder: ["a", "b"] } });
  const before = await readFile(file, "utf8");
  const hostSetup = { editId: "set-up-host", createIfAbsent: { host: setup("p:a") } };
  await store.change({ type: "patch", patch: hostSetup });
  expect(await copies()).toEqual(["sidebar.json.before-folders-2026-12-19T10-20-30-000Z"]);
  expect(await readFile(path.join(directory, (await copies())[0]!), "utf8")).toBe(before);
  // The same set-up again writes nothing, and a second daemon's set-up is not the first.
  await store.change({ type: "patch", patch: hostSetup });
  await store.change({
    type: "patch",
    patch: { editId: "set-up-dev", createIfAbsent: { dev: setup("p:b") } },
  });
  expect(await copies()).toHaveLength(1);
  // Moving projects into folders starts from a copy of the file as it is now.
  const now = await readFile(file, "utf8");
  const backup = await store.backUpBeforeProjects();
  expect(await readFile(path.join(directory, backup!), "utf8")).toBe(now);
  const saved = await store.read();
  expect(Object.keys(saved.state?.treeFolders ?? {}).sort()).toEqual(["p:a", "p:b"]);
  expect(Object.keys(saved.state?.treeSetup ?? {}).sort()).toEqual(["dev", "host"]);

  // An initialize never carries the tree (settled point 4), so a new file has nothing to copy.
  const fresh = path.join(directory, "fresh.json");
  const initialized = await new SidebarStateStore(fresh).change({
    type: "initialize",
    state: {
      projectOrder: ["a"],
      editId: "set-up-fresh",
      createIfAbsent: { host: setup("p:a") },
      treeFolders: { "p:b": setup("p:b").treeFolders["p:b"] },
      treeOrder: { root: ["folder:p:b"] },
      appliedEdits: ["forged"],
    },
  });
  expect(initialized.state?.projectOrder).toEqual(["a"]);
  for (const key of ["treeFolders", "treeOrder", "treeSetup", "appliedEdits"] as const)
    expect(initialized.state?.[key]).toBeUndefined();
  expect((await readdir(directory)).filter((name) => name.startsWith("fresh.json"))).toEqual([
    "fresh.json",
  ]);
});

test("O5: a stored file with an order list over the limit is still read and can be changed", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sidebar-state-"));
  directories.push(directory);
  const file = path.join(directory, "sidebar.json");
  const store = new SidebarStateStore(file);
  await store.change({ type: "initialize", state: { projectOrder: ["a"] } });
  const stored = JSON.parse(await readFile(file, "utf8"));
  stored.state.treeFolders = {
    f: { id: "f", name: "Site", parentId: null, createdAt: "2026-12-19T00:00:00.000Z" },
  };
  stored.state.treeOrder = {
    root: Array.from({ length: 10_005 }, (_, index) => `thread:srv:${index}`),
  };
  await writeFile(file, JSON.stringify(stored));

  const read = await new SidebarStateStore(file).read();
  expect(read.state?.treeOrder?.root).toHaveLength(10_000);
  expect(read.state?.treeFolders?.f?.name).toBe("Site");
  const changed = await new SidebarStateStore(file).change({
    type: "patch",
    patch: { projectOrder: ["b", "a"] },
  });
  expect(changed.state?.projectOrder).toEqual(["b", "a"]);
  expect((await new SidebarStateStore(file).read()).state?.treeFolders?.f?.name).toBe("Site");
});

test("L1: sending the same set-up again writes nothing", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sidebar-state-"));
  directories.push(directory);
  const file = path.join(directory, "sidebar.json");
  const events: number[] = [];
  const store = new SidebarStateStore(file, {
    onChanged: (snapshot) => events.push(snapshot.revision),
  });
  const at = "2026-12-19T00:00:00.000Z";
  const patch = {
    editId: "set-up-host",
    createIfAbsent: {
      host: {
        at,
        treeFolders: { f: { id: "f", name: "Site", parentId: null, createdAt: at } },
        folderPlaces: { f: { serverId: "host", path: "/work" } },
      },
    },
  };
  const first = await store.change({ type: "patch", patch });
  const second = await new SidebarStateStore(file, {
    onChanged: (snapshot) => events.push(snapshot.revision),
  }).change({ type: "patch", patch });
  expect(second.revision).toBe(first.revision);
  expect(events).toEqual([first.revision]);
});

test("a workspace's folder follows its automatic name, and a name a person gave it stays", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sidebar-state-"));
  directories.push(directory);
  const store = new SidebarStateStore(path.join(directory, "sidebar.json"));
  const at = "2026-12-23T00:00:00.000Z";
  const folder = { id: "f", name: "garden-plans", parentId: null, createdAt: at };
  await store.change({
    type: "patch",
    patch: { editId: "set-up", createIfAbsent: { host: { at, treeFolders: { f: folder } } } },
  });
  const rename = (name: string) =>
    store.renameSpaceFolder({ folderId: "f", derivedNames: ["main", "garden-plans"], name });

  expect((await rename("Garden path stones")).state?.treeFolders?.f?.name).toBe(
    "Garden path stones",
  );
  await store.change({ type: "patch", patch: { treeFolderEdits: { f: { name: "Stones" } } } });
  expect((await rename("Another name")).state?.treeFolders?.f?.name).toBe("Stones");
});
