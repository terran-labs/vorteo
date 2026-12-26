import { DEMO_SERVER_ID, type createDemoScenario } from "@/demo/scenario";
import type { SetupProject, SetupSpace } from "@/folders-view/model/setup";
import { normalizeProjectDescriptor, normalizeWorkspaceDescriptor } from "@/stores/session-store";
import { setupInputForDaemon, type RawDaemon } from "./setup-input";

type DemoScenario = ReturnType<typeof createDemoScenario>;

interface DemoFolderSetupInput {
  projects: SetupProject[];
  spaces: SetupSpace[];
}

/**
 * The Demo's made-up Projects and Spaces as the folder set-up reads a real daemon's, through the
 * same projection and with the Projects folder the Demo advertises, so the Demo's folders are
 * keyed and named as its existing sidebar shows them.
 */
export function demoFolderSetupInput(
  scenario: Pick<DemoScenario, "projects" | "workspaces"> & { projectsRoot: string | null },
): DemoFolderSetupInput {
  const daemon: RawDaemon = {
    serverId: DEMO_SERVER_ID,
    projectsRoot: scenario.projectsRoot,
    projects: scenario.projects.map(normalizeProjectDescriptor),
    workspaces: scenario.workspaces.map(normalizeWorkspaceDescriptor),
  };
  // Null means a Space's owner is offline, which the Demo's single made-up daemon never is.
  const input = setupInputForDaemon({ serverId: DEMO_SERVER_ID, daemons: [daemon] });
  return input ?? { projects: [], spaces: [] };
}

/**
 * What the Demo's folder list draws, matched to today's Demo list by Space: only Spaces today's
 * list shows (it follows the sidebar's project filters) that hold a thread, so the Demo draws no
 * empty folders for its quiet Projects, and the Projects in today's order. `spaceRank` gives each
 * Space today's list shows the place of its Project there.
 */
export function demoFolderView(
  input: DemoFolderSetupInput,
  shown: { spaceRank: ReadonlyMap<string, number>; spacesWithThreads: ReadonlySet<string> },
): DemoFolderSetupInput {
  const spaces = input.spaces.filter(
    (space) => shown.spaceRank.has(space.id) && shown.spacesWithThreads.has(space.id),
  );
  const rank = new Map<string, number>();
  for (const space of spaces) {
    const place = shown.spaceRank.get(space.id) ?? Number.MAX_SAFE_INTEGER;
    rank.set(space.projectKey, Math.min(rank.get(space.projectKey) ?? place, place));
  }
  const projects = input.projects
    .filter(({ key }) => rank.has(key))
    .map((project, index) => ({ project, index, place: rank.get(project.key) ?? 0 }))
    .sort((left, right) => left.place - right.place || left.index - right.index)
    .map(({ project }) => project);
  return { projects, spaces };
}
