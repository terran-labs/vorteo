import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { router } from "expo-router";
import { Plus } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { PageLayout } from "@/components/page-layout";
import { SettingsCard, SettingsRow } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import { LazyAllFactoriesSection as AllFactoriesSection } from "@/screens/factory/overview-lazy";
import { flowBoardRoute } from "../board/routes";
import type { FlowSummary } from "../model/flow-store";
import { flowRoute } from "../routes";
import { UnreadableNotice } from "../unreadable-notice";
import { useFlowKeeper, useFlows, useFlowsOutOfReach } from "../use-flows";
import { notReadWords } from "../words";
import { NewFlowSheet } from "./new-flow";

const NO_FLOWS: FlowSummary[] = [];

/** Every flow: its name, its newest version, and where to change it. */
export function FlowListScreen({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const { data, error } = useFlows(serverId);
  const onHost = useFlowKeeper(serverId) === "host";
  const outOfReach = useFlowsOutOfReach(serverId);
  const flows = data ?? NO_FLOWS;
  const [adding, setAdding] = useState(false);
  const open = useCallback(() => setAdding(true), []);
  const close = useCallback(() => setAdding(false), []);
  const actions = useMemo(
    () => (
      <Button size="sm" leftIcon={Plus} onPress={open} testID="new-flow-open">
        {t("graphFlows.newFlow.open")}
      </Button>
    ),
    [open, t],
  );
  return (
    <PageLayout title={t("graphFlows.title")} actions={actions} testID="flow-list" wide fullWidth>
      <View style={styles.graphsSection}>
        <View style={styles.notes}>
          <Text style={styles.text}>{t("graphFlows.intro")}</Text>
          <Text style={styles.text}>{t(onHost ? "graphFlows.host" : "graphFlows.device")}</Text>
        </View>
        <UnreadableNotice serverId={serverId} />
        <ListState error={error} outOfReach={outOfReach} loading={!data} />
        {flows.length ? (
          <SettingsCard testID="flow-list-rows">
            {flows.map((flow) => (
              <FlowRow key={flow.id} serverId={serverId} flow={flow} onHost={onHost} />
            ))}
          </SettingsCard>
        ) : null}
      </View>
      <AllFactoriesSection serverId={serverId} />
      <NewFlowSheet serverId={serverId} flows={flows} visible={adding} onClose={close} />
    </PageLayout>
  );
}

/** Why there is nothing to see yet, or why what is there may be out of date. */
function ListState({
  error,
  outOfReach,
  loading,
}: {
  error: Error | null;
  outOfReach: boolean;
  loading: boolean;
}) {
  const { t } = useTranslation();
  const trouble = outOfReach
    ? t("workspace.terminal.hostDisconnected")
    : error && notReadWords(error, t);
  if (trouble) {
    return (
      <Text style={styles.trouble} accessibilityRole="alert">
        {trouble}
      </Text>
    );
  }
  return loading ? <Text style={styles.text}>{t("graphFlows.loading")}</Text> : null;
}

function FlowRow({
  serverId,
  flow,
  onHost,
}: {
  serverId: string;
  flow: FlowSummary;
  onHost: boolean;
}) {
  const { t } = useTranslation();
  const edit = useCallback(
    () => router.navigate(flowRoute(serverId, flow.id)),
    [flow.id, serverId],
  );
  const board = useCallback(
    () => router.navigate(flowBoardRoute(serverId, flow.id)),
    [flow.id, serverId],
  );
  const { damage, hasDraft, version } = flow;
  // The Host gives a flow that has no readable version at all the number 0.
  const numbered = version ? t("graphFlows.version", { version }) : null;
  const hint = damage
    ? [numbered, damage].filter(Boolean).join(". ")
    : (numbered ?? t("graphFlows.neverSaved"));
  const unchecked = !onHost && version !== null && version > 1;
  return (
    <SettingsRow
      label={flow.name || t("graphFlows.unnamed")}
      hint={hint}
      testID={`flow-row-${flow.id}`}
    >
      <View style={styles.actions}>
        {hasDraft ? (
          <StatusBadge label={t("graphFlows.unsaved")} variant="warning" size="xs" />
        ) : null}
        {unchecked ? <StatusBadge label={t("graphFlows.unchecked")} size="xs" /> : null}
        {damage && !hasDraft ? null : (
          <>
            <Button size="sm" variant="secondary" onPress={edit} testID={`flow-edit-${flow.id}`}>
              {t("graphFlows.edit")}
            </Button>
            <Button size="sm" variant="secondary" onPress={board} testID={`flow-board-${flow.id}`}>
              {t("graphFlows.board")}
            </Button>
          </>
        )}
      </View>
    </SettingsRow>
  );
}

const styles = StyleSheet.create((theme) => ({
  graphsSection: { maxWidth: 820 },
  notes: { gap: theme.spacing[1], marginBottom: theme.spacing[4] },
  text: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.base },
  trouble: {
    marginBottom: theme.spacing[4],
    color: theme.colors.statusWarning,
    fontSize: theme.fontSize.base,
  },
  actions: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
}));
