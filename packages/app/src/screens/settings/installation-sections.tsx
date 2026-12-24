import { useMemo } from "react";
import {
  SettingsSection,
  SettingsSectionTrailing,
} from "@/components/settings/headings/settings-section";
import { SharedProvidersPage } from "./shared-providers-page";
import { Text, View } from "react-native";
import type { SettingsSectionSlug } from "@/utils/host-routes";
import { useHosts } from "@/runtime/host-runtime";
import { readExecutionInstallation } from "@/execution-installation/policy";
import {
  InstallationSettingsStatus,
  InstallationSettingsSyncStatus,
} from "@/execution-installation/settings-status";
import { ProfileLibrarySection } from "@/agent-profiles/library/profile-library-section";
import { Button } from "@/components/ui/button";
import { settingsStyles } from "@/styles/settings";
import ProjectsScreen from "@/screens/projects-screen";
import {
  HostAgentsPage,
  HostConnectionsPage,
  HostPairDevicePage,
  HostProvidersPage,
  HostTerminalsPage,
  TerminalAgentHooksSection,
  HostUsagePage,
  HostWorkspacesPage,
} from "./host-page";
import { HostPluginsPage } from "./plugins-page";
import { SharedPluginsPage } from "./shared-plugins-page";
import { MetadataGenerationPage } from "./metadata-generation-page";

export const INSTALLATION_SETTINGS_SECTIONS = [
  "projects",
  "connections",
  "pair-device",
  "agents",
  "metadata",
  "workspaces",
  "providers",
  "profiles",
  "usage",
  "terminals",
  "plugins",
  "environments",
] as const;
type InstallationSettingsSection = (typeof INSTALLATION_SETTINGS_SECTIONS)[number];

export function isInstallationSettingsSection(
  section: SettingsSectionSlug,
): section is InstallationSettingsSection {
  return INSTALLATION_SETTINGS_SECTIONS.some((candidate) => candidate === section);
}

/**
 * Panes that an installation replaces with one shared page. `undefined` means
 * the pane keeps its per-environment content.
 */
function installationWidePane(section: InstallationSettingsSection) {
  switch (section) {
    case "providers":
      return (
        <InstallationSettingsStatus title="Accounts">
          {/* Always rendered, so account sync news never pushes the provider list. */}
          <InstallationSettingsSyncStatus />
          <SharedProvidersPage />
        </InstallationSettingsStatus>
      );
    case "plugins":
      return (
        <InstallationSettingsStatus title="Plugins">
          <SharedPluginsPage />
        </InstallationSettingsStatus>
      );
    // Usage lives in each provider's details. Profiles have their own pane (Settings › Profiles):
    // the shared list, one editor for every provider.
    case "usage":
      return null;
    default:
      return undefined;
  }
}

export function InstallationSettingsContent({
  section,
  onAddHost,
}: {
  section: InstallationSettingsSection;
  onAddHost: () => void;
}) {
  const hosts = useHosts();
  const installation = readExecutionInstallation();
  const authority = installation?.environments.find((environment) => environment.kind === "host");
  const serverId = authority?.serverId ?? hosts[0]?.serverId;
  if (!serverId)
    return (
      <View>
        <Text style={settingsStyles.rowHint}>Connect an environment to manage settings.</Text>
        {section === "connections" ? <AddConnectionButton onAddHost={onAddHost} /> : null}
      </View>
    );

  if (installation) {
    const shared = installationWidePane(section);
    if (shared !== undefined) return shared;
  }

  switch (section) {
    case "projects":
      return <ProjectsScreen />;
    case "agents":
      return (
        <InstallationSettingsStatus title="Agent tools">
          <HostAgentsPage serverId={serverId} />
        </InstallationSettingsStatus>
      );
    case "metadata":
      return (
        <InstallationSettingsStatus title="Auto-name threads">
          {/* The Agents section's one Advanced group holds both rarely changed controls. */}
          <TerminalAgentHooksSection serverId={serverId} />
          <MetadataGenerationPage serverId={serverId} />
        </InstallationSettingsStatus>
      );
    case "workspaces":
      return (
        <InstallationSettingsStatus title="Threads">
          <HostWorkspacesPage serverId={serverId} />
        </InstallationSettingsStatus>
      );
    case "terminals":
      return (
        <InstallationSettingsStatus title="Terminal profiles">
          <HostTerminalsPage serverId={serverId} />
        </InstallationSettingsStatus>
      );
    case "profiles":
      return installation ? (
        <InstallationSettingsStatus title="Profiles">
          <ProfileLibrarySection serverId={serverId} onInstallation />
        </InstallationSettingsStatus>
      ) : (
        <ProfileLibrarySection serverId={serverId} />
      );
  }

  if (section === "connections") return <ConnectionsGroup onAddHost={onAddHost} />;

  return (
    <View>
      {hosts.map((host) => (
        <SettingsSection
          key={host.serverId}
          title={host.label}
          testID={`settings-environment-${host.serverId}`}
        >
          {section === "pair-device" ? <HostPairDevicePage serverId={host.serverId} /> : null}
          {section === "providers" ? <HostProvidersPage serverId={host.serverId} /> : null}
          {section === "usage" ? <HostUsagePage serverId={host.serverId} /> : null}
          {section === "plugins" ? <HostPluginsPage serverId={host.serverId} /> : null}
        </SettingsSection>
      ))}
    </View>
  );
}

/** Adds an environment; the Connections header action. */
function AddConnectionButton({ onAddHost }: { onAddHost: () => void }) {
  return (
    <Button variant="outline" size="sm" onPress={onAddHost} testID="settings-add-host">
      Add connection
    </Button>
  );
}

/**
 * Connections, under the Environments group in System. Add connection is the header's action, as
 * in every other group. One host shows its connections directly; several hosts each get a titled
 * subsection, since the address list alone would not say which host it belongs to.
 */
function ConnectionsGroup({ onAddHost }: { onAddHost: () => void }) {
  const hosts = useHosts();
  const add = useMemo(() => <AddConnectionButton onAddHost={onAddHost} />, [onAddHost]);
  if (hosts.length === 1) {
    const host = hosts[0]!;
    return (
      // The host's own Connections section takes the button as its header action.
      <SettingsSectionTrailing.Provider value={add}>
        <View testID={`settings-environment-${host.serverId}`}>
          <HostConnectionsPage serverId={host.serverId} />
        </View>
      </SettingsSectionTrailing.Provider>
    );
  }
  return (
    <SettingsSection title="Connections" trailing={add}>
      {hosts.map((host) => (
        <SettingsSection
          key={host.serverId}
          title={host.label}
          testID={`settings-environment-${host.serverId}`}
        >
          {/* The group already says Connections; each host's title is enough here. */}
          <HostConnectionsPage serverId={host.serverId} showTitle={false} />
        </SettingsSection>
      ))}
    </SettingsSection>
  );
}
