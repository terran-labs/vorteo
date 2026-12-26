import { copyFile, readFile } from "node:fs/promises";
import { basename } from "node:path";
import type { Logger } from "pino";
import {
  applySidebarStatePatch,
  parseStoredSidebarSnapshot,
  emptySidebarState,
  SidebarStateSchema,
  type SidebarState,
  type SidebarStateChange,
  type SidebarStatePatch,
  type SidebarStateSnapshot,
} from "@getpaseo/protocol/sidebar-state";
import { normalizeSidebarFolders } from "@getpaseo/protocol/sidebar-folders";
import { sidebarPatchRunsTreeSetup, withoutSidebarTreeKeys } from "@getpaseo/protocol/sidebar-tree";
import { writeJsonFileAtomic } from "../atomic-file.js";
import { toLogicalProjectKey, type ProjectsFolderConfig } from "../projects-folder.js";
import type { PersistedProjectRecord, PersistedWorkspaceRecord } from "../workspace-registry.js";
import { rewriteSidebarStateProjectKeys } from "./projects-folder-keys.js";

const GROUP_PREFIXES = ["standing:", "factory:"] as const;
const PROJECT_CONTAINER_PREFIX = "project:";

export interface SidebarStateReconcileInput {
  serverId: string;
  projects: readonly PersistedProjectRecord[];
  workspaces: readonly PersistedWorkspaceRecord[];
  /**
   * Servers whose installation connection is retired, such as a Dev container this installation
   * has removed. Their saved state is pruned: unlike a paired host that is merely offline, a
   * retired server never comes back to claim it.
   */
  retiredServerIds?: readonly string[];
}

function parseLegacyPlacementTuple(key: string): [string, string] | null {
  if (!key.startsWith("[") || !key.endsWith("]")) return null;
  try {
    const parsed: unknown = JSON.parse(key);
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      typeof parsed[1] === "string"
    ) {
      return [parsed[0], parsed[1]];
    }
  } catch {
    return null;
  }
  return null;
}

function parseLocalWorkspaceId(key: string, serverId: string): string | null {
  const prefix = `${serverId}:`;
  return key.startsWith(prefix) ? key.slice(prefix.length) : null;
}

/** True for a `<serverId>:<workspaceId>` key belonging to a retired server. */
function isRetiredWorkspaceKey(key: string, retiredServerIds: ReadonlySet<string>): boolean {
  for (const retired of retiredServerIds) {
    if (parseLocalWorkspaceId(key, retired) !== null) return true;
  }
  return false;
}

/** True for a `host:<serverId>:<path>` project key belonging to a retired server. */
function isRetiredProjectKey(key: string, retiredServerIds: ReadonlySet<string>): boolean {
  for (const retired of retiredServerIds) {
    if (key.startsWith(`host:${retired}:`) || key === `system:${retired}`) return true;
  }
  return false;
}

function compactTrueFlags(flags: Record<string, boolean>): Record<string, boolean> {
  const compact: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(flags)) {
    if (value) compact[key] = true;
  }
  return compact;
}

function stripGroupPrefix(key: string): string | null {
  for (const prefix of GROUP_PREFIXES) {
    if (key.startsWith(prefix)) return key.slice(prefix.length);
  }
  return null;
}

interface RegistryHygieneIndex {
  serverId: string;
  activeProjectKeys: Set<string>;
  activeProjectKeyById: Map<string, string>;
  activeWorkspaceIds: Set<string>;
  pinnedWorkspaceIds: Set<string>;
  retiredServerIds: ReadonlySet<string>;
}

