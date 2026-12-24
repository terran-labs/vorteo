import { useMemo, useSyncExternalStore } from "react";
import { StyleSheet, UnistylesRuntime } from "react-native-unistyles";
import { useShallow } from "zustand/shallow";
import type { ProjectColor } from "@getpaseo/protocol/messages";
import { createProjectIconTarget, type ProjectIconTarget } from "@/projects/icon-target";
import {
  advertisedProjectsRoot,
  isInsideProjectsRoot,
  type ProjectsRootAdvertisement,
} from "@/projects/projects-root";
import { createProjectViewKey } from "@/projects/workspace-structure";
import {
  useSessionStore,
  type ProjectDescriptor,
  type WorkspaceDescriptor,
} from "@/stores/session-store";
import { projectIconPlaceholderLabelFromDisplayName } from "@/utils/project-display-name";

/**
 * Canonical 20-colour project identity ring:
 * - Ring #1-#10: primary vivid hues (non-status hues first, status-adjacent orange/red last).
 * - Ring #11-#20: deep jewel/earthy shades (crisp white letters) and airy pastels (dark letters +
 *   light hairline) packed in 3D perceptual space so ALL 190 pairs clear CIEDE2000 >= 14.5 in both
 *   dark and light themes while every letter-on-fill clears WCAG AA >= 4.57:1.
 */
export const PROJECT_COLOR_NAMES = [
  "blue",
  "yellow",
  "cyan",
  "green",
  "magenta",
  "violet",
  "pink",
  "lime",
  "orange",
  "red",
  "brown",
  "mint",
  "wine",
  "navy",
  "sand",
  "forest",
  "lavender",
  "olive",
  "plum",
  "ice",
] as const;

export type ProjectColorName = (typeof PROJECT_COLOR_NAMES)[number];
export type ProjectBadgePaintName = ProjectColorName | "neutral";

export interface ProjectColorSwatch {
  readonly label: string;
  readonly darkFill: string;
  readonly darkLetter: string;
  readonly lightFill: string;
  readonly lightLetter: string;
  /** True when the light fill sits close to pure white and benefits from a 1px hairline border. */
  readonly lightHairline: boolean;
}

export const PROJECT_LIGHT_HAIRLINE_COLOR = "rgba(0, 0, 0, 0.14)";

