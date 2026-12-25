import { useMemo } from "react";
import type { GraphRunDetail, GraphRunNode } from "@getpaseo/protocol/graph-runs";
import {
  NODE,
  layoutFlow,
  type Diagram,
  type DiagramEntry,
} from "@/graph-flows/editor/diagram-layout";
import { useFlowKeeper, useFlowVersion } from "@/graph-flows/use-flows";

/** A step's name, who does it and how it stands, one below another. */
const STEP_HEIGHT = 74;

/** What a run went through in each For each. Until its list is known that is one, without a name. */
function entriesOf(nodes: readonly GraphRunNode[]): Map<string, DiagramEntry[]> {
  const entries = new Map<string, DiagramEntry[]>();
  for (const { id, kind, name, parentId } of nodes) {
    if (kind === "for-each") entries.set(id, []);
    if (kind === "entry") entries.get(parentId ?? "")?.push({ place: id, name });
  }
  return entries;
}

/**
 * The drawing of the flow a run follows, in the version it was started with. Null while that is on
 * its way or when it cannot be had: an older Host, or a flow that is damaged or gone, even when it
 * was read before. Also null when the Host names a place the drawing does not have, so nothing it
 * sent goes missing.
 */
export function useRunDiagram(serverId: string, run: GraphRunDetail): Diagram | null {
  const { graphId, graphVersion, nodes } = run;
  const onHost = useFlowKeeper(serverId) === "host" && graphId !== undefined;
  const { data, isError } = useFlowVersion(
    serverId,
    graphId ?? "",
    onHost ? (graphVersion ?? null) : null,
  );
  // A read that failed leaves what an earlier one gave in `data`.
  const graph = isError ? null : data;
  return useMemo(() => {
    if (!graph || nodes.length === 0) return null;
    const diagram = layoutFlow(graph, {
      stepHeight: STEP_HEIGHT,
      labelWidth: NODE.width,
      entries: entriesOf(nodes),
    });
    const places = new Set(diagram.boxes.map(({ place }) => place));
    return nodes.every(({ id }) => places.has(id)) ? diagram : null;
  }, [graph, nodes]);
}
