import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { FolderStart } from "./use-folder-start";
import { folderStartLines } from "./folder-start-line-text";

/** Nothing outside folder mode. A daemon without workspace multiplicity always makes a worktree. */
export function FolderStartLines(props: {
  folderStart: FolderStart | null;
  isolation: "local" | "worktree";
  multiplicity: boolean;
  folderModeLost: boolean;
}) {
  const lines = folderStartLines({
    folderStart: props.folderStart,
    createsWorktree: !props.multiplicity || props.isolation === "worktree",
    folderModeLost: props.folderModeLost,
  });
  if (lines.length === 0) return null;
  return (
    <View style={styles.lines} testID="new-thread-place-lines">
      {lines.map((line) => (
        <Text key={line.key} role="status" style={styles.line}>
          {line.text}
        </Text>
      ))}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  lines: {
    gap: theme.spacing[1],
    // The same left edge as the sheet's title and controls.
    paddingHorizontal: theme.spacing[4],
  },
  line: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));