function buildRegistryHygieneIndex(input: SidebarStateReconcileInput): RegistryHygieneIndex {
  const { serverId, projects, workspaces } = input;
  // A retired server's own id must never count as retired: that would prune this host's state.
  const retiredServerIds = new Set(
    (input.retiredServerIds ?? []).filter((retired) => retired !== serverId),
  );
  const activeProjectKeys = new Set<string>();
  const activeProjectKeyById = new Map<string, string>();

  for (const project of projects) {
    if (project.archivedAt) continue;
    if (project.projectKey) {
      activeProjectKeys.add(project.projectKey);
      activeProjectKeyById.set(project.projectId, project.projectKey);
    }
    if (project.systemProject) {
      activeProjectKeys.add(`system:${serverId}`);
    }
  }

  const activeWorkspaceIds = new Set<string>();
  const pinnedWorkspaceIds = new Set<string>();
  for (const workspace of workspaces) {
    if (workspace.archivedAt) continue;
    activeWorkspaceIds.add(workspace.workspaceId);
    if (workspace.pinnedAt) pinnedWorkspaceIds.add(workspace.workspaceId);
  }

  return {
    serverId,
    activeProjectKeys,
    activeProjectKeyById,
    activeWorkspaceIds,
    pinnedWorkspaceIds,
    retiredServerIds,
  };
}

function isRemoteWorkspaceEntry(entry: string, serverId: string): boolean {
  return !entry.startsWith("folder:") && parseLocalWorkspaceId(entry, serverId) === null;
}

function projectFoldersHaveRemoteWorkspace(
  state: SidebarState,
  serverId: string,
  projectKey: string,
): boolean {
  if (!state.sidebarFolders) return false;
  const folderIds = new Set<string>();
  for (const [folderId, folder] of Object.entries(state.sidebarFolders)) {
    if (folder.scope.kind === "project" && folder.scope.projectKey === projectKey) {
      folderIds.add(folderId);
    }
  }
  if (folderIds.size === 0) return false;
  for (const folderId of folderIds) {
    const entries = state.childOrder?.[`folder:${folderId}`];
    if (entries?.some((entry) => isRemoteWorkspaceEntry(entry, serverId))) return true;
  }
  if (!state.itemFolder) return false;
  for (const [itemKey, folderId] of Object.entries(state.itemFolder)) {
    if (folderIds.has(folderId) && isRemoteWorkspaceEntry(itemKey, serverId)) return true;
  }
  return false;
}

function hasRemoteWorkspaceEntries(
  state: SidebarState,
  serverId: string,
  projectKey: string,
): boolean {
  if (
    state.workspaceOrderByProject[projectKey]?.some((entry) =>
      isRemoteWorkspaceEntry(entry, serverId),
    )
  ) {
    return true;
  }
  if (
    state.childOrder?.[`${PROJECT_CONTAINER_PREFIX}${projectKey}`]?.some((entry) =>
      isRemoteWorkspaceEntry(entry, serverId),
    )
  ) {
    return true;
  }
  return projectFoldersHaveRemoteWorkspace(state, serverId, projectKey);
}

function mergeUniqueStrings(primary: readonly string[], secondary: readonly string[]): string[] {
  const seen = new Set(primary);
  const merged = [...primary];
  for (const entry of secondary) {
    if (seen.has(entry)) continue;
    seen.add(entry);
    merged.push(entry);
  }
  return merged;
}

function mergeMappedListRecord(
  original: Record<string, string[]>,
  rewritten: Record<string, string[]>,
  mapKey: (key: string) => string,
): Record<string, string[]> {
  const merged: Record<string, string[]> = { ...rewritten };
  for (const [key, entries] of Object.entries(original)) {
    const mapped = mapKey(key);
    if (mapped === key) continue;
    const existing = merged[mapped];
    merged[mapped] = existing ? mergeUniqueStrings(existing, entries) : [...entries];
  }
  return merged;
}

interface SidebarHygienePredicates {
  isStaleLocalProjectKey: (key: string) => boolean;
  isStaleLocalWorkspaceKey: (key: string) => boolean;
  isKeptPinnedWorkspaceKey: (key: string) => boolean;
}

