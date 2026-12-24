import { Redirect } from "expo-router";
import type { ReactNode } from "react";
import { allFactoriesOverviewRoute } from "@/screens/factory/routes";
import { useGraphFlowsAvailability } from "./availability";

/** Shows a flow page only where graph runs are supported, and leaves for Factory elsewhere. */
export function GraphFlowsGate({ serverId, children }: { serverId: string; children: ReactNode }) {
  const availability = useGraphFlowsAvailability(serverId);
  if (availability === "available") return children;
  if (availability === "unknown") return null;
  return <Redirect href={allFactoriesOverviewRoute(serverId)} />;
}
