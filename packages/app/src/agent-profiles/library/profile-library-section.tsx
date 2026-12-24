import { useCallback, type ReactElement } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { router } from "expo-router";
import { Button } from "@/components/ui/button";
import { useProfileLibrary } from "@/execution-installation/profile-library";
import { settingsStyles } from "@/styles/settings";
import { toErrorMessage } from "@/utils/error-messages";
import { buildSettingsSectionRoute } from "@/utils/host-routes";
import { AgentProfilesSection } from "../settings/agent-profiles-section";
import { LaunchSelfTestButton } from "./launch-self-test";
import { ProfileLibraryEditor } from "./profile-library-editor";

export function ProfileLibrarySection({
  serverId,
  onInstallation = false,
}: {
  serverId: string;
  /** Mounted for an installation (inside its owner gate): never the daemon's own profiles. */
  onInstallation?: boolean;
}): ReactElement {
  const profiles = useProfileLibrary();
  if (!profiles.library || profiles.revision === undefined) {
    if (onInstallation) return <InstallationProfilesUnavailable state={profiles} />;
    return <AgentProfilesSection serverId={serverId} />;
  }
  return (
    <>
      <LaunchSelfTestButton serverId={serverId} />
      <ProfileLibraryEditor
        serverId={serverId}
        library={profiles.library}
        revision={profiles.revision}
        save={profiles.save}
        unlink={profiles.unlink}
        preserveWorkerSettings={profiles.data?.preserveWorkerSettings === true}
        reassign={profiles.data?.profileReassign === true}
      />
    </>
  );
}

/** Loading, a failed read, or a coordinator without the shared list. */
function InstallationProfilesUnavailable({
  state,
}: {
  state: { isLoading: boolean; error: unknown; data: unknown };
}): ReactElement {
  const openProviders = useCallback(() => router.push(buildSettingsSectionRoute("providers")), []);
  let text: string;
  if (state.isLoading) text = "Loading profiles…";
  else if (state.error) text = `Profiles could not be loaded: ${toErrorMessage(state.error)}`;
  else
    text =
      "This installation's coordinator does not have the shared profile list yet. Each provider's profiles are in its details in Settings › Providers.";
  return (
    <View testID="profile-library-unavailable" style={settingsStyles.row}>
      <Text style={[settingsStyles.rowHint, styles.unavailableText]}>{text}</Text>
      {!state.isLoading && !state.error ? (
        <Button variant="outline" onPress={openProviders}>
          Open Providers
        </Button>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  unavailableText: { flex: 1, marginTop: 0, marginRight: theme.spacing[3] },
}));
