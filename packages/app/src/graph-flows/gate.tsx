import { Redirect } from "expo-router";
import type { ReactNode } from "react";
import { buildHostRootRoute } from "@/utils/host-routes";
import { useGraphFlowsAvailability } from "./availability";

/** Shows a flow page only where graph runs are supported, and goes to the Host's home elsewhere. */
export function GraphFlowsGate({ serverId, children }: { serverId: string; children: ReactNode }) {
  const availability = useGraphFlowsAvailability(serverId);
  if (availability === "available") return children;
  if (availability === "unknown") return null;
  return <Redirect href={buildHostRootRoute(serverId)} />;
}
