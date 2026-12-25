import { useCallback } from "react";
import { Text, View } from "react-native";
import * as Clipboard from "expo-clipboard";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { useToast } from "@/contexts/toast-api-context";
import type { Unreadable } from "./model/flow-store";
import { useUnreadableFlows } from "./use-flows";

/** Names each stored thing that cannot be read. It stays stored, and can be copied out. */
export function UnreadableNotice({ serverId, flowId }: { serverId: string; flowId?: string }) {
  const entries = useUnreadableFlows(serverId).data ?? [];
  const shown = flowId ? entries.filter((entry) => entry.flowId === flowId) : entries;
  if (!shown.length) return null;
  return (
    <View style={styles.list} accessibilityRole="alert" testID="flow-unreadable">
      {shown.map((entry) => (
        <UnreadableLine key={`${entry.flowId}:${entry.version}:${entry.raw}`} entry={entry} />
      ))}
    </View>
  );
}

function UnreadableLine({ entry }: { entry: Unreadable }) {
  const { t } = useTranslation();
  const toast = useToast();
  const { flowId, raw, version } = entry;
  const copy = useCallback(async () => {
    try {
      await Clipboard.setStringAsync(raw);
      toast.show(t("graphFlows.unreadable.copied"));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
  }, [raw, t, toast]);
  const press = useCallback(() => void copy(), [copy]);
  let what = t("graphFlows.unreadable.all");
  if (flowId !== null) {
    what =
      version === null
        ? t("graphFlows.unreadable.draft", { flow: flowId })
        : t("graphFlows.unreadable.version", { flow: flowId, version });
  }
  return (
    <View style={styles.line}>
      <Text style={styles.text}>
        {what} {t("graphFlows.unreadable.kept")}
      </Text>
      <Button size="sm" variant="secondary" onPress={press}>
        {t("graphFlows.unreadable.copy")}
      </Button>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  list: { gap: theme.spacing[2], marginBottom: theme.spacing[4] },
  line: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: theme.spacing[2] },
  text: { flexShrink: 1, color: theme.colors.statusWarning, fontSize: theme.fontSize.sm },
}));
