import { useCallback, useMemo } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { InstallationEnvironment } from "@getpaseo/protocol/execution-installation";
import type { InstallationProvider } from "@getpaseo/protocol/installation-provider";
import {
  defaultPaidUsageChoice,
  UNSET_PAID_USAGE,
  type InstallationPaidUsage,
  type InstallationSettingsSnapshot,
  type InstallationSettingsUpdate,
  type PaidUsageAccountChoice,
  type PaidUsageMode,
} from "@getpaseo/protocol/installation-settings";
import type { ProviderUsage } from "@getpaseo/protocol/messages";
import { paidModeReadable } from "@getpaseo/protocol/paid-usage";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { useProviderUsage } from "@/provider-usage/use-provider-usage";
import { settingsStyles } from "@/styles/settings";

const MODE_OPTIONS = [
  { value: "keep-going" as const, label: "Keep going", testID: "settings-paid-usage-keep-going" },
  { value: "wait" as const, label: "Wait", testID: "settings-paid-usage-wait" },
  {
    value: "per-account" as const,
    label: "Per account",
    testID: "settings-paid-usage-per-account",
  },
];

const MODE_HINT: Record<PaidUsageMode, string | null> = {
  "keep-going": "Includes Claude extra usage, which is billed.",
  wait: "Default: accounts wait for their plan to reset unless you pick one yourself.",
  "per-account": "Accounts default to Only if I pick until you allow spending.",
};

/** What going past the plan spends, as each row's choice names it. */
const SPEND_LABEL: Record<string, string> = {
  codex: "Use credits",
  claude: "Use extra usage",
};

export interface PaidUsageRow {
  definition: InstallationProvider;
  choice: PaidUsageAccountChoice;
}

/**
 * The accounts that show a choice in Per account: not gateways (they never take part), not
 * removed, and only those whose paid mode Vorteo can read on Host now (OpenAI credits above 0,
 * Claude extra usage on). Google, Copilot and the rest show nothing.
 */
export function paidUsageRows(input: {
  definitions: readonly InstallationProvider[];
  paidUsage: InstallationPaidUsage;
  hostServerId: string | null;
  readings: readonly ProviderUsage[];
}): PaidUsageRow[] {
  const { hostServerId } = input;
  if (!hostServerId) return [];
  return input.definitions.flatMap((definition) => {
    if (definition.removed || definition.accountSetup?.provider === "gateway") return [];
    if (!SPEND_LABEL[definition.providerType]) return [];
    const localId = definition.bindings[hostServerId];
    const reading = input.readings.find((entry) => entry.providerId === localId);
    if (!localId || !paidModeReadable(reading, definition.providerType)) return [];
    const choice =
      input.paidUsage.accounts[definition.id] ?? defaultPaidUsageChoice(definition.providerType);
    return [{ definition, choice }];
  });
}

/**
 * "Pay to keep going", the first row of the plan card above the Accounts list: one switch for
 * every account. `embedded` draws it as rows inside that card instead of a card of its own. Keep going lets
 * every account with readable paid usage go past its plan when Vorteo picks it by itself; Wait
 * lets none; Per account shows a choice on each account whose paid usage is readable. An account
 * the owner picks himself for a thread may go past its plan under every choice.
 */