function createSidebarHygienePredicates(
  state: SidebarState,
  index: RegistryHygieneIndex,
): SidebarHygienePredicates {
  const localHostPrefix = `host:${index.serverId}:`;
  const localSystemKey = `system:${index.serverId}`;

  const isStaleLocalProjectKey = (key: string): boolean => {
    const tuple = parseLegacyPlacementTuple(key);
    if (tuple) {
      return (
        tuple[0] === index.serverId &&
        !index.activeProjectKeyById.has(tuple[1]) &&
        !hasRemoteWorkspaceEntries(state, index.serverId, key)
      );
    }
    if (key.startsWith(localHostPrefix)) {
      return (
        !index.activeProjectKeys.has(key) && !hasRemoteWorkspaceEntries(state, index.serverId, key)
      );
    }
    if (key === localSystemKey) {
      return !index.activeProjectKeys.has(key);
    }
    // A retired installation connection, such as a removed Dev container, is never coming back
    // to claim its keys, so its state is dropped rather than preserved as a paired host's.
    if (isRetiredProjectKey(key, index.retiredServerIds)) return true;
    // Never prune remote:* or foreign host:* project-level keys from one host's local projects.json:
    // the same repo may still be active on Dev or another paired host.
    return false;
  };

  const isStaleLocalWorkspaceKey = (key: string): boolean => {
    if (isRetiredWorkspaceKey(key, index.retiredServerIds)) return true;
    const workspaceId = parseLocalWorkspaceId(key, index.serverId);
    return workspaceId !== null && !index.activeWorkspaceIds.has(workspaceId);
  };

  const isKeptPinnedWorkspaceKey = (key: string): boolean => {
    if (isRetiredWorkspaceKey(key, index.retiredServerIds)) return false;
    const workspaceId = parseLocalWorkspaceId(key, index.serverId);
    return workspaceId === null || index.pinnedWorkspaceIds.has(workspaceId);
  };

  return { isStaleLocalProjectKey, isStaleLocalWorkspaceKey, isKeptPinnedWorkspaceKey };
}

function pruneFolderFields(
  migrated: SidebarState,
  predicates: SidebarHygienePredicates,
): Pick<SidebarState, "sidebarFolders" | "itemFolder" | "childOrder" | "collapsedFolders"> {
  const result: Pick<
    SidebarState,
    "sidebarFolders" | "itemFolder" | "childOrder" | "collapsedFolders"
  > = {};

  if (migrated.sidebarFolders) {
    const keptFolders: NonNullable<SidebarState["sidebarFolders"]> = {};
    for (const [folderId, folder] of Object.entries(migrated.sidebarFolders)) {
      const isStaleProjectFolder =
        folder.scope.kind === "project" &&
        predicates.isStaleLocalProjectKey(folder.scope.projectKey);
      if (!isStaleProjectFolder) keptFolders[folderId] = folder;
    }
    result.sidebarFolders = keptFolders;
  }

  if (migrated.itemFolder) {
    const keptItemFolder: NonNullable<SidebarState["itemFolder"]> = {};
    for (const [itemKey, folderId] of Object.entries(migrated.itemFolder)) {
      if (
        predicates.isStaleLocalProjectKey(itemKey) ||
        predicates.isStaleLocalWorkspaceKey(itemKey)
      ) {
        continue;
      }
      if (result.sidebarFolders && !(folderId in result.sidebarFolders)) continue;
      keptItemFolder[itemKey] = folderId;
    }
    result.itemFolder = keptItemFolder;
  }

  if (migrated.childOrder) {
    const keptChildOrder: NonNullable<SidebarState["childOrder"]> = {};
    for (const [containerKey, entries] of Object.entries(migrated.childOrder)) {
      if (containerKey.startsWith(PROJECT_CONTAINER_PREFIX)) {
        const projectKey = containerKey.slice(PROJECT_CONTAINER_PREFIX.length);
        if (predicates.isStaleLocalProjectKey(projectKey)) continue;
        keptChildOrder[containerKey] = entries.filter(
          (entry) => !predicates.isStaleLocalWorkspaceKey(entry),
        );
        continue;
      }
      keptChildOrder[containerKey] = entries.filter(
        (entry) =>
          !predicates.isStaleLocalProjectKey(entry) && !predicates.isStaleLocalWorkspaceKey(entry),
      );
    }
    result.childOrder = keptChildOrder;
  }

  if (migrated.collapsedFolders) {
    result.collapsedFolders = compactTrueFlags(migrated.collapsedFolders);
  }

  return result;
}

