import { useCallback, useState } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import type {
  InstallationSettings,
  InstallationSettingsSnapshot,
  InstallationSettingsUpdate,
} from "@getpaseo/protocol/installation-settings";
import { FormTextInput } from "@/components/ui/form-field";
import { supportsAccountOrderFloor } from "@/execution-installation/settings";
import { settingsStyles } from "@/styles/settings";
import type { ProviderAccount } from "./shared-providers-model";

/** The highest floor a connection takes; the installation refuses more. */
const HIGHEST_FLOOR_PCT = 90;

/** What the field's text means: a floor, no floor (empty), or not a floor at all. */
export function readFloorText(text: string): number | null | "invalid" {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  if (!/^\d{1,2}$/.test(trimmed)) return "invalid";
  const percent = Number(trimmed);
  // 0 keeps nothing back, which is no floor.
  if (percent === 0) return null;
  return percent <= HIGHEST_FLOOR_PCT ? percent : "invalid";
}

/**
 * Whether the connection is the last of its provider in the owner's order, the one whose floor is
 * kept back; the daemon also passes over a signed-out one, which this row cannot see. A gateway
 * never takes a moved thread, so it does not count.
 */
function keepsFloorBack(account: ProviderAccount, settings: InstallationSettings): boolean {
  const own = account.definitions.find((entry) => !entry.removed);
  const last = (settings.providerDefinitions ?? [])
    .filter(
      (entry) =>
        !entry.removed &&
        entry.policy.enabled !== false &&
        entry.providerType === own?.providerType &&
        entry.accountSetup?.provider !== "gateway",
    )
    .toSorted((a, b) => (a.policy.order ?? Infinity) - (b.policy.order ?? Infinity) || 0)
    .at(-1);
  return account.definitions.some((entry) => entry.id === last?.id);
}

/**
 * The owner's floor for one connection in the account order: the percent left at which threads
 * that move by themselves move on, so the rest stays for the owner's own messages. Empty means no
 * floor, and the key is removed: the connection is used until it runs out, as before floors.
 * COMPAT(accountOrderFloor): hidden until the installation says it stores floors.
 */
export function AccountOrderFloorRow({
  account,
  snapshot,
  busy,
  save,
}: {
  account: ProviderAccount;
  snapshot: InstallationSettingsSnapshot & { settings: InstallationSettings };
  busy: boolean;
  save(update: InstallationSettingsUpdate): void;
}) {
  const { t } = useTranslation();
  const stored = account.definitions.find((entry) => !entry.removed)?.policy.moveOnAtPct;
  const storedText = stored === undefined ? "" : String(stored);
  const [text, setText] = useState(storedText);
  const [refused, setRefused] = useState(false);
  // A floor saved elsewhere, by an agent or another window, replaces what was typed here, so
  // leaving the field never saves the earlier text over it.
  const [shown, setShown] = useState(storedText);
  if (shown !== storedText) {
    setShown(storedText);
    setText(storedText);
    setRefused(false);
  }
  const commit = useCallback(() => {
    const floor = readFloorText(text);
    setRefused(floor === "invalid");
    if (floor === "invalid" || floor === (stored ?? null)) return;
    const ids = new Set(account.definitions.map((entry) => entry.id));
    save({
      expectedRevision: snapshot.revision,
      settings: {
        providerDefinitions: snapshot.settings.providerDefinitions?.map((entry) => {
          if (!ids.has(entry.id)) return entry;
          const { moveOnAtPct: _previous, ...policy } = entry.policy;
          return { ...entry, policy: floor === null ? policy : { ...policy, moveOnAtPct: floor } };
        }),
      },
    });
  }, [account.definitions, save, snapshot, stored, text]);
  if (!supportsAccountOrderFloor(snapshot)) return null;
  // Only Claude threads carry their conversation across accounts; elsewhere a move starts afresh.
  const floorText = keepsFloorBack(account, snapshot.settings)
    ? "accountOrderFloor.kept"
    : "accountOrderFloor.yields";
  const startsNewSession = account.definitions.some((entry) => entry.providerType !== "claude");
  return (
    <View style={settingsStyles.card}>
      <View style={[settingsStyles.row, styles.row]}>
        <View style={settingsStyles.rowContent}>
          <Text style={settingsStyles.rowTitle}>{t("accountOrderFloor.label")}</Text>
          <Text style={settingsStyles.rowHint}>
            {stored === undefined
              ? t("accountOrderFloor.unset")
              : t(floorText, { percent: stored })}
          </Text>
          {startsNewSession ? (
            <Text style={settingsStyles.rowHint}>{t("accountOrderFloor.newSession")}</Text>
          ) : null}
          {refused ? (
            <Text style={settingsStyles.rowError}>{t("accountOrderFloor.refused")}</Text>
          ) : null}
        </View>
        <FormTextInput
          // A floor saved elsewhere replaces what the field shows.
          key={storedText}
          initialValue={storedText}
          onChangeText={setText}
          // Saved once, on leaving the field: Enter on the web leaves it too.
          onBlur={commit}
          editable={!busy}
          keyboardType="number-pad"
          inputMode="numeric"
          maxLength={2}
          selectTextOnFocus
          style={styles.field}
          accessibilityLabel={t("accountOrderFloor.fieldLabel")}
          testID={`provider-order-floor-${account.id}`}
        />
        <Text style={styles.unit}>{t("accountOrderFloor.unit")}</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  field: { width: 64, textAlign: "right" },
  unit: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.base },
}));
