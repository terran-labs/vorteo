import { useCallback, useMemo } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { router } from "expo-router";
import {
  profileModels,
  type AgentProfile,
  type ProfileLibrary,
} from "@getpaseo/protocol/agent-profile";
import { sharedProfileType } from "@getpaseo/protocol/profile-library-migration";
import { Button } from "@/components/ui/button";
import { AGENT_PROVIDER_DEFINITIONS } from "@getpaseo/protocol/provider-manifest";
import { settingsStyles } from "@/styles/settings";
import { buildSettingsSectionRoute } from "@/utils/host-routes";

/** The profiles that use a provider: filed under it, or naming it in any of their models. */
export function profilesUsingProvider(
  library: ProfileLibrary,
  providerType: string,
): AgentProfile[] {
  return library.profiles.filter(
    (profile) =>
      sharedProfileType(profile.id) === providerType ||
      profileModels(profile).some((entry) => entry.provider === providerType),
  );
}

/**
 * How many profiles use a provider, on one line. Profiles have one home, Settings › Profiles,
 * where a profile can list several models in order; listing them again under every provider only
 * made its card long.
 */
export function ProviderProfilesReadOnly({
  providerType,
  library,
}: {
  providerType: string;
  library: ProfileLibrary;
}) {
  const profiles = useMemo(
    () => profilesUsingProvider(library, providerType),
    [library, providerType],
  );
  const openProfiles = useCallback(() => router.push(buildSettingsSectionRoute("profiles")), []);
  const name = providerLabel(providerType);
  let summary = `No profiles use ${name} yet`;
  if (profiles.length === 1) summary = `1 profile uses ${name}`;
  else if (profiles.length > 1) summary = `${profiles.length} profiles use ${name}`;
  return (
    <View style={[settingsStyles.row, styles.line]} testID="shared-provider-profiles-line">
      <Text style={styles.summary}>{summary}</Text>
      <Button variant="outline" onPress={openProfiles} testID="shared-provider-edit-in-profiles">
        Edit in Profiles
      </Button>
    </View>
  );
}

function providerLabel(type: string): string {
  return AGENT_PROVIDER_DEFINITIONS.find((manifest) => manifest.id === type)?.label ?? type;
}

const styles = StyleSheet.create((theme) => ({
  line: { gap: theme.spacing[3] },
  summary: { flex: 1, color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