export const PROJECT_COLOR_RING: Record<ProjectBadgePaintName, ProjectColorSwatch> = {
  blue: {
    label: "Blue",
    darkFill: "#2e84ef",
    darkLetter: "#11161d",
    lightFill: "#1861b8",
    lightLetter: "#ffffff",
    lightHairline: false,
  },
  yellow: {
    label: "Yellow",
    darkFill: "#f1d43e",
    darkLetter: "#1a1708",
    lightFill: "#d7be37",
    lightLetter: "#1a1708",
    lightHairline: true,
  },
  cyan: {
    label: "Cyan",
    darkFill: "#50d4f1",
    darkLetter: "#0b1a1f",
    lightFill: "#32b0c9",
    lightLetter: "#0b1a1f",
    lightHairline: true,
  },
  green: {
    label: "Green",
    darkFill: "#2ea890",
    darkLetter: "#0b1a17",
    lightFill: "#21806d",
    lightLetter: "#ffffff",
    lightHairline: false,
  },
  magenta: {
    label: "Magenta",
    darkFill: "#d14bca",
    darkLetter: "#1a0c19",
    lightFill: "#a721a1",
    lightLetter: "#ffffff",
    lightHairline: false,
  },
  violet: {
    label: "Violet",
    darkFill: "#8e88f5",
    darkLetter: "#111022",
    lightFill: "#7164df",
    lightLetter: "#ffffff",
    lightHairline: false,
  },
  pink: {
    label: "Pink",
    darkFill: "#fab8cb",
    darkLetter: "#240f16",
    lightFill: "#ee96b1",
    lightLetter: "#240f16",
    lightHairline: true,
  },
  lime: {
    label: "Lime",
    darkFill: "#94d53c",
    darkLetter: "#141f08",
    lightFill: "#7ab22d",
    lightLetter: "#141f08",
    lightHairline: true,
  },
  orange: {
    label: "Orange",
    darkFill: "#f89458",
    darkLetter: "#241208",
    lightFill: "#dc7027",
    lightLetter: "#1f0f06",
    lightHairline: false,
  },
  red: {
    label: "Red",
    darkFill: "#e94e5a",
    darkLetter: "#1f090b",
    lightFill: "#c1253b",
    lightLetter: "#ffffff",
    lightHairline: false,
  },
  brown: {
    label: "Brown",
    darkFill: "#965a34",
    darkLetter: "#ffffff",
    lightFill: "#7a4424",
    lightLetter: "#ffffff",
    lightHairline: false,
  },
  mint: {
    label: "Mint",
    darkFill: "#96f2c7",
    darkLetter: "#0c1f16",
    lightFill: "#7ee3b4",
    lightLetter: "#0c1f16",
    lightHairline: true,
  },
  wine: {
    label: "Wine",
    darkFill: "#961f47",
    darkLetter: "#ffffff",
    lightFill: "#7d1439",
    lightLetter: "#ffffff",
    lightHairline: false,
  },
  navy: {
    label: "Navy",
    darkFill: "#2d4fb8",
    darkLetter: "#ffffff",
    lightFill: "#1b337d",
    lightLetter: "#ffffff",
    lightHairline: false,
  },
  sand: {
    label: "Sand",
    darkFill: "#e6d4ba",
    darkLetter: "#1c1711",
    lightFill: "#d4bc98",
    lightLetter: "#1c1711",
    lightHairline: true,
  },
  forest: {
    label: "Forest",
    darkFill: "#1f7543",
    darkLetter: "#ffffff",
    lightFill: "#165c34",
    lightLetter: "#ffffff",
    lightHairline: false,
  },
  lavender: {
    label: "Lavender",
    darkFill: "#d9c6ff",
    darkLetter: "#1a1326",
    lightFill: "#c5a9fc",
    lightLetter: "#1a1326",
    lightHairline: true,
  },
  olive: {
    label: "Olive",
    darkFill: "#757322",
    darkLetter: "#ffffff",
    lightFill: "#5c5914",
    lightLetter: "#ffffff",
    lightHairline: false,
  },
  plum: {
    label: "Plum",
    darkFill: "#762e96",
    darkLetter: "#ffffff",
    lightFill: "#571b75",
    lightLetter: "#ffffff",
    lightHairline: false,
  },
  ice: {
    label: "Ice",
    darkFill: "#cceaff",
    darkLetter: "#0e1b26",
    lightFill: "#a3d4fa",
    lightLetter: "#0e1b26",
    lightHairline: true,
  },
  neutral: {
    label: "None (grey)",
    darkFill: "#525756",
    darkLetter: "#fafafa",
    lightFill: "#71717a",
    lightLetter: "#ffffff",
    lightHairline: false,
  },
};

export function isKnownProjectBadgePaintName(
  value: string | null | undefined,
): value is ProjectBadgePaintName {
  if (!value) return false;
  return Object.prototype.hasOwnProperty.call(PROJECT_COLOR_RING, value);
}

export interface ProjectBadgeAppearance {
  readonly fill: string;
  readonly letter: string;
  readonly borderColor: string | null;
}

export function resolveProjectBadgeAppearance(
  name: ProjectBadgePaintName,
  colorScheme: "light" | "dark",
): ProjectBadgeAppearance {
  const swatch = PROJECT_COLOR_RING[name];
  if (colorScheme === "light") {
    return {
      fill: swatch.lightFill,
      letter: swatch.lightLetter,
      borderColor: swatch.lightHairline ? PROJECT_LIGHT_HAIRLINE_COLOR : null,
    };
  }
  return {
    fill: swatch.darkFill,
    letter: swatch.darkLetter,
    borderColor: null,
  };
}

/** Number of primary vivid hues (Ring #1-#10) used before expanding into Tier-2 shades (#11-#20). */
export const PRIMARY_PROJECT_COLOR_COUNT = 10;

