import { useLocalSearchParams } from "expo-router";
import { useMemo } from "react";
import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { LazySettingsScreen as SettingsScreen } from "@/screens/settings-screen-lazy";
import { normalizeProjectSettingsRouteId } from "@/utils/host-routes";

/** A provider's address opens Accounts with that provider expanded. */
export default function SettingsProviderDetailRoute() {
  const params = useLocalSearchParams<{ providerType?: string | string[] }>();
  const providerType = normalizeProjectSettingsRouteId(params.providerType);
  const view = useMemo(
    () => ({
      kind: "section" as const,
      section: "accounts" as const,
      focus: { kind: "provider" as const, providerType },
    }),
    [providerType],
  );

  return (
    <HostRouteBootstrapBoundary>
      <SettingsScreen view={view} />
    </HostRouteBootstrapBoundary>
  );
}
