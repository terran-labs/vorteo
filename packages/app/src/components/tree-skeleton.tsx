import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import {
  treeRowPaddingLeft,
  WORKSPACE_TREE_ICON_LABEL_GAP,
  WORKSPACE_TREE_ICON_SIZE,
  workspaceTreeRowStyles,
} from "@/components/tree-primitives";
import { SkeletonPulse, useSkeletonPulse } from "@/components/ui/skeleton";
import { VisuallyHiddenText } from "@/components/ui/visually-hidden";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";

const NAME_WIDTH_KEYS = ["nameMedium", "nameLong", "nameShort", "nameWide"] as const;

// A small folder tree: depths as an open folder with a nested folder would give them.
const ROWS = [0, 1, 1, 2, 2, 1, 0, 0].map((depth, index) => ({
  key: `tree-skeleton-row-${index}`,
  rowStyle: [
    workspaceTreeRowStyles.row,
    inlineUnistylesStyle({ paddingLeft: treeRowPaddingLeft(depth) }),
  ],
  nameStyleKey: NAME_WIDTH_KEYS[index % NAME_WIDTH_KEYS.length],
}));

/**
 * Placeholder rows for a workspace tree, the Files explorer or the changed-files tree, built on
 * the same row metrics as the loaded rows. Mount it only while the tree has nothing to show.
 */
export function TreeRowsSkeleton({ label, testID }: { label: string; testID?: string }) {
  const pulse = useSkeletonPulse();
  return (
    <View style={styles.container} aria-busy testID={testID}>
      <VisuallyHiddenText live>{label}</VisuallyHiddenText>
      {ROWS.map((row) => (
        <View key={row.key} style={row.rowStyle}>
          <View style={styles.entry}>
            <SkeletonPulse pulse={pulse} style={styles.icon} />
            <View style={styles.nameLine}>
              <SkeletonPulse pulse={pulse} style={styles[row.nameStyleKey]} />
            </View>
          </View>
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create((theme) => {
  const name = {
    height: 10,
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface2,
  } as const;
  return {
    container: {
      alignSelf: "stretch",
      overflow: "hidden",
    },
    entry: {
      flex: 1,
      minWidth: 0,
      flexDirection: "row",
      alignItems: "center",
      gap: WORKSPACE_TREE_ICON_LABEL_GAP,
    },
    icon: {
      width: WORKSPACE_TREE_ICON_SIZE,
      height: WORKSPACE_TREE_ICON_SIZE,
      flexShrink: 0,
      borderRadius: theme.borderRadius.sm,
      backgroundColor: theme.colors.surface2,
    },
    // The entry name's line box.
    nameLine: {
      flex: 1,
      minWidth: 0,
      height: Math.round(theme.fontSize.base * 1.2),
      justifyContent: "center",
    },
    nameMedium: { ...name, width: "46%" },
    nameLong: { ...name, width: "64%" },
    nameShort: { ...name, width: "32%" },
    nameWide: { ...name, width: "54%" },
  };
});