export function PaidUsageSettings({
  snapshot,
  definitions,
  environments,
  busy,
  save,
  embedded = false,
}: {
  snapshot: InstallationSettingsSnapshot;
  definitions: readonly InstallationProvider[];
  environments: readonly InstallationEnvironment[];
  busy: boolean;
  save(update: InstallationSettingsUpdate): void;
  embedded?: boolean;
}) {
  const paidUsage = snapshot.settings?.paidUsage;
  const hostServerId =
    environments.find((environment) => environment.kind === "host")?.serverId ?? null;
  const { view } = useProviderUsage(hostServerId, { enabled: paidUsage?.mode === "per-account" });
  const readings = useMemo(() => (view.kind === "ready" ? view.payload.providers : []), [view]);
  const rows = useMemo(
    () =>
      paidUsage
        ? paidUsageRows({ definitions, paidUsage, hostServerId, readings })
        : ([] as PaidUsageRow[]),
    [definitions, paidUsage, hostServerId, readings],
  );
  const setMode = useCallback(
    (mode: PaidUsageMode) => {
      if (busy || mode === paidUsage?.mode) return;
      save({
        expectedRevision: snapshot.revision,
        settings: { paidUsage: { ...(paidUsage ?? UNSET_PAID_USAGE), mode } },
      });
    },
    [busy, paidUsage, save, snapshot.revision],
  );
  const setChoice = useCallback(
    (definitionId: string, choice: PaidUsageAccountChoice) => {
      if (busy) return;
      const current = paidUsage ?? UNSET_PAID_USAGE;
      save({
        expectedRevision: snapshot.revision,
        settings: {
          paidUsage: { ...current, accounts: { ...current.accounts, [definitionId]: choice } },
        },
      });
    },
    [busy, paidUsage, save, snapshot.revision],
  );
  // An older coordinator never sends the field: show nothing it could not keep.
  if (!paidUsage) return null;
  const hint = MODE_HINT[paidUsage.mode];
  return (
    <View
      style={embedded ? undefined : [settingsStyles.card, styles.card]}
      testID="settings-paid-usage"
    >
      {/* Inside the rollover card it is one row like its neighbours: choices beside the title. */}
      <View style={embedded ? styles.inlineBlock : styles.block}>
        <View style={embedded ? styles.inlineLabel : undefined}>
          <Text style={settingsStyles.rowTitle}>Pay to keep going</Text>
          {embedded && hint ? (
            <Text style={settingsStyles.rowHint} testID="settings-paid-usage-hint">
              {hint}
            </Text>
          ) : null}
        </View>
        <SegmentedControl
          size="sm"
          options={MODE_OPTIONS}
          value={paidUsage.mode}
          onValueChange={setMode}
          accessibilityLabel="Pay to keep going"
          testID="settings-paid-usage-mode"
        />
        {!embedded && hint ? (
          <Text style={settingsStyles.rowHint} testID="settings-paid-usage-hint">
            {hint}
          </Text>
        ) : null}
      </View>
      {paidUsage.mode === "per-account"
        ? rows.map((row) => (
            <PaidUsageAccountRow key={row.definition.id} row={row} onChoose={setChoice} />
          ))
        : null}
    </View>
  );
}

function PaidUsageAccountRow({
  row,
  onChoose,
}: {
  row: PaidUsageRow;
  onChoose(definitionId: string, choice: PaidUsageAccountChoice): void;
}) {
  const { definition } = row;
  const name = definition.policy.label ?? definition.id;
  const options = useMemo(
    () => [
      {
        value: "use" as const,
        label: SPEND_LABEL[definition.providerType] ?? "Use",
        testID: `settings-paid-usage-use-${definition.id}`,
      },
      {
        value: "pick" as const,
        label: "Only if I pick",
        testID: `settings-paid-usage-pick-${definition.id}`,
      },
    ],
    [definition.id, definition.providerType],
  );
  const choose = useCallback(
    (choice: PaidUsageAccountChoice) => onChoose(definition.id, choice),
    [onChoose, definition.id],
  );
  return (
    <View style={styles.accountRow} testID={`settings-paid-usage-row-${definition.id}`}>
      <Text style={[settingsStyles.rowTitle, styles.accountName]} numberOfLines={1}>
        {name}
      </Text>
      <SegmentedControl
        size="sm"
        options={options}
        value={row.choice}
        onValueChange={choose}
        accessibilityLabel={`${name}, pay to keep going`}
        testID={`settings-paid-usage-choice-${definition.id}`}
      />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  card: {
    marginBottom: theme.spacing[4],
  },
  // The three choices sit under the title, full width, so they fit a phone.
  block: {
    gap: theme.spacing[2],
    paddingVertical: { xs: theme.spacing[4], md: theme.spacing[3] },
    paddingHorizontal: { xs: theme.spacing[4], md: theme.spacing[3] },
  },
  // Title and consequence on the left, the choices on the right; stacked on a phone.
  inlineBlock: {
    flexDirection: { xs: "column", md: "row" },
    alignItems: { xs: "stretch", md: "center" },
    flexWrap: "wrap",
    gap: theme.spacing[2],
    paddingVertical: { xs: theme.spacing[4], md: theme.spacing[3] },
    paddingHorizontal: { xs: theme.spacing[4], md: theme.spacing[3] },
  },
  inlineLabel: { flexGrow: 1, flexShrink: 1, flexBasis: 240, minWidth: 0 },
  accountRow: {
    flexDirection: { xs: "column", md: "row" },
    alignItems: { xs: "stretch", md: "center" },
    gap: theme.spacing[2],
    paddingVertical: { xs: theme.spacing[3], md: theme.spacing[2] },
    paddingHorizontal: { xs: theme.spacing[4], md: theme.spacing[3] },
  },
  accountName: {
    flexShrink: 1,
    flexGrow: 1,
  },
}));
