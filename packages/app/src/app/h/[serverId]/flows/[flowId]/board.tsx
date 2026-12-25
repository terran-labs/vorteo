import { useLocalSearchParams } from "expo-router";
import { FlowBoardScreen } from "@/graph-flows/board/board-screen";
import { useHostRouteServerId } from "@/navigation/host-route-context";

/** The tasks of one flow. `?project=` picks whose tasks the Factory flow shows. */
export default function FlowBoardRoute() {
  const serverId = useHostRouteServerId();
  const { flowId } = useLocalSearchParams<{ flowId: string }>();
  if (!serverId || !flowId) return null;
  return <FlowBoardScreen serverId={serverId} flowId={flowId} />;
}
