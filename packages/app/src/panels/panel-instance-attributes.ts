import { useCallback, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { usePaneContext } from "@/panels/pane-context";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";

export interface PanelInstanceIdentity {
  serverId: string;
  workspaceId: string;
  tabId: string;
}

export interface PanelInstanceAttributes {
  modified: boolean;
  suspendPendingSave?: () => () => void;
}

const DEFAULT_ATTRIBUTES: PanelInstanceAttributes = { modified: false };
interface ModifiedPanel {
  workspaceKey: string;
  /** Unsaved work by the mount that reported it: the Files tab can hold several files. */
  sources: ReadonlyMap<object, PanelInstanceAttributes>;
  attributes: PanelInstanceAttributes;
}

const PANEL_SOURCE = {};

const attributesByPanel = new Map<string, ModifiedPanel>();
let modifiedWorkspaceKeys: ReadonlySet<string> = new Set();
const listenersByPanel = new Map<string, Set<() => void>>();
const allListeners = new Set<() => void>();
let attributesRevision = 0;

function buildWorkspacePanelKey(workspaceKey: string, tabId: string): string {
  return `${workspaceKey}:${tabId}`;
}

export function buildPanelInstanceKey(identity: PanelInstanceIdentity): string {
  return buildWorkspacePanelKey(buildWorkspaceTabPersistenceKey(identity) ?? "", identity.tabId);
}

/** Looks a panel up by the workspace key the layout store uses. */
export function getWorkspacePanelAttributes(
  workspaceKey: string,
  tabId: string,
): PanelInstanceAttributes {
  return (
    attributesByPanel.get(buildWorkspacePanelKey(workspaceKey, tabId))?.attributes ??
    DEFAULT_ATTRIBUTES
  );
}

export function getPanelInstanceAttributes(
  identity: PanelInstanceIdentity,
): PanelInstanceAttributes {
  return attributesByPanel.get(buildPanelInstanceKey(identity))?.attributes ?? DEFAULT_ATTRIBUTES;
}

/** One tab's unsaved work: modified while any source is, and held by holding every source. */
function combineSources(
  sources: ReadonlyMap<object, PanelInstanceAttributes>,
): PanelInstanceAttributes {
  const all = [...sources.values()];
  if (all.length === 1) return all[0];
  return {
    modified: true,
    suspendPendingSave: () => {
      const resumes = all.map((attributes) => attributes.suspendPendingSave?.());
      return () => {
        for (const resume of resumes) resume?.();
      };
    },
  };
}

/** `source` is the mount reporting, for a tab whose panel mounts several at once. */
export function setPanelInstanceAttributes(
  identity: PanelInstanceIdentity,
  attributes: PanelInstanceAttributes,
  source: object = PANEL_SOURCE,
): void {
  const key = buildPanelInstanceKey(identity);
  const current = attributesByPanel.get(key);
  const previous = current?.sources.get(source) ?? DEFAULT_ATTRIBUTES;
  if (
    previous.modified === attributes.modified &&
    previous.suspendPendingSave === attributes.suspendPendingSave
  ) {
    return;
  }
  const sources = new Map(current?.sources);
  if (attributes.modified) sources.set(source, attributes);
  else sources.delete(source);
  if (sources.size > 0) {
    const workspaceKey = buildWorkspaceTabPersistenceKey(identity) ?? "";
    attributesByPanel.set(key, { workspaceKey, sources, attributes: combineSources(sources) });
  } else {
    attributesByPanel.delete(key);
  }
  const nextWorkspaceKeys = new Set(
    Array.from(attributesByPanel.values(), (panel) => panel.workspaceKey),
  );
  if (
    nextWorkspaceKeys.size !== modifiedWorkspaceKeys.size ||
    [...nextWorkspaceKeys].some((workspaceKey) => !modifiedWorkspaceKeys.has(workspaceKey))
  ) {
    modifiedWorkspaceKeys = nextWorkspaceKeys;
  }
  attributesRevision += 1;
  for (const listener of listenersByPanel.get(key) ?? []) listener();
  for (const listener of allListeners) listener();
}

function subscribeAllPanelAttributes(listener: () => void): () => void {
  allListeners.add(listener);
  return () => allListeners.delete(listener);
}

export function getModifiedWorkspaceKeys(): ReadonlySet<string> {
  return modifiedWorkspaceKeys;
}

export function useModifiedWorkspaceKeys(): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribeAllPanelAttributes,
    getModifiedWorkspaceKeys,
    getModifiedWorkspaceKeys,
  );
}

export function useModifiedPanelTabIds(input: {
  serverId: string;
  workspaceId: string;
  tabIds: string[];
}): Set<string> {
  const revision = useSyncExternalStore(
    subscribeAllPanelAttributes,
    () => attributesRevision,
    () => attributesRevision,
  );
  return useMemo(() => {
    void revision;
    return new Set(
      input.tabIds.filter(
        (tabId) =>
          getPanelInstanceAttributes({
            serverId: input.serverId,
            workspaceId: input.workspaceId,
            tabId,
          }).modified,
      ),
    );
  }, [input.serverId, input.tabIds, input.workspaceId, revision]);
}

export function subscribePanelInstanceAttributes(
  identity: PanelInstanceIdentity,
  listener: () => void,
): () => void {
  const key = buildPanelInstanceKey(identity);
  const listeners = listenersByPanel.get(key) ?? new Set<() => void>();
  listeners.add(listener);
  listenersByPanel.set(key, listeners);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) listenersByPanel.delete(key);
  };
}

export function usePanelInstanceAttributes({
  serverId,
  workspaceId,
  tabId,
}: PanelInstanceIdentity): PanelInstanceAttributes {
  const subscribe = useCallback(
    (listener: () => void) =>
      subscribePanelInstanceAttributes({ serverId, workspaceId, tabId }, listener),
    [serverId, tabId, workspaceId],
  );
  const getSnapshot = useCallback(
    () => getPanelInstanceAttributes({ serverId, workspaceId, tabId }),
    [serverId, tabId, workspaceId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Publishes edits before a navigation in the same event can evict the workspace. */
export function useSetPanelModified(
  suspendPendingSave?: PanelInstanceAttributes["suspendPendingSave"],
): (modified: boolean) => void {
  const { serverId, workspaceId, layoutWorkspace, tabId } = usePaneContext();
  const layoutServerId = layoutWorkspace?.serverId;
  const layoutWorkspaceId = layoutWorkspace?.workspaceId;
  const registration = useMemo(
    () => ({
      identity: {
        serverId: layoutServerId ?? serverId,
        workspaceId: layoutWorkspaceId ?? workspaceId,
        tabId,
      },
      active: true,
    }),
    [layoutServerId, layoutWorkspaceId, serverId, workspaceId, tabId],
  );
  useLayoutEffect(() => {
    registration.active = true;
    return () => {
      registration.active = false;
      setPanelInstanceAttributes(registration.identity, DEFAULT_ATTRIBUTES, registration);
    };
  }, [registration]);

  return useCallback(
    (modified: boolean) => {
      if (!registration.active) return;
      setPanelInstanceAttributes(
        registration.identity,
        { modified, suspendPendingSave: modified ? suspendPendingSave : undefined },
        registration,
      );
    },
    [registration, suspendPendingSave],
  );
}
