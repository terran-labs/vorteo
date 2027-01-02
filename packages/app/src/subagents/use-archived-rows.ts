import { useCallback, useMemo } from "react";
import { useShallow } from "zustand/shallow";
import { providerSubagentKey, useProviderSubagentStore } from "./provider-store";
import type { ProviderSubagentRow } from "./select";

/**
 * The helpers moved out of the track for these parents, as rows for the Archived section.
 *
 * The selector returns the stored descriptors, compared one by one, and the rows are built
 * afterwards: a selector that builds rows returns something new on every read, which React treats
 * as a change and renders forever.
 */
export function useArchivedSubagentRows(
  serverId: string,
  /** Parent thread IDs joined by newlines, so the same parents always compare equal. */
  parentIdsKey: string,
): ProviderSubagentRow[] {
  const descriptors = useProviderSubagentStore(
    useShallow(
      useCallback(
        (state: ReturnType<typeof useProviderSubagentStore.getState>) => {
          if (!parentIdsKey || state.hiddenFromTrack.size === 0) return [];
          const parents = new Set(parentIdsKey.split("\n"));
          return Array.from(state.descriptors.values()).filter(
            (descriptor) =>
              parents.has(descriptor.parentAgentId) &&
              state.hiddenFromTrack.has(
                providerSubagentKey(serverId, descriptor.parentAgentId, descriptor.id),
              ),
          );
        },
        [parentIdsKey, serverId],
      ),
    ),
  );
  return useMemo(
    () =>
      descriptors.map((descriptor) => ({
        kind: "provider" as const,
        id: descriptor.id,
        parentAgentId: descriptor.parentAgentId,
        provider: descriptor.provider,
        title: descriptor.title ?? null,
        description: descriptor.description ?? null,
        subtitle: descriptor.subtitle ?? null,
        status: descriptor.status,
        requiresAttention: false,
        createdAt: new Date(descriptor.createdAt),
        updatedAt: descriptor.updatedAt ? new Date(descriptor.updatedAt) : undefined,
      })),
    [descriptors],
  );
}
