import { useGlobalSearchParams } from "expo-router";
import { useEffect } from "react";
import { useSidebarCallouts } from "@/contexts/sidebar-callout-context";
import { useHosts, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { useSessionStore } from "@/stores/session-store";
import { openHostOverview } from "@/navigation/settings-navigation";
import { i18n } from "@/i18n/i18next";
import { isDemoSession } from "@/demo/mode";

export function useVortonCompatibilityCallout() {
  const params = useGlobalSearchParams<{ serverId?: string }>();
  const selection = useActiveWorkspaceSelection();
  const hosts = useHosts();
  const serverId =
    params.serverId ?? selection?.serverId ?? (hosts.length === 1 ? hosts[0].serverId : "");
  const connected = useHostRuntimeIsConnected(serverId);
  const hostLabel = hosts.find((host) => host.serverId === serverId)?.label ?? serverId;
  const serverInfo = useSessionStore((state) => state.sessions[serverId]?.serverInfo);
  const callouts = useSidebarCallouts();
  const unsupported =
    !isDemoSession() &&
    connected &&
    serverInfo != null &&
    serverInfo.features?.agentProfileLaunch !== true;

  useEffect(() => {
    if (!unsupported) return;
    return callouts.show({
      // Each host is its own fault, so postponing one neither hides nor returns another.
      id: `vorton-host-compatibility:${serverId}`,
      variant: "error",
      line: i18n.t("sidebar.questions.prompts.hostUnsupported", { computer: hostLabel }),
      title: "Vorteo is not fully available",
      description:
        "This host does not support Vorteo launch controls. Install and start a Vorteo-capable daemon on this host, then reconnect, or select a host that supports Vorteo. Updating the web interface alone is not enough.",
      priority: 80,
      dismissible: false,
      actions: [
        { label: "Host settings", onPress: () => openHostOverview(serverId), variant: "primary" },
      ],
      testID: "sidebar-vorton-compatibility",
    });
  }, [unsupported, serverId, hostLabel, callouts]);
}
