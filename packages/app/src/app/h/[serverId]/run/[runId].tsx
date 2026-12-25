import { useLocalSearchParams } from "expo-router";
import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { GraphRunScreen } from "@/graph-runs/run-screen";
import { useHostRouteServerId } from "@/navigation/host-route-context";

export default function GraphRunRoute() {
  const serverId = useHostRouteServerId();
  const { runId } = useLocalSearchParams<{ runId: string }>();
  if (!serverId || !runId) return null;
  return (
    <HostRouteBootstrapBoundary>
      <GraphRunScreen key={`${serverId}:${runId}`} serverId={serverId} runId={runId} />
    </HostRouteBootstrapBoundary>
  );
}