function pruneCollapsedMaps(
  migrated: SidebarState,
  predicates: SidebarHygienePredicates,
): Pick<SidebarState, "collapsedProjects" | "collapsedWorkspaceGroups"> {
  const collapsedProjects: Record<string, boolean> = {};
  for (const [projectKey, collapsed] of Object.entries(migrated.collapsedProjects)) {
    if (collapsed && !predicates.isStaleLocalProjectKey(projectKey)) {
      collapsedProjects[projectKey] = true;
    }
  }

  const collapsedWorkspaceGroups: Record<string, boolean> = {};
  for (const [groupKey, collapsed] of Object.entries(migrated.collapsedWorkspaceGroups)) {
    if (!collapsed) continue;
    const innerProjectKey = stripGroupPrefix(groupKey);
    if (!innerProjectKey || !predicates.isStaleLocalProjectKey(innerProjectKey)) {
      collapsedWorkspaceGroups[groupKey] = true;
    }
  }

  return { collapsedProjects, collapsedWorkspaceGroups };
}

function reconcileSidebarStateWithRegistries(
  state: SidebarState,
  input: SidebarStateReconcileInput,
): SidebarState {
  const index = buildRegistryHygieneIndex(input);

  // Rewrite legacy ["serverId","projectId"] placement tuples for active local projects,
  // preserving unique workspace entries when both canonical and tuple keys already exist.
  const mapLegacyTuple = (key: string): string => {
    const tuple = parseLegacyPlacementTuple(key);
    if (!tuple || tuple[0] !== index.serverId) return key;
    return index.activeProjectKeyById.get(tuple[1]) ?? key;
  };
  const rewritten = rewriteSidebarStateProjectKeys(state, mapLegacyTuple) ?? state;
  const migrated: SidebarState = {
    ...rewritten,
    workspaceOrderByProject: mergeMappedListRecord(
      state.workspaceOrderByProject,
      rewritten.workspaceOrderByProject,
      mapLegacyTuple,
    ),
    ...(state.childOrder && rewritten.childOrder
      ? {
          childOrder: mergeMappedListRecord(state.childOrder, rewritten.childOrder, (key) =>
            key.startsWith(PROJECT_CONTAINER_PREFIX)
              ? `${PROJECT_CONTAINER_PREFIX}${mapLegacyTuple(key.slice(PROJECT_CONTAINER_PREFIX.length))}`
              : key,
          ),
        }
      : {}),
  };

  const predicates = createSidebarHygienePredicates(migrated, index);
  const workspaceOrderByProject: Record<string, string[]> = {};
  for (const [projectKey, entries] of Object.entries(migrated.workspaceOrderByProject)) {
    if (predicates.isStaleLocalProjectKey(projectKey)) continue;
    workspaceOrderByProject[projectKey] = entries.filter(
      (entry) => !predicates.isStaleLocalWorkspaceKey(entry),
    );
  }

  const next: SidebarState = {
    ...migrated,
    projectOrder: migrated.projectOrder.filter((key) => !predicates.isStaleLocalProjectKey(key)),
    pinnedWorkspaceOrder: migrated.pinnedWorkspaceOrder.filter(predicates.isKeptPinnedWorkspaceKey),
    workspaceOrderByProject,
    ...pruneCollapsedMaps(migrated, predicates),
    projectFilters: migrated.projectFilters.filter(
      (key) => !predicates.isStaleLocalProjectKey(key),
    ),
    ...pruneFolderFields(migrated, predicates),
  };

  const parsed = SidebarStateSchema.parse(next);
  const hasFolderFields = Boolean(
    parsed.sidebarFolders || parsed.itemFolder || parsed.childOrder || parsed.collapsedFolders,
  );
  return hasFolderFields
    ? normalizeSidebarFolders({ previous: migrated, patch: {}, next: parsed })
    : parsed;
}

export interface SidebarStateChangedSnapshot {
  revision: number;
  state: SidebarState;
}

