import { useLocalSearchParams } from "expo-router";
import { useMemo } from "react";
import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { LazySettingsScreen as SettingsScreen } from "@/screens/settings-screen-lazy";
import { normalizeProjectSettingsRouteId } from "@/utils/host-routes";

export default function SettingsFolderDetailRoute() {
  const params = useLocalSearchParams<{ folderId?: string | string[] }>();
  const folderId = normalizeProjectSettingsRouteId(params.folderId);
  const view = useMemo(() => ({ kind: "folder" as const, folderId }), [folderId]);

  return (
    <HostRouteBootstrapBoundary>
      <SettingsScreen view={view} />
    </HostRouteBootstrapBoundary>
  );
}
