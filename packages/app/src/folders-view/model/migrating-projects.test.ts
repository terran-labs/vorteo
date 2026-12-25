import { expect, test } from "vitest";
import type { ProjectDescriptor } from "@/stores/session-store";
import { gatherMigratingProjects, type ArchivedProject } from "./migrating-projects";

function live(projectId: string, projectKey: string | null, root: string): ProjectDescriptor {
  return {
    projectId,
    projectKey,
    projectDisplayName: projectId,
    projectCustomName: null,
    projectRootPath: root,
    projectKind: "git",
  };
}

function archived(projectId: string, projectKey: string | null): ArchivedProject {
  const base = { projectId, projectKey, name: projectId, rootPath: `/old/${projectId}` };
  return { ...base, archivedAt: "2026-12-24T00:00:00.000Z", internal: false };
}

test("an archived project shares its live copy's key, and never one that two live projects share", () => {
  const projects = gatherMigratingProjects([
    {
      serverId: "a",
      projectsRoot: "/shared",
      projects: [
        live("system", "system:a", "/system"),
        live("one", "local:a", "/shared/app"),
        live("first", "remote:twice", "/first"),
        live("second", "remote:twice", "/second"),
      ],
      workspaces: [],
      archived: [archived("third", "remote:twice"), archived("keyless", null)],
    },
    {
      serverId: "b",
      projectsRoot: "/shared",
      projects: [live("one-b", "local:b", "/shared/app")],
      workspaces: [],
      archived: [],
    },
    {
      serverId: "c",
      projectsRoot: null,
      projects: [],
      workspaces: [],
      archived: [archived("one-c", "local:b"), archived("alone", "remote:alone")],
    },
  ]);
  expect(projects.map(({ name, key, internal }) => [name, key, internal])).toEqual([
    ["system", "system:a", true],
    ["one", "local:a", false],
    ["first", '["a","first"]', false],
    ["second", '["a","second"]', false],
    ["one", "local:a", false],
    ["third", '["a","third"]', false],
    ["keyless", '["a","keyless"]', false],
    ["one-c", "local:a", false],
    ["alone", "remote:alone", false],
  ]);
});
