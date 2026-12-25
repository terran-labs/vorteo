import { GraphFlowsGate } from "@/graph-flows/gate";
import { FlowListScreen } from "@/graph-flows/list/flow-list-screen";
import { useHostRouteServerId } from "@/navigation/host-route-context";

/** The home of Graphs: every flow. */
export default function FlowsRoute() {
  const serverId = useHostRouteServerId();
  if (!serverId) return null;
  return (
    <GraphFlowsGate serverId={serverId}>
      <FlowListScreen serverId={serverId} />
    </GraphFlowsGate>
  );
}
