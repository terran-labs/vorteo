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
import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import { Button } from "@/components/ui/button";
import { SettingsExpansionHeader } from "@/components/settings/settings-expansion";
import { settingsStyles } from "@/styles/settings";
import { buildSettingsSectionRoute } from "@/utils/host-routes";
import { modelChipLabel } from "../library/library-edits";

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

/** "Opus 4.6 · high → GPT-5.4": every model in the profile's order, by its catalog name. */
export function modelsLine(
  profile: AgentProfile,
  entries: readonly ProviderSnapshotEntry[] = [],
): string {
  return profileModels(profile)
    .map((entry) => {
      const label = entries
        .find((candidate) => candidate.provider === entry.provider)
        ?.models?.find((model) => model.id === entry.model)?.label;
      return modelChipLabel(entry, label ? { model: label } : {});
    })
    .join(" → ");
}

/**
 * A provider's profiles, read only. Profiles have one home, Settings › Profiles, where a profile
 * can list several models in order; this editor used to show and save only the model filed under
 * this provider.
 */
export function ProviderProfilesReadOnly({
  providerType,
  library,
  entries,
}: {
  providerType: string;
  library: ProfileLibrary;
  /** The catalog, for model names; ids show without it. */
  entries?: readonly ProviderSnapshotEntry[];
}) {
  const profiles = useMemo(
    () => profilesUsingProvider(library, providerType),
    [library, providerType],
  );
  const openProfiles = useCallback(() => router.push(buildSettingsSectionRoute("profiles")), []);
  return (
    <>
      <SettingsExpansionHeader
        title="Profiles"
        info="Profiles are edited in Settings › Profiles, where a profile can list several models in the order you prefer."
        testID="shared-provider-profiles-header"
      />
      {profiles.length === 0 ? (
        <View style={settingsStyles.row}>
          <Text style={settingsStyles.rowHint}>No profiles use this provider yet.</Text>
        </View>
      ) : null}
      {profiles.map((profile) => (
        <View
          key={profile.id}
          style={settingsStyles.row}
          testID={`shared-provider-profile-${profile.id}`}
        >
          <View style={settingsStyles.rowContent}>
            <Text style={settingsStyles.rowTitle} numberOfLines={1}>
              {profile.id === library.defaultProfileId ? `★ ${profile.name}` : profile.name}
            </Text>
            <Text style={settingsStyles.rowHint}>{modelsLine(profile, entries)}</Text>
          </View>
        </View>
      ))}
      {/* Its own row, so the heading keeps its width on a phone. */}
      <View style={[settingsStyles.row, styles.linkRow]}>
        <Button variant="outline" onPress={openProfiles} testID="shared-provider-edit-in-profiles">
          Edit in Settings › Profiles
        </Button>
      </View>
    </>
  );
}

const styles = StyleSheet.create({
  linkRow: { justifyContent: "flex-start" },
});
