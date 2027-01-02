import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { GlobalTasksScreen } from "@/global-tasks/screen";

export default function GlobalTasksRoute() {
  return (
    <HostRouteBootstrapBoundary>
      <GlobalTasksScreen />
    </HostRouteBootstrapBoundary>
  );
}
