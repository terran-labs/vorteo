import { useLocalSearchParams } from "expo-router";
import { FlowScreen } from "@/graph-flows/editor/flow-screen";
import { GraphFlowsGate } from "@/graph-flows/gate";
import { useHostRouteServerId } from "@/navigation/host-route-context";

export default function FlowRoute() {
  const serverId = useHostRouteServerId();
  const { flowId } = useLocalSearchParams<{ flowId: string }>();
  if (!serverId || !flowId) return null;
  return (
    <GraphFlowsGate serverId={serverId}>
      <FlowScreen key={flowId} serverId={serverId} flowId={flowId} />
    </GraphFlowsGate>
  );
}
