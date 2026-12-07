import { View, Text } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { formatDiffCount } from "@/git/file-header-presentation";
import { MarkHint, type MarkExplanation } from "@/components/ui/mark-hint";

interface DiffStatProps {
  additions: number;
  deletions: number;
  testID?: string;
  hideZero?: boolean;
  /** Said on hover: what the two numbers count. */
  hint?: MarkExplanation;
}

export function DiffStat({ additions, deletions, testID, hideZero = false, hint }: DiffStatProps) {
  if (hideZero && additions === 0 && deletions === 0) return null;
  const stat = (
    <View style={styles.row} testID={testID}>
      {(!hideZero || additions !== 0) && (
        <Text style={styles.additions}>+{formatDiffCount(additions)}</Text>
      )}
      {(!hideZero || deletions !== 0) && (
        <Text style={styles.deletions}>-{formatDiffCount(deletions)}</Text>
      )}
    </View>
  );
  return hint ? (
    <MarkHint asChild {...hint}>
      {stat}
    </MarkHint>
  ) : (
    stat
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: "row",
    alignItems: "center",
    height: 20,
    gap: 4,
    flexShrink: 0,
  },
  additions: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundExtraMuted,
  },
  deletions: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundExtraMuted,
  },
}));
