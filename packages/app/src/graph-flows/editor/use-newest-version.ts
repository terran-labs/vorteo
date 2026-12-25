import { useEffect, useMemo } from "react";
import type { SavedGraph } from "../model/engine";
import { useFlowVersion, useFlowVersions } from "../use-flows";
import type { FlowEditor } from "./use-flow-editor";

const NO_VERSIONS: number[] = [];

/** A version the flow on screen did not start from, saved by an agent, a tab or another device. */
export interface NewerVersion {
  version: number;
  /** Until this is over, nothing can say whether the flow on screen differs from it. */
  loading: boolean;
  /** Null while it loads, and when it cannot be read. */
  graph: SavedGraph | null;
  /** Why it could not be read. */
  error: Error | null;
}

export interface SavedVersions {
  /** Oldest first. */
  versions: readonly number[];
  newest: number | null;
  newer: NewerVersion | null;
}

/**
 * Keeps the page at the newest version. Changes made here are never replaced: while there are any,
 * the version saved elsewhere is only named.
 */
export function useSavedVersions(serverId: string, editor: FlowEditor): SavedVersions {
  const { basedOn, conflict, follow, graph, saved, saving } = editor;
  const versions = useFlowVersions(serverId, graph.id).data ?? NO_VERSIONS;
  // The list is read again after a save, so for a moment the page knows of a newer one than it.
  const known = conflict ?? saved?.version ?? basedOn ?? 0;
  const newest = Math.max(versions.at(-1) ?? 0, known) || null;
  // The Host may tell of the version being saved here before it answers.
  const behind = newest !== null && newest !== basedOn && !saving ? newest : null;
  // The version the flow counts from, when what it says is not known yet.
  const base = saved ? null : basedOn;
  const { data, error, isPending } = useFlowVersion(serverId, graph.id, behind ?? base);
  useEffect(() => {
    if (data) follow(data);
  }, [data, follow]);
  return useMemo(
    () => ({
      versions,
      newest,
      newer:
        behind === null
          ? null
          : { version: behind, loading: isPending, graph: data ?? null, error },
    }),
    [behind, data, error, isPending, newest, versions],
  );
}