export interface SidebarStateStoreOptions {
  /** Saved project keys under one of its aliases move to the logical root when the store opens. */
  projectsFolder?: Pick<ProjectsFolderConfig, "root" | "aliases" | "keepPaths">;
  logger?: Pick<Logger, "info" | "warn">;
  now?: () => Date;
  onChanged?: (snapshot: SidebarStateChangedSnapshot) => void;
}

/** True when no daemon's set-up has run yet and this patch would run one. */
function isFirstTreeSetup(state: SidebarState, patch: SidebarStatePatch): boolean {
  return Object.keys(state.treeSetup ?? {}).length === 0 && sidebarPatchRunsTreeSetup(state, patch);
}

/** One daemon-owned writer serializes edits from every authenticated client. */
export class SidebarStateStore {
  private pending: Promise<unknown> = Promise.resolve();
  constructor(
    private readonly file: string,
    private readonly options: SidebarStateStoreOptions = {},
  ) {
    // Queued first, so every read and change sees the rewritten keys.
    if (options.projectsFolder?.aliases.length) {
      this.pending = this.moveProjectKeysIntoProjectsFolder().catch((error: unknown) => {
        options.logger?.warn(
          { err: error },
          "Could not move sidebar project keys into the Projects folder",
        );
      });
    }
  }

  async read(): Promise<SidebarStateSnapshot> {
    await this.pending;
    return this.load();
  }

  private async load(): Promise<SidebarStateSnapshot> {
    try {
      return parseStoredSidebarSnapshot(JSON.parse(await readFile(this.file, "utf8")));
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT")
        return { revision: 0, state: null };
      throw error;
    }
  }

  /**
   * Rewrites saved project keys under a Projects folder alias to the logical root, after
   * copying the file to `*.before-projects-folder-<time>`. Idempotent: once no key uses an
   * alias it changes nothing.
   */
  private async moveProjectKeysIntoProjectsFolder(): Promise<void> {
    const folder = this.options.projectsFolder;
    if (!folder) return;
    const previous = await this.load();
    if (!previous.state) return;
    const rewritten = rewriteSidebarStateProjectKeys(previous.state, (key) =>
      toLogicalProjectKey(folder, key),
    );
    if (!rewritten) return;
    const state = SidebarStateSchema.parse(rewritten);
    const stamp = (this.options.now?.() ?? new Date()).toISOString().replace(/[:.]/gu, "-");
    const backup = `${this.file}.before-projects-folder-${stamp}`;
    await copyFile(this.file, backup);
    const next = { revision: previous.revision + 1, state };
    await writeJsonFileAtomic(this.file, next);
    this.notifyChanged(next);
    this.options.logger?.info(
      { backup, root: folder.root },
      "Moved sidebar project keys into the Projects folder",
    );
  }

  private notifyChanged(snapshot: SidebarStateChangedSnapshot): void {
    try {
      this.options.onChanged?.(snapshot);
    } catch (error: unknown) {
      this.options.logger?.warn({ err: error }, "Sidebar state change listener failed");
    }
  }

  private async commitRenameProjectKey(from: string, to: string): Promise<SidebarStateSnapshot> {
    const previous = await this.load();
    if (!previous.state) return previous;
    const rewritten = rewriteSidebarStateProjectKeys(previous.state, (key) =>
      key === from ? to : key,
    );
    if (!rewritten) return previous;
    const next = { revision: previous.revision + 1, state: SidebarStateSchema.parse(rewritten) };
    await writeJsonFileAtomic(this.file, next);
    this.notifyChanged(next);
    return next;
  }

  /**
   * Moves saved state from one project view key to another, after installation project
   * synchronization gave the project a new shared key. The new key's own state wins.
   */
  renameProjectKey(from: string, to: string): Promise<SidebarStateSnapshot> {
    const operation = this.pending.then(() => this.commitRenameProjectKey(from, to));
    this.pending = operation.catch(() => undefined);
    return operation;
  }

  /**
   * Copies the saved file as `*.before-projects-<time>`, for the owner to go back to after moving
   * projects into folders. Waits for edits already under way. Null when nothing is saved yet.
   */
  backUpBeforeProjects(): Promise<string | null> {
    const operation = this.pending.then(async () => {
      if ((await this.load()).state === null) return null;
      return basename(await this.copyBefore("projects"));
    });
    this.pending = operation.catch(() => undefined);
    return operation;
  }