function hashProjectKey(key: string): number {
  let hash = 2166136261;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= key.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * Deterministic, key-only fallback colour when a project has no persisted colour on the daemon.
 * Hashes strictly into the 10 vivid primary hues (Ring #1-#10) so fallbacks never shift as other
 * projects or hosts hydrate and never dip into Tier-2 shades (#11-#20).
 */
export function deriveProjectColorName(projectKey: string): ProjectColorName {
  return PROJECT_COLOR_NAMES[hashProjectKey(projectKey) % PRIMARY_PROJECT_COLOR_COUNT]!;
}

/**
 * Pure static batch helper assigning distinct ring colours across a fixed list of project keys.
 * Do not call during live streaming hydration, where growing key sets would shift indices.
 */
export function assignProjectColorsInRingOrder(
  projectKeys: readonly string[],
): Map<string, ProjectColorName> {
  const sorted = [...new Set(projectKeys.filter((key) => key.trim().length > 0))].sort((a, b) =>
    a.localeCompare(b),
  );
  const map = new Map<string, ProjectColorName>();
  for (let index = 0; index < sorted.length; index += 1) {
    map.set(sorted[index]!, PROJECT_COLOR_NAMES[index % PROJECT_COLOR_NAMES.length]!);
  }
  return map;
}

export interface ProjectBadgeDescriptor {
  readonly projectViewKey: string;
  readonly projectName: string;
  readonly initial: string;
  readonly iconTarget: ProjectIconTarget | null;
}

type WorkspaceProjectBadgeInput = Pick<
  WorkspaceDescriptor,
  "projectDisplayName" | "projectCustomName"
> &
  Partial<
    Pick<
      WorkspaceDescriptor,
      | "projectId"
      | "projectRootPath"
      | "projectCustomIconRevision"
      | "project"
      | "projectMembership"
    >
  >;

export function resolveWorkspaceProjectViewKey(
  serverId: string,
  workspace: WorkspaceProjectBadgeInput,
): string | null {
  const membershipKey = workspace.projectMembership?.key?.trim();
  if (membershipKey) return membershipKey;
  const equivalenceKey = workspace.project?.projectKey?.trim();
  if (equivalenceKey) {
    return createProjectViewKey({ kind: "equivalence", projectKey: equivalenceKey });
  }
  const projectId = workspace.projectId?.trim();
  if (projectId) {
    return createProjectViewKey({ kind: "placement", serverId, projectId });
  }
  const fallbackName = (
    workspace.projectCustomName?.trim() || workspace.projectDisplayName?.trim()
  )?.trim();
  return fallbackName || null;
}

export function resolveWorkspaceProjectBadge(
  serverId: string,
  workspace: WorkspaceProjectBadgeInput,
): ProjectBadgeDescriptor | null {
  const projectViewKey = resolveWorkspaceProjectViewKey(serverId, workspace);
  if (!projectViewKey) return null;
  const projectName =
    workspace.projectCustomName?.trim() ||
    workspace.projectMembership?.name?.trim() ||
    workspace.projectDisplayName?.trim() ||
    workspace.projectId?.trim() ||
    projectViewKey;
  const placeholder = projectIconPlaceholderLabelFromDisplayName(projectName) || projectName;
  const initial = placeholder.slice(0, 1).toUpperCase() || "?";
  const projectId = workspace.projectId?.trim();
  const iconWorkingDir = workspace.projectRootPath?.trim();
  const iconTarget =
    projectId && iconWorkingDir
      ? createProjectIconTarget({
          projectViewKey,
          placement: {
            serverId,
            projectId,
            iconWorkingDir,
            customIconRevision: workspace.projectCustomIconRevision,
          },
        })
      : null;
  return {
    projectViewKey,
    projectName,
    initial,
    iconTarget,
  };
}

function subscribeThemeChange(listener: () => void) {
  return StyleSheet.addChangeListener(listener);
}

/** Reads the active theme's real `"light" | "dark"` scheme safely under web `CSSVars: true`. */
export function readThemeColorScheme(): "light" | "dark" {
  if (!UnistylesRuntime.themeName) return "dark";
  return UnistylesRuntime.getTheme().colorScheme === "light" ? "light" : "dark";
}

export function useThemeColorScheme(): "light" | "dark" {
  return useSyncExternalStore(subscribeThemeChange, readThemeColorScheme, () => "dark");
}

/** True only when the active theme opts into colourful project icons (e.g. Strata). */
export function readThemeUsesColorProjectIcons(): boolean {
  if (!UnistylesRuntime.themeName) return false;
  return UnistylesRuntime.getTheme().colors.artworkFilter === "none";
}

export function useThemeUsesColorProjectIcons(): boolean {
  return useSyncExternalStore(subscribeThemeChange, readThemeUsesColorProjectIcons, () => false);
}

export interface ProjectColorResolution {
  readonly colorName: ProjectBadgePaintName;
  /** True when the daemon recorded an explicit owner choice for this project. */
  readonly chosen: boolean;
}

/** Pure selector choosing persisted project colour (owner-chosen wins over automatic). */
export function mergePersistedProjectColor(
  current: ProjectColor | null | undefined,
  candidate: ProjectColor | null | undefined,
): ProjectColor | null {
  if (!candidate?.name || !isKnownProjectBadgePaintName(candidate.name)) {
    return current ?? null;
  }
  if (!current?.name) return candidate;
  if (candidate.chosen && !current.chosen) return candidate;
  return current;
}

type SessionState = ReturnType<typeof useSessionStore.getState>;

export interface ProjectColorSessionInput {
  readonly serverId: string;
  readonly serverInfo?: ProjectsRootAdvertisement | null;
  readonly projects: ReadonlyMap<string, ProjectDescriptor>;
  readonly workspaces: ReadonlyMap<string, WorkspaceDescriptor>;
}

/**
 * Mirrors `mergeSharedFolderProjectKeys` in `workspace-structure.ts` so remote-less projects
 * inside the shared Projects folder resolve their persisted colour under the merged view key.
 */
function buildSharedFolderKeyAliases(
  sessions: readonly ProjectColorSessionInput[],
): Map<string, string> {
  const keyCountsByServer = new Map<string, Map<string, number>>();
  for (const session of sessions) {
    const counts = new Map<string, number>();
    for (const project of session.projects.values()) {
      const key = project.projectKey?.trim();
      if (!key) continue;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    keyCountsByServer.set(session.serverId, counts);
  }

  const groups = new Map<string, Map<string, string>>();
  for (const session of sessions) {
    const projectsRoot = advertisedProjectsRoot(session.serverInfo);
    if (!projectsRoot) continue;
    for (const project of session.projects.values()) {
      const key = project.projectKey?.trim();
      if (!key || key.startsWith("remote:")) continue;
      if (keyCountsByServer.get(session.serverId)?.get(key) !== 1) continue;
      const rootPath = project.projectRootPath.replace(/\/+$/u, "");
      if (!isInsideProjectsRoot(rootPath, projectsRoot)) continue;
      const groupKey = JSON.stringify([projectsRoot, rootPath]);
      let group = groups.get(groupKey);
      if (!group) {
        group = new Map();
        groups.set(groupKey, group);
      }
      group.set(session.serverId, key);
    }
  }

  const sharedKeys = new Map<string, string>();
  for (const group of groups.values()) {
    if (group.size < 2) continue;
    const keys = [...new Set(group.values())].sort((left, right) => left.localeCompare(right));
    for (const key of keys) sharedKeys.set(key, keys[0]!);
  }
  return sharedKeys;
}

type ProjectColorAliasRecorder = (
  viewKey: string | null | undefined,
  color: ProjectColor | null | undefined,
  fromProjectDescriptor: boolean,
) => void;

function collectCanonicalColorsBySharedKey(
  sessions: readonly ProjectColorSessionInput[],
  sharedFolderKeys: ReadonlyMap<string, string>,
): Map<string, ProjectColor> {
  const canonicalBySharedKey = new Map<string, ProjectColor>();
  for (const session of sessions) {
    const projects = [...session.projects.values()].sort((left, right) =>
      left.projectId.localeCompare(right.projectId),
    );
    for (const project of projects) {
      if (!project.projectColor?.name) continue;
      const ownKey = project.projectKey?.trim() ?? null;
      if (!ownKey) continue;
      const sharedKey = sharedFolderKeys.get(ownKey) ?? ownKey;
      const merged = mergePersistedProjectColor(
        canonicalBySharedKey.get(sharedKey),
        project.projectColor,
      );
      if (merged?.name) canonicalBySharedKey.set(sharedKey, merged);
    }
  }
  return canonicalBySharedKey;
}

function recordProjectColorAliases(
  session: ProjectColorSessionInput,
  sharedFolderKeys: ReadonlyMap<string, string>,
  canonicalBySharedKey: ReadonlyMap<string, ProjectColor>,
  recordEntry: ProjectColorAliasRecorder,
): void {
  const projects = [...session.projects.values()].sort((left, right) =>
    left.projectId.localeCompare(right.projectId),
  );
  for (const project of projects) {
    const ownKey = project.projectKey?.trim() ?? null;
    const sharedKey = ownKey ? (sharedFolderKeys.get(ownKey) ?? ownKey) : null;
    const canonicalColor =
      (sharedKey ? canonicalBySharedKey.get(sharedKey) : undefined) ?? project.projectColor;
    if (!canonicalColor?.name) continue;
    if (ownKey && sharedKey) {
      recordEntry(
        createProjectViewKey({ kind: "equivalence", projectKey: sharedKey }),
        canonicalColor,
        true,
      );
      recordEntry(
        createProjectViewKey({ kind: "equivalence", projectKey: ownKey }),
        canonicalColor,
        true,
      );
    }
    recordEntry(
      createProjectViewKey({
        kind: "placement",
        serverId: session.serverId,
        projectId: project.projectId,
      }),
      canonicalColor,
      true,
    );
    recordEntry(project.projectId, canonicalColor, true);
  }
}

function recordWorkspaceColorAliases(
  session: ProjectColorSessionInput,
  sharedFolderKeys: ReadonlyMap<string, string>,
  recordEntry: ProjectColorAliasRecorder,
): void {
  const workspaces = [...session.workspaces.values()].sort((left, right) =>
    left.id.localeCompare(right.id),
  );
  for (const workspace of workspaces) {
    const owningProject = session.projects.get(workspace.projectId);
    const effectiveColor = mergePersistedProjectColor(
      owningProject?.projectColor,
      workspace.projectColor,
    );
    if (!effectiveColor?.name) continue;

    const ownEquivalence =
      workspace.project?.projectKey?.trim() || owningProject?.projectKey?.trim() || null;
    if (ownEquivalence) {
      const sharedKey = sharedFolderKeys.get(ownEquivalence) ?? ownEquivalence;
      recordEntry(
        createProjectViewKey({ kind: "equivalence", projectKey: sharedKey }),
        effectiveColor,
        false,
      );
      recordEntry(
        createProjectViewKey({ kind: "equivalence", projectKey: ownEquivalence }),
        effectiveColor,
        false,
      );
    }

    const membershipKey = workspace.projectMembership?.key?.trim();
    if (membershipKey) {
      recordEntry(sharedFolderKeys.get(membershipKey) ?? membershipKey, effectiveColor, false);
      recordEntry(membershipKey, effectiveColor, false);
    }

    if (workspace.projectId?.trim()) {
      recordEntry(
        createProjectViewKey({
          kind: "placement",
          serverId: session.serverId,
          projectId: workspace.projectId,
        }),
        effectiveColor,
        false,
      );
      recordEntry(workspace.projectId, effectiveColor, false);
    }

    recordEntry(resolveWorkspaceProjectViewKey(session.serverId, workspace), effectiveColor, false);
  }
}

/**
 * Builds a deterministic, connect-order-independent snapshot of persisted project colours keyed
 * by every valid view key alias (shared-folder equivalence, raw equivalence, placement, membership,
 * and raw `projectId`).
 */
export function buildProjectColorSnapshotFromSessions(
  rawSessions: readonly ProjectColorSessionInput[],
): string[] {
  const sessions = [...rawSessions].sort((left, right) =>
    left.serverId.localeCompare(right.serverId),
  );
  const sharedFolderKeys = buildSharedFolderKeyAliases(sessions);
  const canonicalBySharedKey = collectCanonicalColorsBySharedKey(sessions, sharedFolderKeys);
  const byKey = new Map<string, ProjectColor | null>();
  const projectOwnedKeys = new Set<string>();

  const recordEntry: ProjectColorAliasRecorder = (viewKey, color, fromProjectDescriptor) => {
    const trimmed = viewKey?.trim();
    if (!trimmed) return;
    if (!fromProjectDescriptor && projectOwnedKeys.has(trimmed) && byKey.get(trimmed)?.name) {
      return;
    }
    const merged = mergePersistedProjectColor(byKey.get(trimmed), color);
    if (merged?.name) {
      byKey.set(trimmed, merged);
      if (fromProjectDescriptor) projectOwnedKeys.add(trimmed);
    }
  };

  for (const session of sessions) {
    recordProjectColorAliases(session, sharedFolderKeys, canonicalBySharedKey, recordEntry);
  }
  for (const session of sessions) {
    recordWorkspaceColorAliases(session, sharedFolderKeys, recordEntry);
  }

  return [...byKey.entries()]
    .filter(([, color]) => Boolean(color?.name && isKnownProjectBadgePaintName(color.name)))
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, color]) => `${key}\u0000${color?.name ?? ""}\u0000${color?.chosen ? "1" : "0"}`);
}

/** Compact shallow-comparable snapshot: `"viewKey\0colorName\0chosen"` per persisted project. */
function selectProjectColorSnapshot(state: SessionState): string[] {
  const sessions: ProjectColorSessionInput[] = [];
  const inputs: unknown[] = [];
  for (const [serverId, session] of Object.entries(state.sessions)) {
    if (!session) continue;
    sessions.push({
      serverId,
      serverInfo: session.serverInfo,
      projects: session.projects,
      workspaces: session.workspaces,
    });
    inputs.push(serverId, session.serverInfo, session.projects, session.workspaces);
  }
  // Every project icon runs this selector on every store write, including each streamed update.
  // The snapshot depends only on these records, so all icons share one result until one changes.
  const cached = lastProjectColorSnapshot;
  if (
    cached &&
    cached.inputs.length === inputs.length &&
    cached.inputs.every((input, index) => input === inputs[index])
  ) {
    return cached.snapshot;
  }
  const snapshot = buildProjectColorSnapshotFromSessions(sessions);
  lastProjectColorSnapshot = { inputs, snapshot };
  return snapshot;
}

let lastProjectColorSnapshot: { inputs: readonly unknown[]; snapshot: string[] } | null = null;

export function parseProjectColorSnapshot(
  entries: readonly string[],
): Map<string, ProjectColorResolution> {
  const persistedByKey = new Map<string, ProjectColorResolution>();
  for (const entry of entries) {
    const [key, rawName, rawChosen] = entry.split("\u0000");
    if (!key) continue;
    if (isKnownProjectBadgePaintName(rawName)) {
      persistedByKey.set(key, { colorName: rawName, chosen: rawChosen === "1" });
    }
  }
  return persistedByKey;
}

/**
 * Resolves a project's badge colour from daemon-persisted `projectColor` first, falling back to a
 * stable key-only hash within the 10 vivid primary hues so colours never shift as hosts hydrate.
 */
export function useProjectColorResolution(projectViewKey: string): ProjectColorResolution {
  const snapshot = useSessionStore(useShallow(selectProjectColorSnapshot));
  const persistedByKey = useMemo(() => parseProjectColorSnapshot(snapshot), [snapshot]);
  const persisted = persistedByKey.get(projectViewKey);
  if (persisted) return persisted;
  return {
    colorName: deriveProjectColorName(projectViewKey),
    chosen: false,
  };
}

export function useProjectColorName(projectViewKey: string): ProjectBadgePaintName {
  return useProjectColorResolution(projectViewKey).colorName;
}