  /** Renames a workspace's folder while it still has one of the names the set-up derives. */
  renameSpaceFolder(input: {
    folderId: string;
    derivedNames: readonly string[];
    name: string;
  }): Promise<SidebarStateSnapshot> {
    const { folderId, derivedNames, name } = input;
    const operation = this.pending.then(async () => {
      const previous = await this.load();
      const folder = previous.state?.treeFolders?.[folderId];
      if (!folder || !derivedNames.some((derived) => derived.trim() === folder.name))
        return previous;
      return this.commitChange({
        type: "patch",
        patch: { treeFolderEdits: { [folderId]: { name } } },
      });
    });
    this.pending = operation.catch(() => undefined);
    return operation;
  }

  private async commitChange(change: SidebarStateChange): Promise<SidebarStateSnapshot> {
    const previous = await this.load();
    if (change.type === "initialize" && previous.state !== null) return previous;
    // An initialize carries a device's whole sidebar to a Host that has none. The folder tree is
    // made only by a set-up and structural patches, so it is not taken from a device.
    const patch =
      change.type === "initialize" ? withoutSidebarTreeKeys(change.state) : change.patch;
    const state = applySidebarStatePatch(previous.state ?? emptySidebarState(), patch);
    if (JSON.stringify(state) === JSON.stringify(previous.state)) return previous;
    if (previous.state !== null && isFirstTreeSetup(previous.state, patch))
      await this.copyBefore("folders");
    const next = { revision: previous.revision + 1, state };
    await writeJsonFileAtomic(this.file, next);
    this.notifyChanged(next);
    return next;
  }

  /**
   * Migrates legacy placement-tuple project keys, prunes deleted projects and archived or
   * unpinned local workspaces, and strips explicit false entries from collapsed flag maps.
   * Writes a timestamped backup and increments revision only when state changes.
   */
  reconcileWithRegistries(input: SidebarStateReconcileInput): Promise<SidebarStateSnapshot> {
    const operation = this.pending.then(() => this.commitReconcileWithRegistries(input));
    this.pending = operation.catch(() => undefined);
    return operation;
  }

  private async commitReconcileWithRegistries(
    input: SidebarStateReconcileInput,
  ): Promise<SidebarStateSnapshot> {
    const previous = await this.load();
    if (!previous.state) return previous;
    const cleaned = reconcileSidebarStateWithRegistries(previous.state, input);
    if (JSON.stringify(cleaned) === JSON.stringify(previous.state)) return previous;
    const stamp = (this.options.now?.() ?? new Date()).toISOString().replace(/[:.]/gu, "-");
    const backup = `${this.file}.before-hygiene-${stamp}`;
    await copyFile(this.file, backup);
    const next = { revision: previous.revision + 1, state: cleaned };
    await writeJsonFileAtomic(this.file, next);
    this.notifyChanged(next);
    this.options.logger?.info(
      { backup, revision: next.revision },
      "Reconciled sidebar state against active project and workspace registries",
    );
    return next;
  }

  /**
   * The folder sidebar's first set-up adds its tree to a file that has only ever held the
   * earlier sidebar. The copy, `*.before-folders-<time>`, is that file as it stood; moving
   * projects into folders leaves `*.before-projects-<time>`.
   */
  private async copyBefore(change: "folders" | "projects"): Promise<string> {
    const stamp = (this.options.now?.() ?? new Date()).toISOString().replace(/[:.]/gu, "-");
    const backup = `${this.file}.before-${change}-${stamp}`;
    await copyFile(this.file, backup);
    this.options.logger?.info({ backup, change }, "Copied sidebar state before a one-time change");
    return backup;
  }

  change(change: SidebarStateChange): Promise<SidebarStateSnapshot> {
    const operation = this.pending.then(() => this.commitChange(change));
    this.pending = operation.catch(() => undefined);
    return operation;
  }
}
